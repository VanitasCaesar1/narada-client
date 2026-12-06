// The outbox scheduler (see the design, "Outbox": "Running entries"): picks the entries that are
// ready, runs at most 4 at once, and writes each outcome in one transaction.
//
//   - An entry is ready when it is `queued`, its `next_attempt_at` has passed and everything in its
//     `depends_on` is done (an op that no longer exists counts as done).
//   - Send order is kept here, not by an edge: one send per room is in flight, oldest first. While
//     the oldest unfinished send waits (backoff, rate limit), the room's later sends wait. A send
//     that fails for good leaves the line. A send that is uploading does not hold the line.
//   - Every other kind runs as soon as it is ready.
//   - Retries follow the error's action (errors.ts): jitter backoff from 1 s to 5 min, `Retry-After`,
//     `details.retry_after`. An entry becomes `failed` after 10 consecutive attempts that the
//     server answered with a retryable error; network errors, lost responses and rate limits never count.
//   - On start, entries a crash or a closed tab left in `sending` go back to `queued`; resending is
//     safe because of the `op_id`.
//
// It starts after the ticket call of the network phase (not after the socket opens), so sends go out
// even when a proxy refuses WebSocket upgrades. A claim writes `sending` and the attempt count in one
// transaction, the call is made with no transaction open, and the outcome is written in one more.

import type { ClientContext, Service } from "../client";
import { NaradaError, sdkError, toNaradaError } from "../errors";
import type { Logger } from "../log";
import type { OutboxEntry } from "../store/types";
import type { Timelines } from "../timeline/timeline";
import { SERVER_FAILURE_LIMIT, decide } from "./errors";
import { OUTBOX_TABLES, byCreated, failEntry, fileRowsOf, getEntry, markDone, nextCreatedAt, putEntry, sweepDone, unfinishedEntries } from "./entries";
import type { EditPayload } from "./entries";
import { commit, execute, onTimelineWrite, prepare } from "./run";
import type { Executed, Prepared, Uploader } from "./run";

/** At most this many entries run at once. */
export const MAX_IN_FLIGHT = 4;

interface Job {
  abort: AbortController;
  done: Promise<void>;
}

type Claim = { kind: "claimed"; prepared: Prepared } | { kind: "failed" } | { kind: "idle"; wakeAt: number | undefined };

/** The sends of each room that hold its line: the oldest unfinished one, unless it is uploading. */
function lineHeads(unfinished: readonly OutboxEntry[]): Map<string, OutboxEntry> {
  const heads = new Map<string, OutboxEntry>();
  const sends = unfinished
    .filter((e) => e.kind === "send" && (e.status === "queued" || (e.status === "sending" && e.phase !== "uploading")))
    .sort(byCreated);
  for (const e of sends) if (!heads.has(e.room_id)) heads.set(e.room_id, e);
  return heads;
}

/** The next entry to run: ready, and for a send, the head of its room's line. Oldest first. */
export function pickNext(unfinished: readonly OutboxEntry[], now: number): OutboxEntry | undefined {
  const open = new Set(unfinished.map((e) => e.op_id));
  const heads = lineHeads(unfinished);
  return unfinished
    .filter((e) => e.status === "queued" && e.next_attempt_at <= now && e.depends_on.every((d) => !open.has(d)))
    .filter((e) => e.kind !== "send" || heads.get(e.room_id) === e)
    .sort(byCreated)[0];
}

/** When the earliest queued entry that is only waiting for its time becomes ready. */
function nextWake(unfinished: readonly OutboxEntry[], now: number): number | undefined {
  let wake: number | undefined;
  for (const e of unfinished) {
    if (e.status === "queued" && e.next_attempt_at > now && (wake === undefined || e.next_attempt_at < wake)) wake = e.next_attempt_at;
  }
  return wake;
}

const errorOf = (error: NaradaError): { code: string; action: string; details: unknown } => ({
  code: error.code,
  action: error.action,
  details: error.details,
});

export class Outbox implements Service {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private active = false;
  private pumping = false;
  private again = false;
  private timer: unknown;
  private readonly jobs = new Map<string, Job>();
  private unsubscribers: (() => void)[] = [];

  private readonly timelines: Pick<Timelines, "onWrite">;
  private readonly uploader: Uploader | undefined;
  /** The upload step, with its progress; undefined when the outbox was built without one. */
  get uploads(): Uploader | undefined {
    return this.uploader;
  }

  constructor(timelines: Pick<Timelines, "onWrite">, uploader?: Uploader) {
    this.timelines = timelines;
    this.uploader = uploader;
  }

  // ── Service ─────────────────────────────────────────────────────────────────────────────────

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("outbox");
    this.unsubscribers = [
      // A send is completed, and a finished one deleted, in the transaction that moves the cursor.
      // The kept files of a deleted send go once that transaction has committed.
      this.timelines.onWrite(async (tx, write) => {
        await onTimelineWrite(tx, write);
        queueMicrotask(() => void this.uploader?.sweep());
      }),
      ctx.onTicket(() => {
        void this.begin(ctx);
      }),
    ];
  }

  async stop(): Promise<void> {
    this.active = false;
    for (const off of this.unsubscribers.splice(0)) off();
    if (this.timer !== undefined) this.ctx?.timers.clearTimeout(this.timer);
    this.timer = undefined;
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.abort.abort();
    await Promise.all(jobs.map((j) => j.done));
    this.ctx = undefined;
    this.log = undefined;
  }

  // ── Control ─────────────────────────────────────────────────────────────────────────────────

  /** Something was written (or became ready): look for entries to run. Does nothing before the ticket call. */
  kick(): void {
    if (this.active) void this.pump();
  }

  /** Stops the entry's call if it is running (a send that is deleted while it uploads). Its row is the caller's to remove. */
  cancel(opId: string): void {
    this.jobs.get(opId)?.abort.abort();
  }

  private async begin(ctx: ClientContext): Promise<void> {
    if (this.ctx !== ctx) return;
    try {
      // What a crash or a closed tab left in `sending` is not in flight any more.
      await ctx.store.write(OUTBOX_TABLES, async (tx) => {
        for (const row of await tx.getAll("outbox", "by_status", { prefix: ["sending"] })) {
          const entry = row as unknown as OutboxEntry;
          if (!this.jobs.has(entry.op_id)) {
            const { phase, ...rest } = entry;
            void phase;
            await putEntry(tx, { ...rest, status: "queued" });
          }
        }
        await sweepDone(tx);
      });
    } catch (err) {
      this.log?.error("the outbox could not start", { error: err });
      return;
    }
    if (this.ctx !== ctx) return;
    this.active = true;
    void this.pump();
    void this.uploader?.sweep();
  }

  /** The kept files of the sends that are gone or done can be removed (after a discard or a delete). */
  collect(): void {
    if (this.active) void this.uploader?.sweep();
  }

  // ── The loop ────────────────────────────────────────────────────────────────────────────────

  private async pump(): Promise<void> {
    if (!this.active) return;
    if (this.pumping) {
      this.again = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        await this.fill();
      } while (this.again && this.active);
    } catch (err) {
      this.log?.error("the outbox could not pick an entry", { error: err });
    } finally {
      this.pumping = false;
    }
  }

  /** A tab that is not the leader changed the outbox and kicked: stop the calls of entries that are gone (a send deleted while it uploads). */
  private async dropStale(ctx: ClientContext): Promise<void> {
    if (this.jobs.size === 0) return;
    const open = await ctx.store.read(OUTBOX_TABLES, async (tx) => new Set((await unfinishedEntries(tx)).map((e) => e.op_id)));
    for (const [opId, job] of this.jobs) if (!open.has(opId)) job.abort.abort();
  }

  private async fill(): Promise<void> {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    await this.dropStale(ctx);
    if (!this.active) return;
    let wakeAt: number | undefined;
    while (this.active && this.jobs.size < MAX_IN_FLIGHT) {
      const claim = await this.claimNext(ctx);
      if (claim.kind === "idle") {
        wakeAt = claim.wakeAt;
        break;
      }
      if (claim.kind === "claimed") this.launch(ctx, claim.prepared);
    }
    if (!this.active) return;
    if (this.timer !== undefined) ctx.timers.clearTimeout(this.timer);
    this.timer = undefined;
    if (wakeAt !== undefined) {
      this.timer = ctx.timers.setTimeout(() => {
        this.timer = undefined;
        void this.pump();
      }, Math.max(0, wakeAt - ctx.now()));
    }
  }

  /** In one transaction: pick the next ready entry, read what its call needs and mark it `sending`. */
  private claimNext(ctx: ClientContext): Promise<Claim> {
    return ctx.store.write<Claim>(OUTBOX_TABLES, async (tx) => {
      const now = ctx.now();
      const unfinished = await unfinishedEntries(tx);
      const entry = pickNext(unfinished, now);
      if (entry === undefined) return { kind: "idle", wakeAt: nextWake(unfinished, now) };
      const prepared = await prepare(tx, entry);
      const claimed: OutboxEntry = { ...entry, status: "sending", attempts: entry.attempts + 1 };
      if (prepared instanceof NaradaError) {
        await failEntry(tx, claimed, errorOf(prepared));
        return { kind: "failed" };
      }
      // Only a run that uploads is `uploading`; one that sends the message holds the room's line.
      delete claimed.phase;
      if (prepared.uploading) {
        if (this.uploader === undefined) {
          await failEntry(tx, claimed, errorOf(sdkError("not_supported")));
          return { kind: "failed" };
        }
        claimed.phase = "uploading";
      }
      await putEntry(tx, claimed);
      return { kind: "claimed", prepared: { ...prepared, entry: claimed } };
    });
  }

  // ── One entry ───────────────────────────────────────────────────────────────────────────────

  private launch(ctx: ClientContext, prepared: Prepared): void {
    const opId = prepared.entry.op_id;
    const abort = new AbortController();
    const job: Job = { abort, done: Promise.resolve() };
    job.done = this.run(ctx, prepared, abort)
      .catch((err: unknown) => {
        this.log?.error("an outbox entry could not be settled", { opId, error: err });
      })
      .finally(() => {
        this.jobs.delete(opId);
        this.kick();
        this.collect();
      });
    this.jobs.set(opId, job);
  }

  private async run(ctx: ClientContext, prepared: Prepared, abort: AbortController): Promise<void> {
    const opId = prepared.entry.op_id;
    if (prepared.uploading) {
      await this.uploadStep(ctx, prepared, abort);
      return;
    }
    let executed: Executed;
    try {
      executed = await execute(prepared, { http: ctx.http, signal: abort.signal });
    } catch (err) {
      await this.failed(ctx, opId, toNaradaError(err), abort);
      return;
    }
    await ctx.store.write(OUTBOX_TABLES, (tx) => commit(tx, opId, executed));
  }

  /**
   * The run of a send whose files need uploading. While it runs the send does not hold the room's
   * line. When the files are uploaded the send goes back to `queued` at the end of the room's
   * entries, so it takes its server position behind the sends that went first (design: "Order"),
   * and the next claim makes the POST.
   */
  private async uploadStep(ctx: ClientContext, prepared: Prepared, abort: AbortController): Promise<void> {
    const opId = prepared.entry.op_id;
    try {
      await this.uploader?.upload(prepared.entry, prepared.files, abort.signal);
    } catch (err) {
      await this.failed(ctx, opId, toNaradaError(err), abort);
      return;
    }
    await ctx.store.write(OUTBOX_TABLES, async (tx) => {
      const entry = await getEntry(tx, opId);
      if (entry === undefined || entry.status !== "sending") return;
      const { phase, error, ...rest } = entry;
      void phase;
      void error;
      await putEntry(tx, { ...rest, status: "queued", next_attempt_at: 0, created_at: await nextCreatedAt(tx, entry.room_id, ctx.now()) });
    });
  }

  /** The call failed: apply what errors.ts decides, in one transaction. */
  private async failed(ctx: ClientContext, opId: string, error: NaradaError, abort: AbortController): Promise<void> {
    // The run ended (a sign-out, a suspension) or the entry was cancelled: it stays as it is, and
    // the next start puts a `sending` entry back in the queue without counting the attempt.
    if (abort.signal.aborted || !ctx.isActive()) return;
    let recoverDevice = false;
    await ctx.store.write(OUTBOX_TABLES, async (tx) => {
      const entry = await getEntry(tx, opId);
      if (entry === undefined || entry.status !== "sending") return;
      const now = ctx.now();
      const decision = decide(entry, error, ctx.random);
      const recorded = errorOf(error);
      const { phase, ...rest } = entry;
      void phase;
      switch (decision.kind) {
        case "retry": {
          const failures = entry.server_failures + (decision.serverFailure ? 1 : 0);
          if (decision.serverFailure && failures >= SERVER_FAILURE_LIMIT) {
            await failEntry(tx, entry, recorded);
            return;
          }
          if (decision.restartUploads === true && entry.kind === "send") {
            for (const file of await fileRowsOf(tx, entry)) {
              const { upload_id, ...kept } = file;
              void upload_id;
              await tx.put("outbox_files", kept as unknown as Record<string, unknown>);
            }
          }
          await putEntry(tx, { ...rest, status: "queued", server_failures: failures, next_attempt_at: now + decision.waitMs, error: recorded });
          return;
        }
        case "fail":
          await failEntry(tx, entry, recorded);
          return;
        case "done": {
          if (decision.dropped) this.log?.warn("a write was dropped because its message is deleted", { kind: entry.kind, opId });
          await markDone(tx, entry, undefined);
          await sweepDone(tx);
          return;
        }
        case "stale": {
          const payload = (entry.payload ?? {}) as EditPayload;
          await putEntry(tx, { ...rest, status: "queued", next_attempt_at: now, payload: { ...payload, expected_revision: decision.revision }, error: recorded });
          return;
        }
        case "reauthenticate": {
          // The token side is the client's (HTTP refreshes once, then the run ends). A revoked device
          // is checked once more through the ticket call, which wipes it when the server insists.
          recoverDevice = error.code === "device_revoked";
          await putEntry(tx, { ...rest, status: "queued", next_attempt_at: now + 1000, error: recorded });
          return;
        }
      }
    });
    if (recoverDevice) {
      try {
        await ctx.fetchTicket();
      } catch (err) {
        this.log?.warn("the ticket call after a device_revoked reply failed", { error: err });
      }
    }
  }
}
