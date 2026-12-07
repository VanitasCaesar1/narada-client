// Attachment uploads (see the design, "Outbox": "Attachments"). For a send with files this module
//   - hashes each kept file once (`FileAccess.hash`) and stores the hashes in its `outbox_files` row,
//   - allocates the files that have no upload yet in one call (`POST /rooms/{id}/uploads`),
//   - PUTs each file to its target through the adapter, two at a time, and completes it
//     (`POST /uploads/{id}/complete`), storing the upload id in the row,
//   - and removes the kept copies nothing needs any more.
//
// One upload rule: a failure of any step starts that file over from the kept copy (allocate, PUT,
// complete). No session, URL or progress is stored between attempts. Only the hashes and the ids of
// completed uploads are. When the kept copy is gone (`FileAccess` rejects with a `FileMissingError`)
// the send fails with `attachment_missing`; any other failure to read it is tried again, and counts.
//
// Nothing here holds a transaction open across a call: files are hashed, uploaded and completed
// first, and each result is written afterwards in its own small transaction.

import { FILE_MISSING } from "../adapter";
import type { ClientContext, Service } from "../client";
import { NaradaError, invalidResponse, networkError, sdkError } from "../errors";
import type { Logger } from "../log";
import type { OutboxEntry } from "../store/types";
import type { FileRow } from "./entries";
import { getEntry } from "./entries";
import { CALL_TIMEOUT_MS } from "./run";
import type { Uploader } from "./run";

/** At most this many files of a send upload at once. */
export const UPLOAD_CONCURRENCY = 2;

/** How far a send's files are: bytes sent of bytes to send, over all its files. */
export interface UploadProgress {
  sent: number;
  total: number;
}

interface AllocationReply {
  id: string;
  upload: { url: string; headers: Record<string, string> };
}

/** The PUT came back with a status outside 2xx: an expired URL, a storage 403 or 5xx. The send retries the file. */
function putFailed(status: number): NaradaError {
  return new NaradaError({ code: "upload_failed", action: "give_up", message: `The storage answered ${status}.`, status, details: { status } });
}

function aborted(): NaradaError {
  return networkError("The upload was cancelled.", { aborted: true });
}

/** Waits for `promise`, or ends at once with a network error when `signal` aborts (a file read cannot be stopped). */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(aborted());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/** Runs `fn` over `items`, `limit` at a time. The first failure stops the rest from starting and is thrown once the running ones end. */
async function pool<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: unknown;
  let failed = false;
  const worker = async (): Promise<void> => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (err) {
        if (!failed) {
          failed = true;
          failure = err;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failed) throw failure;
}

export class Uploads implements Service, Uploader {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private sweeping = false;
  private sweepAgain = false;
  private readonly progressOf = new Map<string, Map<string, UploadProgress>>();
  private readonly listeners = new Set<() => void>();

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("uploads");
  }

  stop(): Promise<void> {
    this.ctx = undefined;
    this.log = undefined;
    this.progressOf.clear();
    return Promise.resolve();
  }

  // ── Progress ────────────────────────────────────────────────────────────────────────────────

  /** The progress of a send's files while they upload; undefined otherwise. It is not stored. */
  progress(opId: string): UploadProgress | undefined {
    const files = this.progressOf.get(opId);
    if (files === undefined) return undefined;
    let sent = 0;
    let total = 0;
    for (const p of files.values()) {
      sent += p.sent;
      total += p.total;
    }
    return { sent, total };
  }

  /** Calls `cb` whenever any send's progress changes. Returns the unsubscribe function. */
  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private changed(): void {
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch (err) {
        this.log?.error("an upload progress listener threw", { error: err });
      }
    }
  }

  private setProgress(opId: string, fileId: string, sent: number, total: number): void {
    let files = this.progressOf.get(opId);
    if (files === undefined) {
      files = new Map();
      this.progressOf.set(opId, files);
    }
    files.set(fileId, { sent, total });
    this.changed();
  }

  private clearProgress(opId: string): void {
    if (this.progressOf.delete(opId)) this.changed();
  }

  // ── The upload ──────────────────────────────────────────────────────────────────────────────

  /**
   * Brings every file of the send to a verified upload and returns the upload ids in the files'
   * order. Files that already have an upload id (a completed earlier attempt) are left alone.
   * Rejects with a NaradaError: `attachment_missing` when a kept copy is gone, a catalog error from
   * the allocate or complete call, `upload_failed` when the storage refuses the PUT, or a network
   * error (which never counts toward the send's failure limit).
   */
  async upload(entry: OutboxEntry, files: FileRow[], signal: AbortSignal): Promise<string[]> {
    const ctx = this.ctx;
    if (ctx === undefined) throw networkError("The client is not running.");
    const rows = files.map((f) => ({ ...f }));
    try {
      await this.hashAll(ctx, rows, signal);
      const todo = rows.filter((f) => f.upload_id === undefined);
      if (todo.length > 0) {
        const targets = await this.allocate(ctx, entry.room_id, todo, signal);
        await pool(todo, UPLOAD_CONCURRENCY, (file) => this.transfer(ctx, file, targets.get(file.file_id) as AllocationReply, signal));
      }
    } finally {
      this.clearProgress(entry.op_id);
    }
    return rows.map((f) => f.upload_id as string);
  }

  /** `FileAccess.hash` once per file, before the first allocation; the hashes are stored with the row. */
  private async hashAll(ctx: ClientContext, rows: FileRow[], signal: AbortSignal): Promise<void> {
    for (const row of rows) {
      if (row.sha256 !== undefined && row.md5 !== undefined) continue;
      if (signal.aborted) throw aborted();
      let hashes: { sha256: string; md5: string };
      try {
        hashes = await untilAborted(ctx.adapter.files.hash(row.kept), signal);
      } catch (err) {
        if (signal.aborted) throw aborted();
        throw this.unreadable(row, err);
      }
      row.sha256 = hashes.sha256.toLowerCase();
      row.md5 = hashes.md5.toLowerCase();
      await this.store(ctx, row);
    }
  }

  /** One allocate call for the files that need an upload; the reply lists the sessions in the request's order. */
  private async allocate(ctx: ClientContext, roomId: string, todo: FileRow[], signal: AbortSignal): Promise<Map<string, AllocationReply>> {
    const data = await ctx.http.post<unknown>(`/rooms/${encodeURIComponent(roomId)}/uploads`, {
      signal,
      timeoutMs: CALL_TIMEOUT_MS,
      body: {
        files: todo.map((f) => ({
          filename: f.name,
          content_type: f.type,
          size_bytes: f.size,
          checksum_sha256: f.sha256,
          checksum_md5: f.md5,
        })),
      },
    });
    if (!Array.isArray(data) || data.length !== todo.length) throw invalidResponse(201);
    const targets = new Map<string, AllocationReply>();
    for (const [i, item] of data.entries()) {
      const target = readAllocation(item);
      if (target === undefined) throw invalidResponse(201);
      targets.set((todo[i] as FileRow).file_id, target);
    }
    return targets;
  }

  /** PUT the kept copy, complete the session, and store the upload id. */
  private async transfer(ctx: ClientContext, file: FileRow, target: AllocationReply, signal: AbortSignal): Promise<void> {
    let body: unknown;
    try {
      body = await untilAborted(ctx.adapter.files.open(file.kept), signal);
    } catch (err) {
      if (signal.aborted) throw aborted();
      throw this.unreadable(file, err);
    }
    this.setProgress(file.op_id, file.file_id, 0, file.size);
    let status: number;
    try {
      const sent = ctx.adapter.upload(
        { url: target.upload.url, headers: target.upload.headers },
        body,
        (done, total) => {
          this.setProgress(file.op_id, file.file_id, done, total > 0 ? total : file.size);
        },
        signal,
      );
      status = (await untilAborted(sent, signal)).status;
    } catch (err) {
      if (signal.aborted) throw aborted();
      throw err instanceof NaradaError ? err : networkError("The upload was interrupted.", undefined, err);
    }
    if (status < 200 || status >= 300) throw putFailed(status);
    this.setProgress(file.op_id, file.file_id, file.size, file.size);
    const done = await ctx.http.post<unknown>(`/uploads/${encodeURIComponent(target.id)}/complete`, { signal, timeoutMs: CALL_TIMEOUT_MS });
    if ((done as { state?: unknown } | null)?.state !== "verified") {
      throw new NaradaError({ code: "upload_incomplete", action: "fix_request", message: "The upload is not verified.", details: { state: (done as { state?: unknown } | null)?.state } });
    }
    file.upload_id = target.id;
    await this.store(ctx, file);
  }

  /**
   * The kept copy cannot be read. A `FileMissingError` means it is gone (the user cleared the app's
   * data, or the platform did): the send fails. Any other error is a read that failed: the file starts
   * over like any failed upload, and the attempt counts toward the send's limit.
   */
  private unreadable(file: FileRow, cause: unknown): NaradaError {
    const gone = (cause as { code?: unknown } | null)?.code === FILE_MISSING;
    this.log?.warn(gone ? "a kept file is gone" : "a kept file cannot be read", { fileId: file.file_id, opId: file.op_id, error: cause });
    if (gone) return sdkError("attachment_missing", { file_id: file.file_id, name: file.name });
    return new NaradaError({ code: "upload_failed", action: "give_up", message: "The kept file could not be read.", details: { read: true }, cause });
  }

  /** Writes the row's hashes and upload id, unless the row was removed meanwhile. */
  private async store(ctx: ClientContext, file: FileRow): Promise<void> {
    await ctx.store.write(["outbox_files"], async (tx) => {
      if ((await tx.get("outbox_files", file.file_id)) !== undefined) await tx.put("outbox_files", file as unknown as Record<string, unknown>);
    });
  }

  // ── Removing kept files ─────────────────────────────────────────────────────────────────────

  /**
   * Removes the kept copy and the row of every file whose send is gone or `done` (a send that is
   * sent never uploads again). Files are removed first, then the rows, so a crash in between leaves
   * a row for the next sweep to finish instead of a file nothing knows about. A file that cannot be
   * removed keeps its row. Runs at start, after every outbox run and after a discard; calls that
   * overlap run once more after the current pass.
   */
  async sweep(): Promise<void> {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    if (this.sweeping) {
      this.sweepAgain = true;
      return;
    }
    this.sweeping = true;
    try {
      do {
        this.sweepAgain = false;
        await this.collect(ctx);
      } while (this.sweepAgain && this.ctx === ctx);
    } catch (err) {
      this.log?.error("the kept files could not be swept", { error: err });
    } finally {
      this.sweeping = false;
    }
  }

  private async collect(ctx: ClientContext): Promise<void> {
    const orphans = await ctx.store.read(["outbox", "outbox_files"], async (tx) => {
      const found: FileRow[] = [];
      for (const row of (await tx.getAll("outbox_files", null)) as unknown as FileRow[]) {
        const owner = await getEntry(tx, row.op_id);
        if (owner === undefined || owner.status === "done") found.push(row);
      }
      return found;
    });
    if (orphans.length === 0) return;
    const removed: FileRow[] = [];
    for (const row of orphans) {
      try {
        await ctx.adapter.files.remove(row.kept);
        removed.push(row);
      } catch (err) {
        this.log?.warn("a kept file could not be removed", { fileId: row.file_id, error: err });
      }
    }
    await ctx.store.write(["outbox", "outbox_files"], async (tx) => {
      for (const row of removed) {
        const owner = await getEntry(tx, row.op_id);
        if (owner === undefined || owner.status === "done") await tx.delete("outbox_files", row.file_id);
      }
    });
  }
}

function readAllocation(item: unknown): AllocationReply | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const { id, upload } = item as { id?: unknown; upload?: unknown };
  if (typeof id !== "string" || typeof upload !== "object" || upload === null) return undefined;
  const { url, headers } = upload as { url?: unknown; headers?: unknown };
  if (typeof url !== "string" || typeof headers !== "object" || headers === null) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v !== "string") return undefined;
    out[k] = v;
  }
  return { id, upload: { url, headers: out } };
}
