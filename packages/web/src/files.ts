// `FileAccess` for the web (see the design, "Runtime adapter interface" and "Outbox": "Attachments").
//
// The kept file is the picked `File` itself, as a Blob: the core stores it in `outbox_files` in the
// same transaction as the send entry (IndexedDB stores Blobs, copying their bytes), so `keep` writes
// nothing and `remove` has nothing to delete: the row is the file. A full disk surfaces as a
// `QuotaExceededError` from that transaction, which the core's actions turn into `storage_full`.
//
// Some browsers refuse to store a Blob or File in IndexedDB: WebKit in an ephemeral context (Safari's
// private browsing, a Playwright context) fails the put with "UnknownError: Error preparing Blob/File
// data to be stored in object store". The first `keep` of a `webFiles()` finds out with one tiny
// probe write to a scratch database; when Blobs cannot be stored, the kept file is its bytes (an
// ArrayBuffer) and content type instead, read into memory once at keep time (the size is already
// checked against `upload_max_bytes`), and every reader turns them back into a Blob. The rest of the
// SDK still sees a Blob, and a row written either way is read either way.
//
// `hash` runs in a Worker. When a Worker cannot be created (no Worker, a content security policy, a
// worker script that fails to load) the same chunked hashing runs on the main thread, in smaller
// chunks with a yield after each.

import { FileMissingError } from "@narada/core/adapter";
import type { FileAccess, KeptFile, PickedFile, UploadBody } from "@narada/core/adapter";
import type { WorkerReply } from "./hash.worker";
import { MAIN_CHUNK_BYTES, hashBlob } from "./hash-blob";
import type { Hashes } from "./hash-blob";

/** The part of `Worker` this module uses. */
export interface WorkerLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  postMessage(data: { blob: Blob }): void;
  terminate(): void;
}

/** The kept file where the browser cannot store a Blob: its bytes and content type. */
export interface KeptBytes {
  kind: "bytes";
  bytes: ArrayBuffer;
  type: string;
}

const isBytes = (value: unknown): value is KeptBytes => {
  const v = value as Partial<KeptBytes> | null;
  // `toString` and not `instanceof`: the bytes may come from another realm (a worker, a frame).
  return typeof v === "object" && v !== null && v.kind === "bytes" && typeof v.type === "string" && Object.prototype.toString.call(v.bytes) === "[object ArrayBuffer]";
};

const PROBE_DB = "narada-blob-probe";

/**
 * Whether IndexedDB here stores a Blob: one write to a scratch database that is deleted again. Any
 * failure counts as "no": a store of ArrayBuffers works wherever one of Blobs does.
 */
export function storesBlobs(): Promise<boolean> {
  return new Promise((resolve) => {
    let db: IDBDatabase | undefined;
    const finish = (ok: boolean): void => {
      try {
        db?.close();
        const gone = indexedDB.deleteDatabase(PROBE_DB);
        gone.onsuccess = gone.onerror = gone.onblocked = () => resolve(ok);
      } catch {
        resolve(ok); // the probe's database is a few bytes; leave it
      }
    };
    try {
      const open = indexedDB.open(PROBE_DB, 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore("probe");
      };
      open.onerror = () => finish(false);
      open.onsuccess = () => {
        db = open.result;
        try {
          const tx = db.transaction("probe", "readwrite");
          tx.objectStore("probe").put(new Blob(["x"]), "blob");
          tx.oncomplete = () => finish(true);
          tx.onerror = () => finish(false);
          tx.onabort = () => finish(false);
        } catch {
          finish(false);
        }
      };
    } catch {
      finish(false);
    }
  });
}

/** The bundler (Vite, webpack, esbuild) finds the worker script through this `new URL` pattern. */
function browserWorker(): WorkerLike {
  const WorkerCtor = (globalThis as { Worker?: new (url: URL, options: { type: "module" }) => WorkerLike }).Worker;
  if (WorkerCtor === undefined) throw new Error("this environment has no Worker");
  return new WorkerCtor(new URL("./hash.worker.mjs", import.meta.url), { type: "module" });
}

const yieldToBrowser = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A Blob whose backing data is gone reads as a `NotFoundError`. */
const isGone = (name: unknown): boolean => name === "NotFoundError";

function asBlob(kept: KeptFile): Blob {
  if (kept instanceof Blob) return kept;
  if (isBytes(kept)) return new Blob([kept.bytes], { type: kept.type });
  throw new FileMissingError("the kept file is not a Blob");
}

/** Hashes in a worker; rejects when the worker cannot run (the caller then hashes on the main thread). */
function hashInWorker(makeWorker: () => WorkerLike, blob: Blob): Promise<Hashes> {
  return new Promise((resolve, reject) => {
    const worker = makeWorker();
    const done = (settle: () => void): void => {
      worker.terminate();
      settle();
    };
    worker.onmessage = (ev) => {
      const reply = ev.data as WorkerReply;
      if ("hashes" in reply) done(() => resolve(reply.hashes));
      else done(() => reject(Object.assign(new Error(reply.error.message), { name: reply.error.name, fromWorker: true })));
    };
    worker.onerror = (ev) => {
      done(() => reject(ev instanceof Error ? ev : new Error("the hashing worker failed")));
    };
    worker.postMessage({ blob });
  });
}

/** `probe` answers whether the store takes Blobs (default: a probe write, once per `webFiles()`). */
export function webFiles(makeWorker: () => WorkerLike = browserWorker, probe: () => Promise<boolean> = storesBlobs): FileAccess {
  let blobs: Promise<boolean> | undefined;
  return {
    async keep(file: PickedFile): Promise<KeptFile> {
      const blob = file.blob;
      if (!(blob instanceof Blob)) throw new TypeError("a picked file needs a Blob on the web");
      blobs ??= probe();
      if (await blobs) return blob;
      return { kind: "bytes", bytes: await blob.arrayBuffer(), type: blob.type } satisfies KeptBytes;
    },
    open(kept: KeptFile): Promise<UploadBody> {
      try {
        return Promise.resolve(asBlob(kept));
      } catch (err) {
        return Promise.reject(err);
      }
    },
    async hash(kept: KeptFile): Promise<Hashes> {
      const blob = asBlob(kept);
      try {
        try {
          return await hashInWorker(makeWorker, blob);
        } catch (err) {
          // A read error of the blob is the answer; anything else means the worker did not run.
          if ((err as { fromWorker?: unknown }).fromWorker === true) throw err;
          return await hashBlob(blob, MAIN_CHUNK_BYTES, yieldToBrowser);
        }
      } catch (err) {
        if (isGone((err as { name?: unknown } | null)?.name)) throw new FileMissingError("the kept file cannot be read");
        throw err;
      }
    },
    remove: () => Promise.resolve(),
  };
}
