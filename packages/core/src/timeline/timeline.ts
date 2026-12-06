// The Timelines service (see the design, "Timelines (one per room)"): keeps the cached messages of
// every mounted room up to date.
//
// Per room: the cursor (`rooms.local.cursor`, the highest sequence number applied, kept in the store
// and read inside every transaction, never trusted from memory), a live buffer, and at most one
// catch-up job.
//
//   - A live `room.event` goes into the buffer, and the buffer is drained: an event applies when its
//     sequence number is the cursor plus one, one transaction per event; an event at or below the
//     cursor is dropped. A gap that is still open 500 ms after an event was buffered, or a buffer
//     of 500 events, starts a replay of `GET /events` from the cursor.
//   - `catchUp` runs after every room join and after every sync (design step 6). With no cursor it
//     takes the first-open path (the newest history page, with the cursor at the join reply's
//     `high_water_sequence`, raised to the newest event applied since that join); a gap of at most 1,000 events is replayed; a larger one drops the
//     room's cached messages first. `cursor_below_floor` and `cursor_after_high_water` drop them too
//     and reopen the room (the design differs from the protocol's advice on purpose).
//   - While a job runs, live events only wait in the buffer; the job drains it when it is done.
//   - The cached range (`range_start`, `range_end`, see range.ts) is set by the first-open path, moves
//     up with the cursor, is dropped with the cache, and is extended downwards by `loadOlder`.
//
// Everything that writes follows "fetch first, then write": a page is fetched with no store work
// pending, then applied in one transaction. Every write of a room goes through one chain, so events
// and pages never interleave, and a job checks inside the transaction that the room is in the state
// it fetched for (a full resync or a removal may have changed it) and starts over when it is not.

import type { RoomEvent, components } from "@narada/protocol";
import type { Channels } from "../channels";
import { LINGER_MS } from "../channels";
import { retryWaitMs } from "../backoff";
import type { ClientContext, Service } from "../client";
import { invalidResponse, networkError, toNaradaError } from "../errors";
import type { Logger } from "../log";
import { Receipts } from "../receipts";
import type { ReceivedMessage } from "../receipts";
import { applyRemoval } from "../sync";
import type { RoomRow, Sync } from "../sync";
import type { ReadTx, Row, WriteTx } from "../store/types";
import { applyEvent, createdMessage, createdRow, storePage } from "./apply";
import type { MessageRow, Outcome } from "./apply";
import { LARGE_GAP, PAGE_SIZE, advance, dropRange, hasOlder, lowerStart, openRange } from "./range";

type Room = components["schemas"]["Room"];

/** The live buffer holds at most this many events; a full one starts the replay at once. */
export const BUFFER_LIMIT = 500;
/** How long a gap may stay open before it is replayed. */
export const BUFFER_WAIT_MS = 500;
/** The most `GET /events` allows per page; 1,000 events are 10 pages. */
const REPLAY_PAGE_SIZE = 100;
/** A job that finds the room changed under it starts over this many times in a row, then gives up until the next trigger. */
const MAX_RESTARTS = 5;
/**
 * What a write of a room may touch. `meta` and `outbox` are there for the write hooks: the outbox
 * completes a send and deletes a finished one in the transaction that moves the cursor.
 */
const EVENT_TABLES = ["rooms", "messages", "hidden_messages", "meta", "outbox"];

/** What a room's join reply must carry; the rest is not used in stage 1 (`event_floor_sequence` included). */
interface JoinReply {
  high_water_sequence: number;
}

interface Job {
  abort: AbortController;
  /** Replay from the cursor whatever the join reply says (a live gap, a full buffer). */
  force: boolean;
}

/** What a transaction that moved a room's cursor tells the write hooks. */
export interface TimelineWrite {
  roomId: string;
  /** The room's cursor after this write. */
  cursor: number;
  /** The whole messages of the `message.created` events (and first-open page messages) this write saw. */
  created: MessageRow[];
}

/**
 * Called inside the transaction of every event or page that moves a cursor, after the room row is
 * written (the outbox uses it, see outbox/run.ts). It may read and write `meta` and `outbox`, and
 * must not await anything but the transaction.
 */
export type TimelineWriteHook = (tx: WriteTx, write: TimelineWrite) => Promise<void>;

/** What `loadOlder` resolves to: how many messages the page held, and whether older ones remain. */
export interface LoadOlderResult {
  loaded: number;
  hasOlder: boolean;
}

/** A `loadOlder` that is on its way. */
interface OlderLoad {
  abort: AbortController;
  /**
   * Events that updated nothing because their message is not cached yet: the page may hold it,
   * with a state older than these events. They are applied again over the page, in order.
   */
  skipped: RoomEvent[];
  result: Promise<LoadOlderResult>;
}

interface RoomTimeline {
  roomId: string;
  /** Views mounted through `mount()`. */
  views: number;
  /** Releases the room channel acquired by the first view. */
  release?: () => void;
  unsubscribe?: () => void;
  /**
   * What `catchUp` compares the cursor with, and what the first-open path sets the cursor to: the
   * newest join reply's `high_water_sequence`, raised to every sequence number applied since (see
   * `noteApplied`). A join reply alone goes stale once events apply: a cache drop (a full resync)
   * after that would reopen the room below events it had already seen.
   */
  lastReply?: JoinReply;
  /** Live events waiting to be applied, by sequence number (a duplicate replaces itself). */
  buffer: Map<number, RoomEvent>;
  /** An event was dropped because the buffer was full: replay from the cursor once more. */
  overflow: boolean;
  gapTimer?: unknown;
  idleTimer?: unknown;
  job?: Job;
  older?: OlderLoad;
  /** Store work of this room, one item at a time. It never holds a network call. */
  chain: Promise<void>;
}

type PassResult = "done" | "stale" | "cancelled";
type DrainState = "ok" | "gap" | "nocursor" | "noroom";

type Step =
  | { kind: "noroom" }
  | { kind: "nocursor" }
  | { kind: "empty" | "gap"; cursor: number }
  | { kind: "applied"; cursor: number; event: RoomEvent; outcome: Outcome };

type PageResult =
  | { status: "stale" | "noroom" | "cancelled" }
  | { status: "ok"; cursor: number; created: ReceivedMessage[]; unreadable: string[]; missing: RoomEvent[] };

type OpenResult = { status: "cancelled" | "stale" | "done"; messages?: MessageRow[] };

interface EventsPage {
  events: RoomEvent[];
  hasMore: boolean;
  next: number;
}

// ── Reading what the server sent ──────────────────────────────────────────────────────────────

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isEvent(value: unknown): value is RoomEvent {
  return isObject(value) && typeof value["room_id"] === "string" && typeof value["type"] === "string" && isCount(value["sequence"]) && value["sequence"] > 0;
}

function readJoinReply(value: unknown): JoinReply | undefined {
  return isObject(value) && isCount(value["high_water_sequence"]) ? { high_water_sequence: value["high_water_sequence"] } : undefined;
}

/** A `GET /events` body. Events that are not usable are left out: the page's `next_after_sequence` moves the cursor past them. */
function readEventsPage(body: unknown, roomId: string): EventsPage | undefined {
  if (!isObject(body) || !Array.isArray(body["data"]) || typeof body["has_more"] !== "boolean" || !isCount(body["next_after_sequence"])) return undefined;
  const events = (body["data"] as unknown[]).filter((e): e is RoomEvent => isEvent(e) && e.room_id === roomId);
  return { events, hasMore: body["has_more"], next: body["next_after_sequence"] };
}

/** A `GET /history` body: the messages, and whether older ones exist. */
function readHistoryPage(body: unknown): { data: unknown[]; hasMore: boolean } | undefined {
  if (!isObject(body) || !Array.isArray(body["data"]) || typeof body["has_more"] !== "boolean") return undefined;
  return { data: body["data"] as unknown[], hasMore: body["has_more"] };
}

// ── Replay errors ─────────────────────────────────────────────────────────────────────────────

/** Whether a failure of a replay is the server saying the cursor is useless: the room is dropped and opened again. */
function isCursorError(err: unknown): boolean {
  const code = toNaradaError(err).code;
  return code === "cursor_below_floor" || code === "cursor_after_high_water";
}

// ── The service ───────────────────────────────────────────────────────────────────────────────

export class Timelines implements Service {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private readonly timelines = new Map<string, RoomTimeline>();
  private readonly writeHooks = new Set<TimelineWriteHook>();
  private readonly receipts: Receipts;
  private unsubscribeSynced: (() => void) | undefined;
  /** Set around `resetLocalData()`: events and jobs are ignored until the cache is cleared. */
  private paused = false;

  private readonly channels: Channels;
  private readonly sync: Sync;

  constructor(channels: Channels, sync: Sync) {
    this.channels = channels;
    this.sync = sync;
    this.receipts = new Receipts(channels);
  }

  // ── Service ─────────────────────────────────────────────────────────────────────────────────

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("timeline");
    this.paused = false;
    this.receipts.start(ctx);
    // Step 6 of the sync: every room with a mounted view catches up once the inbox is current.
    this.unsubscribeSynced = this.sync.onSynced(() => {
      this.catchUpMounted();
    });
    for (const t of [...this.timelines.values()]) {
      if (t.views === 0) this.timelines.delete(t.roomId);
      else this.subscribe(t);
    }
  }

  async stop(): Promise<void> {
    this.unsubscribeSynced?.();
    this.unsubscribeSynced = undefined;
    const chains: Promise<void>[] = [];
    for (const t of this.timelines.values()) {
      this.reset(t);
      t.unsubscribe?.();
      delete t.unsubscribe;
      delete t.lastReply; // the next join brings a fresh one
      this.clearTimer(t, "idleTimer");
      chains.push(t.chain);
    }
    // Let a write that is already running finish before the store goes away.
    await Promise.all(chains);
    this.receipts.stop();
    this.ctx = undefined;
    this.log = undefined;
  }

  /**
   * Called around `resetLocalData()`. Before: jobs are cancelled, buffers dropped and events ignored,
   * so nothing lands after the clear. After: events apply again; the rooms are empty, and the sync
   * that follows brings them back and runs `catchUp` for each mounted one.
   */
  async onCacheReset(phase: "before" | "after"): Promise<void> {
    if (this.ctx === undefined) return;
    if (phase === "after") {
      this.paused = false;
      return;
    }
    this.paused = true;
    const chains: Promise<void>[] = [];
    for (const t of this.timelines.values()) {
      this.reset(t);
      chains.push(t.chain);
    }
    await Promise.all(chains);
  }

  // ── Public API ──────────────────────────────────────────────────────────────────────────────

  /**
   * Registers a hook that runs inside every transaction that moves a room's cursor (an applied
   * event, a replay page, the first-open page), so that what it writes commits atomically with the
   * cursor. A hook that throws is logged and skipped: it never stops the timeline. Returns the
   * unregister function.
   */
  onWrite(hook: TimelineWriteHook): () => void {
    this.writeHooks.add(hook);
    return () => {
      this.writeHooks.delete(hook);
    };
  }

  private async runHooks(tx: WriteTx, write: TimelineWrite): Promise<void> {
    for (const hook of [...this.writeHooks]) {
      try {
        await hook(tx, write);
      } catch (err) {
        this.log?.error("a timeline write hook failed", { roomId: write.roomId, error: err });
      }
    }
  }

  /**
   * A view of the room mounted (`useMessages` and the other room hooks): the room channel is joined
   * and `catchUp` runs on every join. The channel is left 10 s after the last view is released.
   * Returns the release function (calling it twice does nothing).
   */
  mount(roomId: string): () => void {
    const t = this.timelineFor(roomId);
    t.views += 1;
    this.clearTimer(t, "idleTimer");
    if (t.views === 1) {
      t.release = this.channels.acquireRoom(roomId, {
        onJoined: (reply) => {
          this.onJoined(t, reply);
        },
        onGone: () => {
          void this.markGone(t);
        },
      });
      // A channel that is still joined from an earlier view tells no one about it: catch up now.
      if (t.lastReply !== undefined && this.channels.roomStatus(roomId) === "joined") this.startCatchUp(t, false);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      t.views = Math.max(0, t.views - 1);
      if (t.views > 0) return;
      t.release?.();
      delete t.release;
      this.scheduleIdle(t);
    };
  }

  /**
   * Brings the room's cache up to date with the newest join reply (the one function that runs after
   * every join). Does nothing for a room that has not joined yet: its join will call it.
   */
  catchUp(roomId: string): void {
    const t = this.timelines.get(roomId);
    if (t !== undefined) this.startCatchUp(t, false);
  }

  /**
   * `useMessages().loadOlder()`: pages `GET /history?before_sequence=<range_start>`, stores the
   * page and lowers `range_start` to its oldest message. `hasOlder` stays true until a page reports
   * there is no more. Two calls at once share one request. A load that finds the range changed
   * under it (a drop, a removal) or is cancelled (stop, reset) stores nothing.
   */
  loadOlder(roomId: string): Promise<LoadOlderResult> {
    const ctx = this.ctx;
    if (ctx === undefined) return Promise.reject(networkError("The client is not running."));
    const t = this.timelineFor(roomId);
    if (t.older !== undefined) return t.older.result;
    const load: OlderLoad = { abort: new AbortController(), skipped: [], result: Promise.resolve({ loaded: 0, hasOlder: false }) };
    t.older = load;
    load.result = this.runOlder(t, load, ctx).finally(() => {
      if (t.older === load) delete t.older;
      if (t.views === 0 && t.idleTimer === undefined) this.scheduleIdle(t);
    });
    return load.result;
  }

  // ── Rooms ───────────────────────────────────────────────────────────────────────────────────

  private timelineFor(roomId: string): RoomTimeline {
    let t = this.timelines.get(roomId);
    if (t === undefined) {
      t = { roomId, views: 0, buffer: new Map(), overflow: false, chain: Promise.resolve() };
      this.timelines.set(roomId, t);
      this.subscribe(t);
    }
    return t;
  }

  private subscribe(t: RoomTimeline): void {
    if (this.ctx === undefined || t.unsubscribe !== undefined) return;
    t.unsubscribe = this.channels.subscribe({ kind: "room", roomId: t.roomId }, "room.event", (payload) => {
      this.onEvent(t, payload);
    });
  }

  /** The timeline of a room nobody has mounted for a while is forgotten, after the channel's own linger. */
  private scheduleIdle(t: RoomTimeline): void {
    const ctx = this.ctx;
    if (ctx === undefined) {
      this.dispose(t);
      return;
    }
    this.clearTimer(t, "idleTimer");
    t.idleTimer = ctx.timers.setTimeout(() => {
      delete t.idleTimer;
      if (t.views === 0) this.dispose(t);
    }, LINGER_MS + 1000);
  }

  private dispose(t: RoomTimeline): void {
    this.reset(t);
    t.unsubscribe?.();
    delete t.unsubscribe;
    this.clearTimer(t, "idleTimer");
    this.receipts.forget(t.roomId);
    if (this.timelines.get(t.roomId) === t) this.timelines.delete(t.roomId);
  }

  /** Cancels the job and forgets what waits in the buffer. */
  private reset(t: RoomTimeline): void {
    this.cancelJob(t);
    t.older?.abort.abort();
    delete t.older;
    t.buffer.clear();
    t.overflow = false;
    this.clearTimer(t, "gapTimer");
  }

  private clearTimer(t: RoomTimeline, name: "gapTimer" | "idleTimer"): void {
    const handle = t[name];
    if (handle !== undefined) this.ctx?.timers.clearTimeout(handle);
    delete t[name];
  }

  private cancelJob(t: RoomTimeline): void {
    t.job?.abort.abort();
    delete t.job;
  }

  private active(): boolean {
    return this.ctx !== undefined && this.ctx.isActive() && !this.paused;
  }

  private current(t: RoomTimeline, job: Job): boolean {
    return this.active() && t.job === job;
  }

  /** One store item at a time per room, in the order they were asked for. Never waits for the network. */
  private enqueue<T>(t: RoomTimeline, fn: () => Promise<T>): Promise<T> {
    const run = t.chain.then(fn);
    t.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ── Triggers ────────────────────────────────────────────────────────────────────────────────

  private onJoined(t: RoomTimeline, reply: unknown): void {
    const read = readJoinReply(reply);
    if (read === undefined) {
      this.log?.warn("a room join reply could not be read", { roomId: t.roomId });
      return;
    }
    t.lastReply = read;
    this.startCatchUp(t, false);
  }

  /** Design step 6: each room with a mounted view and a joined channel runs `catchUp`. */
  private catchUpMounted(): void {
    for (const t of [...this.timelines.values()]) {
      if (t.views > 0 && t.lastReply !== undefined && this.channels.roomStatus(t.roomId) === "joined") this.startCatchUp(t, false);
    }
  }

  private onEvent(t: RoomTimeline, payload: unknown): void {
    if (!this.active()) return;
    if (!isEvent(payload) || payload.room_id !== t.roomId) {
      this.log?.warn("a room.event could not be read", { roomId: t.roomId });
      return;
    }
    void this.enqueue(t, () => this.handleLive(t, payload)).catch((err: unknown) => {
      this.log?.error("a live room event could not be applied", { roomId: t.roomId, sequence: payload.sequence, error: err });
    });
  }

  private async handleLive(t: RoomTimeline, event: RoomEvent): Promise<void> {
    if (!this.active()) return;
    this.buffered(t, event);
    // A job drains the buffer itself when it is done; until then the event only waits.
    if (t.job !== undefined) return;
    this.afterDrain(t, await this.drain(t));
  }

  private buffered(t: RoomTimeline, event: RoomEvent): void {
    if (t.buffer.has(event.sequence)) return;
    if (t.buffer.size >= BUFFER_LIMIT) {
      // Dropped: the replay from the cursor returns it.
      t.overflow = true;
      return;
    }
    t.buffer.set(event.sequence, event);
  }

  /** What follows a drain with no job running: an overflow or a full buffer replays at once, a gap waits 500 ms. */
  private afterDrain(t: RoomTimeline, state: DrainState): void {
    const ctx = this.ctx;
    if (ctx === undefined || t.job !== undefined || !this.active()) return;
    if (t.overflow || t.buffer.size >= BUFFER_LIMIT) {
      t.overflow = false;
      this.clearTimer(t, "gapTimer");
      this.startCatchUp(t, true);
      return;
    }
    if ((state !== "gap" && state !== "nocursor") || t.buffer.size === 0) {
      this.clearTimer(t, "gapTimer");
      return;
    }
    t.gapTimer ??= ctx.timers.setTimeout(() => {
      delete t.gapTimer;
      this.onGapTimer(t);
    }, BUFFER_WAIT_MS);
  }

  /** The gap is still open 500 ms after an event was buffered: replay from the cursor. */
  private onGapTimer(t: RoomTimeline): void {
    void this.enqueue(t, async () => {
      if (!this.active() || t.job !== undefined) return;
      const state = await this.drain(t);
      if ((state === "gap" || state === "nocursor") && t.buffer.size > 0) this.startCatchUp(t, true);
    }).catch((err: unknown) => {
      this.log?.error("a gap could not be resolved", { roomId: t.roomId, error: err });
    });
  }

  // ── Applying buffered events ────────────────────────────────────────────────────────────────

  /**
   * Applies the buffered events that follow the cursor, one transaction each, and drops the ones at
   * or below it. Runs inside the room's chain.
   */
  private async drain(t: RoomTimeline): Promise<DrainState> {
    for (;;) {
      const ctx = this.ctx;
      if (ctx === undefined || !this.active()) return "ok";
      const step = await ctx.store.write(EVENT_TABLES, (tx) => this.nextStep(tx, t));
      switch (step.kind) {
        case "noroom":
          // No stored room (never synced, or removed): there is nothing to apply the events to.
          t.buffer.clear();
          return "noroom";
        case "nocursor":
          return t.buffer.size > 0 ? "nocursor" : "ok";
        case "empty":
        case "gap":
          this.prune(t, step.cursor);
          return t.buffer.size > 0 ? "gap" : "ok";
        case "applied":
          this.noteApplied(t, step.cursor);
          this.prune(t, step.cursor);
          this.afterApplied(t, step.event, step.outcome);
          break;
      }
    }
  }

  /** Reads the room and applies the buffered event that follows its cursor, if there is one. Only the transaction is awaited. */
  private async nextStep(tx: WriteTx, t: RoomTimeline): Promise<Step> {
    const row = (await tx.get("rooms", t.roomId)) as unknown as RoomRow | undefined;
    if (row === undefined) return { kind: "noroom" };
    const cursor = row.local.cursor;
    if (cursor === null) return { kind: "nocursor" };
    const event = t.buffer.get(cursor + 1);
    if (event === undefined) {
      const waiting = [...t.buffer.keys()].some((sequence) => sequence > cursor);
      return { kind: waiting ? "gap" : "empty", cursor };
    }
    const applied = await applyEvent(tx, event, row.server);
    await tx.put("rooms", { ...row, server: applied.server, local: advance(row.local, event.sequence) } as unknown as Row);
    const message = applied.outcome === "applied" || applied.outcome === "stale" ? createdRow(event) : undefined;
    await this.runHooks(tx, { roomId: t.roomId, cursor: event.sequence, created: message === undefined ? [] : [message] });
    return { kind: "applied", cursor: event.sequence, event, outcome: applied.outcome };
  }

  /**
   * The room's events up to `sequence` were applied, so the server's high water is at least that.
   * The newest join reply is raised to it. A drop of the cache (a full resync) brings the room back
   * through the first-open path, and the events applied since the join are not coming again: live
   * events and replay pages only continue above the cursor, and the page it fetches shows them.
   * A new join reply replaces this (a server that was restored to an older state is still seen).
   */
  private noteApplied(t: RoomTimeline, sequence: number): void {
    if (t.lastReply !== undefined && sequence > t.lastReply.high_water_sequence) t.lastReply = { high_water_sequence: sequence };
  }

  /** The reply a pass works with: the one the job started with, or the room's newer knowledge of the high water. */
  private latestReply(t: RoomTimeline, reply: JoinReply): JoinReply {
    return t.lastReply !== undefined && t.lastReply.high_water_sequence > reply.high_water_sequence ? t.lastReply : reply;
  }

  private prune(t: RoomTimeline, cursor: number): void {
    for (const sequence of [...t.buffer.keys()]) if (sequence <= cursor) t.buffer.delete(sequence);
  }

  private afterApplied(t: RoomTimeline, event: RoomEvent, outcome: Outcome): void {
    if (outcome === "unreadable") this.log?.warn("an event could not be read; the cursor moved past it", { roomId: t.roomId, type: event.type, sequence: event.sequence });
    if (outcome === "missing") this.collectMissing(t, [event]);
    if (outcome !== "applied") return;
    const created = createdMessage(event);
    if (created !== undefined) this.receipts.received(t.roomId, created);
  }

  // ── catchUp ─────────────────────────────────────────────────────────────────────────────────

  /** Starts the room's catch-up job, replacing a running one (it reads the state again, so nothing is lost). */
  private startCatchUp(t: RoomTimeline, force: boolean): void {
    const ctx = this.ctx;
    const reply = t.lastReply;
    if (ctx === undefined || reply === undefined || !this.active()) return;
    const carried = t.job?.force === true;
    this.cancelJob(t);
    const job: Job = { abort: new AbortController(), force: force || carried };
    t.job = job;
    void this.runJob(t, job, reply);
  }

  /** Runs passes until one reaches the end, retrying failures with the connection backoff. */
  private async runJob(t: RoomTimeline, job: Job, reply: JoinReply): Promise<void> {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    let attempt = 0;
    let restarts = 0;
    try {
      while (this.current(t, job)) {
        try {
          const result = await this.pass(t, job, reply);
          if (result !== "stale") return;
          restarts += 1;
          if (restarts > MAX_RESTARTS) {
            this.log?.warn("the room kept changing during its catch-up; giving up until the next trigger", { roomId: t.roomId });
            return;
          }
        } catch (err) {
          if (!this.current(t, job)) return;
          const error = toNaradaError(err);
          if (error.code === "room_not_found") {
            // The server no longer knows the room for this user: it is treated as removed.
            await this.markGone(t);
            return;
          }
          attempt += 1;
          const wait = retryWaitMs(attempt, ctx.random, error);
          this.log?.warn("a room's catch-up failed; retrying", { roomId: t.roomId, attempt, code: error.code, status: error.status, waitMs: wait });
          await this.sleep(ctx, wait, job.abort.signal);
        }
      }
    } finally {
      await this.finishJob(t, job);
    }
  }

  /** The job is over (or was replaced): when it is still the room's job, apply what waited in the buffer and let live events through. */
  private finishJob(t: RoomTimeline, job: Job): Promise<void> {
    return this.enqueue(t, async () => {
      if (t.job !== job) return;
      delete t.job;
      if (!this.active()) return;
      this.afterDrain(t, await this.drain(t));
    }).catch((err: unknown) => {
      this.log?.error("a room's buffer could not be applied", { roomId: t.roomId, error: err });
    });
  }

  private sleep(ctx: ClientContext, ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        ctx.timers.clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = ctx.timers.setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private readRoom(t: RoomTimeline): Promise<RoomRow | undefined> {
    const ctx = this.ctx;
    if (ctx === undefined) return Promise.resolve(undefined);
    return this.enqueue(t, () => ctx.store.read(["rooms"], async (tx: ReadTx) => (await tx.get("rooms", t.roomId)) as unknown as RoomRow | undefined));
  }

  /**
   * One look at the room and what it needs:
   *  - no cursor: the first-open path;
   *  - a gap of at most `LARGE_GAP` events: replay; a larger gap, or a cursor above the reply's high water: drop the cache, then the first-open path;
   *  - a live gap or a full buffer (`force`): replay from the cursor whatever the reply says.
   */
  private async pass(t: RoomTimeline, job: Job, started: JoinReply): Promise<PassResult> {
    const row = await this.readRoom(t);
    const reply = this.latestReply(t, started);
    if (!this.current(t, job)) return "cancelled";
    if (row === undefined) {
      // Not synced yet (or removed): the sync that stores it runs `catchUp` again.
      this.log?.debug("a room has no stored row; its catch-up waits for the sync", { roomId: t.roomId });
      return "done";
    }
    let cursor = row.local.cursor;
    if (cursor !== null) {
      const gap = reply.high_water_sequence - cursor;
      if (gap < 0 || gap > LARGE_GAP) {
        // The cache is dropped instead of leaving a hole (and a cursor above the server's is a restore).
        const dropped = await this.dropCache(t, job);
        if (dropped !== "done") return dropped;
        cursor = null;
      } else if (gap > 0 || job.force) {
        const replayed = await this.replayOrReopen(t, job, reply);
        if (replayed !== "done") return replayed;
      }
    }
    if (cursor === null) {
      const opened = await this.firstOpen(t, job, reply);
      if (opened !== "done") return opened;
    }
    // Events were dropped while the buffer was full during this job: the ledger has them.
    while (t.overflow) {
      t.overflow = false;
      const replayed = await this.replayOrReopen(t, job, reply);
      if (replayed !== "done") return replayed;
    }
    return "done";
  }

  /** Replays; when the server says the cursor is useless (below the floor, above the high water), the room is dropped and opened again. */
  private async replayOrReopen(t: RoomTimeline, job: Job, reply: JoinReply): Promise<PassResult> {
    try {
      return await this.replay(t, job);
    } catch (err) {
      if (!isCursorError(err) || !this.current(t, job)) throw err;
      this.log?.info("the cursor is no use to the server; dropping the room's cache and opening it again", { roomId: t.roomId, code: toNaradaError(err).code });
      const dropped = await this.dropCache(t, job);
      if (dropped !== "done") return dropped;
      return this.firstOpen(t, job, reply);
    }
  }

  /** Drops the room's cached messages and clears its cursor and range (one transaction). */
  private async dropCache(t: RoomTimeline, job: Job): Promise<PassResult> {
    const ctx = this.ctx;
    if (ctx === undefined) return "cancelled";
    const outcome = await this.enqueue<PassResult>(t, async () => {
      if (!this.current(t, job)) return "cancelled";
      await ctx.store.write(EVENT_TABLES, async (tx) => {
        await dropRange(tx, t.roomId);
      });
      this.receipts.forget(t.roomId);
      return "done";
    });
    return outcome;
  }

  // ── The first-open path ─────────────────────────────────────────────────────────────────────

  /**
   * The room has no cache: the room channel is already joined, so fetch the newest history page,
   * store it, and set the cursor to the join reply's `high_water_sequence` (or the newest sequence
   * applied since, when the cache was dropped under a room that had been receiving events). Live
   * events that arrived meanwhile wait in the buffer and apply on top when the job finishes.
   */
  private async firstOpen(t: RoomTimeline, job: Job, joined: JoinReply): Promise<PassResult> {
    const ctx = this.ctx;
    if (ctx === undefined) return "cancelled";
    const reply = this.latestReply(t, joined);
    const body = await ctx.http.get<unknown>(`/rooms/${encodeURIComponent(t.roomId)}/history`, {
      envelope: true,
      signal: job.abort.signal,
      query: { limit: PAGE_SIZE },
    });
    if (!this.current(t, job)) return "cancelled";
    const page = readHistoryPage(body);
    if (page === undefined) throw invalidResponse(200);
    const result = await this.enqueue<OpenResult>(t, async () => {
      if (!this.current(t, job)) return { status: "cancelled" };
      return ctx.store.write<OpenResult>(EVENT_TABLES, async (tx) => {
        const row = (await tx.get("rooms", t.roomId)) as unknown as RoomRow | undefined;
        if (row === undefined) return { status: "done" };
        // Another run opened the room (or a sync changed it) since this one looked.
        if (row.local.cursor !== null) return { status: "stale" };
        const stored = await storePage(tx, t.roomId, page.data);
        const local = openRange(row.local, reply.high_water_sequence, { oldest: stored.oldest, hasMore: page.hasMore });
        await tx.put("rooms", { ...row, local } as unknown as Row);
        await this.runHooks(tx, { roomId: t.roomId, cursor: reply.high_water_sequence, created: stored.messages });
        return { status: "done", messages: stored.messages };
      });
    });
    if (result.messages !== undefined) this.receivedNewest(t, result.messages);
    return result.status;
  }

  // ── Replay ──────────────────────────────────────────────────────────────────────────────────

  /**
   * Pages `GET /events` from the cursor until `has_more` is false. Each page is one transaction that
   * applies its events in order (without checking they are contiguous: the ledger is the truth)
   * and moves the cursor to the page's `next_after_sequence`; buffered live events at or below it
   * are dropped.
   */
  private async replay(t: RoomTimeline, job: Job): Promise<PassResult> {
    const ctx = this.ctx;
    if (ctx === undefined) return "cancelled";
    const row = await this.readRoom(t);
    if (!this.current(t, job)) return "cancelled";
    if (row === undefined) return "done";
    const start = row.local.cursor;
    if (start === null) return "stale";
    let cursor: number = start;
    for (;;) {
      const body = await ctx.http.get<unknown>(`/rooms/${encodeURIComponent(t.roomId)}/events`, {
        envelope: true,
        signal: job.abort.signal,
        query: { after_sequence: cursor, limit: REPLAY_PAGE_SIZE },
      });
      if (!this.current(t, job)) return "cancelled";
      const page = readEventsPage(body, t.roomId);
      if (page === undefined) throw invalidResponse(200);
      const from = cursor;
      const result = await this.enqueue<PageResult>(t, async () => {
        if (!this.current(t, job)) return { status: "cancelled" };
        const applied = await ctx.store.write(EVENT_TABLES, (tx) => this.applyPage(tx, t.roomId, from, page));
        if (applied.status === "ok") this.collectMissing(t, applied.missing);
        return applied;
      });
      if (result.status !== "ok") return result.status === "noroom" ? "done" : result.status;
      cursor = result.cursor;
      this.noteApplied(t, cursor);
      this.prune(t, cursor);
      for (const type of result.unreadable) this.log?.warn("an event could not be read; the cursor moved past it", { roomId: t.roomId, type });
      this.receivedNewest(t, result.created);
      if (!page.hasMore) return "done";
    }
  }

  /** One replay page, in one transaction, if the room is still where the page was fetched from. */
  private async applyPage(
    tx: WriteTx,
    roomId: string,
    from: number,
    page: EventsPage,
  ): Promise<PageResult> {
    const row = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
    if (row === undefined) return { status: "noroom" };
    // A full resync cleared the cursor, or a drop moved it: this page belongs to a state that is gone.
    if (row.local.cursor !== from) return { status: "stale" };
    let server: Room = row.server;
    let cursor = from;
    const created: ReceivedMessage[] = [];
    const rows: MessageRow[] = [];
    const unreadable: string[] = [];
    const missing: RoomEvent[] = [];
    for (const event of page.events) {
      if (event.sequence <= cursor) continue;
      const applied = await applyEvent(tx, event, server);
      server = applied.server;
      cursor = event.sequence;
      if (applied.outcome === "unreadable") unreadable.push(event.type);
      if (applied.outcome === "missing") missing.push(event);
      if (applied.outcome === "applied") {
        const message = createdMessage(event);
        if (message !== undefined) created.push(message);
      }
      if (applied.outcome === "applied" || applied.outcome === "stale") {
        const whole = createdRow(event);
        if (whole !== undefined) rows.push(whole);
      }
    }
    cursor = Math.max(cursor, page.next);
    await tx.put("rooms", { ...row, server, local: advance(row.local, cursor) } as unknown as Row);
    await this.runHooks(tx, { roomId, cursor, created: rows });
    return { status: "ok", cursor, created, unreadable, missing };
  }

  /** The newest message of a page or replay was received while the room is open: one delivered receipt for it. */
  private receivedNewest(t: RoomTimeline, messages: readonly (ReceivedMessage | MessageRow)[]): void {
    let newest: ReceivedMessage | undefined;
    for (const m of messages) {
      const candidate = "senderId" in m ? m : { id: m.id, sequence: m.sequence, senderId: m.sender_id };
      if (newest === undefined || candidate.sequence > newest.sequence) newest = candidate;
    }
    if (newest !== undefined) this.receipts.received(t.roomId, newest);
  }

  // ── loadOlder ───────────────────────────────────────────────────────────────────────────────

  private collectMissing(t: RoomTimeline, events: readonly RoomEvent[]): void {
    if (t.older !== undefined) t.older.skipped.push(...events);
  }

  private async runOlder(t: RoomTimeline, load: OlderLoad, ctx: ClientContext): Promise<LoadOlderResult> {
    const row = await this.readRoom(t);
    const start = row?.local.range_start ?? null;
    // No range (the room is not open) or nothing older: there is nothing to load.
    if (row === undefined || start === null || !hasOlder(row.local)) return { loaded: 0, hasOlder: false };
    let body: unknown;
    try {
      body = await ctx.http.get<unknown>(`/rooms/${encodeURIComponent(t.roomId)}/history`, {
        envelope: true,
        signal: load.abort.signal,
        query: { before_sequence: start, limit: PAGE_SIZE },
      });
    } catch (err) {
      // Cancelled (stop, reset): nothing is stored and nobody is waiting for an error.
      if (load.abort.signal.aborted) return { loaded: 0, hasOlder: false };
      if (toNaradaError(err).code === "room_not_found") await this.markGone(t);
      throw err;
    }
    if (load.abort.signal.aborted) return { loaded: 0, hasOlder: false };
    const page = readHistoryPage(body);
    if (page === undefined) throw invalidResponse(200);
    const result = await this.enqueue<LoadOlderResult>(t, async () => {
      if (!this.active() || load.abort.signal.aborted) return { loaded: 0, hasOlder: false };
      // Every event applied up to now has been looked at: the ones that found no row are in `skipped`.
      const skipped = [...load.skipped];
      return ctx.store.write<LoadOlderResult>(EVENT_TABLES, async (tx) => {
        const current = (await tx.get("rooms", t.roomId)) as unknown as RoomRow | undefined;
        if (current === undefined) return { loaded: 0, hasOlder: false };
        // The range moved since the page was asked for (dropped, or reopened): this page does not join it.
        if (current.local.range_start !== start) return { loaded: 0, hasOlder: hasOlder(current.local) };
        const stored = await storePage(tx, t.roomId, page.data);
        for (const event of skipped) await applyEvent(tx, event, current.server);
        const local = lowerStart(current.local, { oldest: stored.oldest, hasMore: page.hasMore });
        await tx.put("rooms", { ...current, local } as unknown as Row);
        return { loaded: stored.messages.length, hasOlder: hasOlder(local) };
      });
    });
    return result;
  }

  // ── A room that is gone ─────────────────────────────────────────────────────────────────────

  /**
   * `room_not_found` or `forbidden` on the join (or `room_not_found` on a replay): the room is
   * treated as removed: a tombstone at its stored version, its messages deleted and its range
   * cleared. The views show `gone` (the Channels service tracks that).
   */
  private async markGone(t: RoomTimeline): Promise<void> {
    const ctx = this.ctx;
    this.reset(t);
    this.receipts.forget(t.roomId);
    if (ctx === undefined) return;
    try {
      await this.enqueue(t, () =>
        ctx.store.write(["rooms", "tombstones", "messages"], async (tx) => {
          const row = (await tx.get("rooms", t.roomId)) as unknown as RoomRow | undefined;
          if (row === undefined) return;
          await applyRemoval(tx, { id: t.roomId, version: row.server.version });
        }),
      );
    } catch (err) {
      this.log?.error("a gone room could not be removed", { roomId: t.roomId, error: err });
    }
  }
}
