// The sync engine (see the design, "Sync engine (the inbox)"): brings the cached rooms up to date
// after every inbox join, and applies the live `inbox.updated` and `inbox.removed` pushes.
//
// A run, after the inbox channel is joined:
//   1. page `GET /sync` from `meta.sync_cursor` (none on a first run) until `has_more` is false;
//   2. each page is one transaction: rooms replace the stored ones, removals become tombstones, and
//      each `message_hides` entry joins `hidden_messages` and loses its cached message row;
//   3. a snapshot (`full_resync: true`) keeps its page cursors and the set of listed room ids in
//      memory only. After its last page, one transaction deletes the rooms it did not list (no
//      tombstones), drops every room's cached messages, range and cursor, and saves the final
//      cursor; the incremental call that follows brings back anything that changed while it paged.
//
// Live pushes and sync pages apply through the same functions, so the version rule decides and the
// order in which they arrive does not matter. Store writes follow "fetch first, then write": a page
// is fetched, then applied in one transaction that awaits nothing but the transaction.

import { retryWaitMs } from "./backoff";
import type { Channels } from "./channels";
import type { ClientContext, Service } from "./client";
import type { Connection } from "./connection";
import { invalidResponse, toNaradaError } from "./errors";
import { getMeta } from "./meta";
import type { Logger } from "./log";
import { activityKey, archivedKey } from "./store/schema";
import type { Row, WriteTx } from "./store/types";
import type { components } from "@narada/protocol";

type Room = components["schemas"]["Room"];

/** The `meta` row of the cache group that holds the cursor of the last applied sync page. */
export const SYNC_CURSOR_KEY = "sync_cursor";

/** The tables a sync write may touch. */
const SYNC_TABLES = ["meta", "rooms", "tombstones", "messages", "hidden_messages"];

// ── Stored shapes ─────────────────────────────────────────────────────────────────────────────

/**
 * What a sync reply never overwrites: the timeline's cursor and cached range (Timelines, Group 8)
 * and the two derived index columns, which follow `server`.
 */
export interface LocalRoom {
  /** Highest sequence number applied; null when the room has no cursor. */
  cursor: number | null;
  /** The one cached range of messages; both are null when the room has none. */
  range_start: number | null;
  range_end: number | null;
  /** Whether history older than `range_start` exists: false once a history page said there is no more. Meaningful only with a range. */
  has_older?: boolean;
  /** 0 or 1: `server.archived`. */
  archived_key: 0 | 1;
  /** `server.last_message_at`, or "". */
  activity_key: string;
}

/** A row of `rooms`. */
export interface RoomRow {
  room_id: string;
  server: Room;
  local: LocalRoom;
}

/** A row of `tombstones`. */
export interface TombstoneRow {
  room_id: string;
  version: number;
}

/** What `onSynced` listeners are told. */
export interface SyncResult {
  /** The run went through a snapshot: every room's cached messages and range were dropped. */
  snapshot: boolean;
}

export type SyncedListener = (result: SyncResult) => void;

/** The `local` part of a room that has none yet. */
export function emptyLocal(server: Pick<Room, "archived" | "last_message_at">): LocalRoom {
  return {
    cursor: null,
    range_start: null,
    range_end: null,
    archived_key: archivedKey(server.archived),
    activity_key: activityKey(server.last_message_at),
  };
}

// ── Reading what the server sent ──────────────────────────────────────────────────────────────

/** A removal: `inbox.removed`, or an entry of `removals`. */
export interface Removal {
  id: string;
  version: number;
}
interface Hide {
  room_id: string;
  message_id: string;
}
interface Page {
  rooms: Room[];
  removals: Removal[];
  message_hides: Hide[];
  full_resync: boolean;
  next_cursor: string;
  has_more: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isRoom(value: unknown): value is Room {
  return isObject(value) && typeof value["id"] === "string" && value["id"] !== "" && isVersion(value["version"]);
}

function isRemoval(value: unknown): value is Removal {
  return isObject(value) && typeof value["id"] === "string" && value["id"] !== "" && isVersion(value["version"]);
}

function isHide(value: unknown): value is Hide {
  return isObject(value) && typeof value["room_id"] === "string" && typeof value["message_id"] === "string";
}

/** Reads a `/sync` body; entries that are not usable are left out and logged. */
function parsePage(body: unknown, log: Logger): Page | null {
  if (!isObject(body) || !isObject(body["data"])) return null;
  const { full_resync, next_cursor, has_more } = body;
  if (typeof full_resync !== "boolean" || typeof next_cursor !== "string" || typeof has_more !== "boolean") return null;
  const data = body["data"];
  const list = (name: string): unknown[] => (Array.isArray(data[name]) ? (data[name] as unknown[]) : []);
  const rooms = list("rooms").filter(isRoom);
  const removals = list("removals").filter(isRemoval);
  const hides = list("message_hides").filter(isHide);
  const skipped = list("rooms").length - rooms.length + (list("removals").length - removals.length) + (list("message_hides").length - hides.length);
  if (skipped > 0) log.warn("a sync page had entries that could not be read; they were skipped", { skipped });
  return {
    rooms,
    removals: removals.map((r) => ({ id: r.id, version: r.version })),
    message_hides: hides.map((h) => ({ room_id: h.room_id, message_id: h.message_id })),
    full_resync,
    next_cursor,
    has_more,
  };
}

// ── The version rules, in one place ───────────────────────────────────────────────────────────

/**
 * Stores `room` when its version is not older than the stored one and greater than the room's
 * tombstone; a stored room keeps its `local` part (the derived columns follow the new `server`). A
 * newer version also deletes the tombstone. Returns whether it was stored.
 */
async function applyRoom(tx: WriteTx, room: Room): Promise<boolean> {
  const tomb = (await tx.get("tombstones", room.id)) as TombstoneRow | undefined;
  if (tomb !== undefined && !(room.version > tomb.version)) return false;
  const stored = (await tx.get("rooms", room.id)) as RoomRow | undefined;
  if (stored !== undefined && room.version < stored.server.version) return false;
  const base = stored?.local ?? emptyLocal(room);
  const row: RoomRow = {
    room_id: room.id,
    server: room,
    local: { ...base, archived_key: archivedKey(room.archived), activity_key: activityKey(room.last_message_at) },
  };
  await tx.put("rooms", row as unknown as Row);
  if (tomb !== undefined) await tx.delete("tombstones", room.id);
  return true;
}

/**
 * A removal (`inbox.removed`, or an entry of `removals`): the room's messages are deleted, the room
 * (and with it its cached range) is dropped, and the tombstone keeps the highest version seen. A
 * removal older than the stored room is stale (the room came back since) and does nothing.
 */
export async function applyRemoval(tx: WriteTx, removal: Removal): Promise<boolean> {
  const stored = (await tx.get("rooms", removal.id)) as RoomRow | undefined;
  if (stored !== undefined && removal.version < stored.server.version) return false;
  const tomb = (await tx.get("tombstones", removal.id)) as TombstoneRow | undefined;
  await tx.deleteRange("messages", null, { prefix: [removal.id] });
  if (stored !== undefined) await tx.delete("rooms", removal.id);
  const version = tomb === undefined ? removal.version : Math.max(tomb.version, removal.version);
  const row: TombstoneRow = { room_id: removal.id, version };
  await tx.put("tombstones", row as unknown as Row);
  return true;
}

/** A message this user hid, from any device: remembered, and removed from the cache. */
export async function applyHide(tx: WriteTx, hide: Hide): Promise<void> {
  await tx.put("hidden_messages", { room_id: hide.room_id, message_id: hide.message_id });
  const cached = await tx.getAll("messages", "by_id", { lower: hide.message_id, upper: hide.message_id });
  for (const row of cached) await tx.delete("messages", [row["room_id"] as string, row["sequence"] as number]);
}

/**
 * The end of a snapshot: rooms it did not list are deleted (no tombstones) and every remaining
 * room loses its cached messages, range and cursor. `hidden_messages` and the outbox are not touched.
 */
async function finishSnapshot(tx: WriteTx, listed: ReadonlySet<string>): Promise<void> {
  const rooms = (await tx.getAll("rooms", null)) as unknown as RoomRow[];
  for (const row of rooms) {
    if (!listed.has(row.room_id)) {
      await tx.delete("rooms", row.room_id);
    } else if (row.local.cursor !== null || row.local.range_start !== null || row.local.range_end !== null) {
      await tx.put("rooms", { ...row, local: { ...row.local, cursor: null, range_start: null, range_end: null } } as unknown as Row);
    }
  }
  await tx.clear("messages");
}

// ── The service ───────────────────────────────────────────────────────────────────────────────

export class Sync implements Service {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private unsubscribers: (() => void)[] = [];
  private readonly syncedListeners = new Set<SyncedListener>();
  /** Changes whenever the running sync is cancelled or replaced, so a stale one can tell. */
  private epoch = 0;
  private abort: AbortController | undefined;
  private inboxJoined = false;
  /** Live pushes apply one after the other, in the order they arrived. */
  private live: Promise<unknown> = Promise.resolve();

  private readonly channels: Channels;
  private readonly connection: Connection;

  constructor(channels: Channels, connection: Connection) {
    this.channels = channels;
    this.connection = connection;
  }

  /**
   * Calls `cb` after every run that reached the end of the inbox, with what it did. Timelines run
   * `catchUp(room)` for each mounted room from it (design step 6). Returns the unsubscribe function.
   */
  onSynced(cb: SyncedListener): () => void {
    this.syncedListeners.add(cb);
    return () => {
      this.syncedListeners.delete(cb);
    };
  }

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("sync");
    this.inboxJoined = false;
    this.connection.requireSync();
    this.unsubscribers = [
      // Live pushes apply from the moment the channel exists, before, during and after a page.
      this.channels.subscribe({ kind: "inbox" }, "inbox.updated", (payload) => {
        this.enqueueLive(() => this.applyUpdated(payload));
      }),
      this.channels.subscribe({ kind: "inbox" }, "inbox.removed", (payload) => {
        this.enqueueLive(() => this.applyRemoved(payload));
      }),
      this.connection.onInbox((joined) => {
        this.inboxJoined = joined;
        if (joined) this.begin();
        else this.halt();
      }),
    ];
  }

  async stop(): Promise<void> {
    for (const off of this.unsubscribers.splice(0)) off();
    this.halt();
    this.inboxJoined = false;
    // Let a live push that is already writing finish before the store goes away.
    await this.live.catch(() => undefined);
    this.ctx = undefined;
    this.log = undefined;
  }

  /**
   * Called around `resetLocalData()`. Before: the running sync is cancelled, so none of its writes
   * land after the clear. After: the cursor and the cache are gone, so a new run starts from a
   * snapshot (when the inbox channel is joined; otherwise the next join starts it).
   */
  async onCacheReset(phase: "before" | "after"): Promise<void> {
    if (this.ctx === undefined) return;
    if (phase === "before") {
      this.halt();
      await this.live.catch(() => undefined);
    } else if (this.inboxJoined) {
      this.begin();
    }
  }

  // ── Runs ────────────────────────────────────────────────────────────────────────────────────

  private halt(): void {
    this.epoch += 1;
    this.abort?.abort();
    this.abort = undefined;
  }

  private begin(): void {
    this.halt();
    const epoch = this.epoch;
    const abort = new AbortController();
    this.abort = abort;
    // The engine has started: the client may report `online`.
    this.connection.reportSyncStarted();
    void this.run(epoch, abort.signal);
  }

  private alive(epoch: number): boolean {
    return epoch === this.epoch && this.ctx !== undefined && this.ctx.isActive();
  }

  /** Runs until a pass reaches the end, retrying failures with the connection backoff. */
  private async run(epoch: number, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (this.alive(epoch)) {
      try {
        const snapshot = await this.pass(epoch, signal);
        if (snapshot === undefined || !this.alive(epoch)) return;
        for (const cb of [...this.syncedListeners]) {
          try {
            cb({ snapshot });
          } catch (err) {
            this.log?.error("a sync listener threw", { error: err });
          }
        }
        return;
      } catch (err) {
        if (!this.alive(epoch)) return;
        const error = toNaradaError(err);
        attempt += 1;
        const wait = retryWaitMs(attempt, this.ctx?.random ?? Math.random, error);
        this.log?.warn("the sync failed; retrying", { attempt, code: error.code, status: error.status, waitMs: wait, requestId: error.requestId });
        await this.sleep(wait, signal);
      }
    }
  }

  /**
   * One pass over the stream: from the saved cursor (none: a snapshot) to the end. Resolves whether
   * a snapshot was applied, or undefined when the run was cancelled.
   */
  private async pass(epoch: number, signal: AbortSignal): Promise<boolean | undefined> {
    const ctx = this.ctx;
    if (ctx === undefined) return undefined;
    const { store, http } = ctx;
    const log = ctx.log("sync");
    let cursor = await store.read(["meta"], (tx) => getMeta<string>(tx, SYNC_CURSOR_KEY));
    if (!this.alive(epoch)) return undefined;
    /** The room ids the snapshot in progress has listed; memory only. */
    let listed: Set<string> | undefined;
    let sawSnapshot = false;
    for (;;) {
      let body: unknown;
      try {
        body = await http.get<unknown>("/sync", {
          envelope: true,
          signal,
          ...(cursor === undefined ? {} : { query: { cursor } }),
        });
      } catch (err) {
        if (!this.alive(epoch)) return undefined;
        // An unusable cursor (expired, rotated key, another user's): forget it and start at the snapshot.
        if (cursor !== undefined && toNaradaError(err).code === "sync_cursor_expired") {
          log.info("the sync cursor expired; starting again from a snapshot");
          await store.write(["meta"], (tx) => tx.delete("meta", SYNC_CURSOR_KEY));
          cursor = undefined;
          listed = undefined;
          continue;
        }
        throw err;
      }
      if (!this.alive(epoch)) return undefined;
      const page = parsePage(body, log);
      if (page === null) throw invalidResponse(200);

      let finish: ReadonlySet<string> | undefined;
      if (page.full_resync) {
        sawSnapshot = true;
        listed = new Set([...(listed ?? []), ...page.rooms.map((r) => r.id)]);
        if (!page.has_more) finish = listed;
      } else {
        listed = undefined;
      }
      // A snapshot page saves no cursor until its last page; an incremental page saves its own.
      const save = page.full_resync && page.has_more ? undefined : page.next_cursor;
      await store.write(SYNC_TABLES, async (tx) => {
        for (const room of page.rooms) await applyRoom(tx, room);
        for (const removal of page.removals) await applyRemoval(tx, removal);
        for (const hide of page.message_hides) await applyHide(tx, hide);
        if (finish !== undefined) await finishSnapshot(tx, finish);
        if (save !== undefined) await tx.put("meta", { name: SYNC_CURSOR_KEY, value: save });
      });
      cursor = page.next_cursor;
      if (finish !== undefined) listed = undefined;
      // After a snapshot's last page the loop goes on at once: one incremental call applies what
      // changed while the snapshot paged. It ends with the first incremental page that has no more.
      if (!page.has_more && finish === undefined) return sawSnapshot;
      if (!this.alive(epoch)) return undefined;
    }
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    const ctx = this.ctx;
    return new Promise((resolve) => {
      if (ctx === undefined || signal.aborted) {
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

  // ── Live pushes ─────────────────────────────────────────────────────────────────────────────

  private enqueueLive(apply: () => Promise<void>): void {
    this.live = this.live.then(apply).catch((err: unknown) => {
      this.log?.error("a live inbox event could not be applied", { error: err });
    });
  }

  /** `inbox.updated`: the whole room, and for reason `message.hidden` the hidden message too. */
  private async applyUpdated(payload: unknown): Promise<void> {
    const ctx = this.ctx;
    if (ctx === undefined || !ctx.isActive()) return;
    if (!isObject(payload) || !isRoom(payload["room"])) {
      this.log?.warn("an inbox.updated event could not be read");
      return;
    }
    const room = payload["room"];
    const hidden = payload["reason"] === "message.hidden" && typeof payload["message_id"] === "string" ? payload["message_id"] : undefined;
    await ctx.store.write(SYNC_TABLES, async (tx) => {
      await applyRoom(tx, room);
      // A hide is a fact, whatever the room's version: it applies even when the room is older.
      if (hidden !== undefined) await applyHide(tx, { room_id: room.id, message_id: hidden });
    });
  }

  /** `inbox.removed`: a tombstone, and the room's messages and range are gone. */
  private async applyRemoved(payload: unknown): Promise<void> {
    const ctx = this.ctx;
    if (ctx === undefined || !ctx.isActive()) return;
    if (!isRemoval(payload)) {
      this.log?.warn("an inbox.removed event could not be read");
      return;
    }
    const removal: Removal = { id: payload.id, version: payload.version };
    await ctx.store.write(SYNC_TABLES, async (tx) => {
      await applyRemoval(tx, removal);
    });
  }
}
