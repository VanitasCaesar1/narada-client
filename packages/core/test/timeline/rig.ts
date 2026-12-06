// The timeline tests' client: Connection, Channels and Timelines over a fake realtime server and a
// fake HTTP server that serves one ledger per room (`GET /events`, `GET /history`).

import { vi } from "vitest";
import { Channels } from "../../src/channels";
import type { RuntimeAdapter } from "../../src/adapter";
import type { Service } from "../../src/client";
import { Connection } from "../../src/connection";
import { SYNC_CURSOR_KEY, Sync } from "../../src/sync";
import { Timelines } from "../../src/timeline/timeline";
import type { Row } from "../../src/store/types";
import { USER_ID, failure, reply, seed, setup } from "../helpers";
import type { Call, Handler, Setup } from "../helpers";
import { flush } from "../connection-setup";
import { FakeRealtime, makeAppState } from "../socket-helpers";

export const ROOM = "room1";
export const OTHER = "sender1";
export const STAMP = "2030-01-01T00:00:00Z";

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────

export function makeRoom(id: string, version = 1, over: Record<string, unknown> = {}): Row {
  return {
    id,
    kind: "group",
    external_key: null,
    name: `name of ${id}`,
    last_message_at: null,
    last_message_preview: null,
    last_message_sender_id: null,
    last_message_sequence: 0,
    unread_count: 0,
    high_water_sequence: 0,
    last_read_sequence: 0,
    membership_generation: 1,
    history_start_sequence: 1,
    notifications_muted: false,
    archived: false,
    hidden: false,
    version,
    members: [],
    policy: { permissions: {}, frozen: false, send_until: null, send_blocked: false },
    ...over,
  };
}

/** A stored `rooms` row with the `local` part a timeline would have written. */
export function storedRoom(id: string, local: Record<string, unknown> = {}, over: Record<string, unknown> = {}, version = 1): Row {
  return {
    room_id: id,
    server: makeRoom(id, version, over),
    local: { cursor: null, range_start: null, range_end: null, archived_key: 0, activity_key: "", ...local },
  };
}

/** A `message.created` payload (and, with `reactions` and `receipts` added, a `Message`). */
export function payloadOf(room: string, sequence: number, id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    room_id: room,
    sender_id: OTHER,
    body: `body of ${id}`,
    type: "text",
    custom: {},
    silent: false,
    client_message_id: `client-${id}`,
    reply_to_id: null,
    edited_at: null,
    deleted_at: null,
    sequence,
    revision: 1,
    last_event_sequence: null,
    created_at: STAMP,
    redacted: false,
    attachments: [],
    history_start_sequence: 1,
    history_end_sequence: null,
    membership_generation: 1,
    ...over,
  };
}

/** A message as `GET /history` returns it. */
export function messageOf(room: string, sequence: number, id: string, over: Record<string, unknown> = {}): Row {
  const payload = payloadOf(room, sequence, id, over);
  const { redacted, history_start_sequence, history_end_sequence, membership_generation, ...rest } = payload;
  void redacted;
  void history_start_sequence;
  void history_end_sequence;
  void membership_generation;
  return { ...rest, reactions: [], receipts: [], ...over };
}

/** A stored `messages` row. */
export function storedMessage(room: string, sequence: number, id: string, over: Record<string, unknown> = {}): Row {
  return messageOf(room, sequence, id, over);
}

export function eventOf(room: string, sequence: number, type: string, messageId: string | null, payload: unknown): Row {
  return { id: `event${sequence}`, room_id: room, sequence, type, actor_id: OTHER, message_id: messageId, payload, created_at: STAMP };
}

export const created = (room: string, sequence: number, id: string, over: Record<string, unknown> = {}): Row =>
  eventOf(room, sequence, "message.created", id, payloadOf(room, sequence, id, over));

export const edited = (room: string, sequence: number, id: string, messageSequence: number, revision: number, body: string): Row =>
  eventOf(room, sequence, "message.edited", id, payloadOf(room, messageSequence, id, { revision, body, edited_at: STAMP, redacted: false }));

export const deleted = (room: string, sequence: number, id: string, messageSequence: number, revision: number): Row =>
  eventOf(room, sequence, "message.deleted", id, {
    id,
    room_id: room,
    sequence: messageSequence,
    revision,
    last_event_sequence: sequence,
    deleted_at: STAMP,
  });

export const reacted = (room: string, sequence: number, id: string, user: string, emoji: string, add = true): Row =>
  eventOf(room, sequence, add ? "reaction.added" : "reaction.removed", id, { message_id: id, user_id: user, emoji });

// ── The server's ledger of one room ───────────────────────────────────────────────────────────

const queryOf = (call: Call): URLSearchParams => new URL(`http://x${call.path}`).searchParams;

export class Ledger {
  /** The ledger's events, in sequence order. */
  events: Row[] = [];
  /** The messages `GET /history` serves. */
  messages: Row[] = [];
  /** The room's high water mark. */
  highWater = 0;
  /** A hold that delays the reply of a route until `open()`. */
  private gates = new Map<string, Promise<void>>();

  readonly room: string;

  constructor(room: string, s: Setup) {
    this.room = room;
    s.server.on(`GET /rooms/${room}/events`, (call) => this.eventsReply(call));
    s.server.on(`GET /rooms/${room}/history`, (call) => this.historyReply(call));
  }

  /** Holds the next replies of `route` ("events" or "history") until the returned function is called. */
  hold(route: "events" | "history"): () => void {
    let open: () => void = () => undefined;
    this.gates.set(
      route,
      new Promise<void>((resolve) => {
        open = resolve;
      }),
    );
    return () => {
      this.gates.delete(route);
      open();
    };
  }

  /** Adds events to the ledger and moves the high water mark to the newest. */
  add(...events: Row[]): void {
    this.events.push(...events);
    this.events.sort((a, b) => (a["sequence"] as number) - (b["sequence"] as number));
    this.highWater = Math.max(this.highWater, ...events.map((e) => e["sequence"] as number));
  }

  private async eventsReply(call: Call): Promise<Response> {
    await this.gates.get("events");
    const q = queryOf(call);
    const after = Number(q.get("after_sequence"));
    const limit = Number(q.get("limit") ?? 100);
    const rest = this.events.filter((e) => (e["sequence"] as number) > after);
    const data = rest.slice(0, limit);
    const hasMore = rest.length > data.length;
    const last = data.at(-1)?.["sequence"] as number | undefined;
    const next = hasMore ? (last as number) : Math.max(this.highWater, last ?? after);
    return new Response(
      JSON.stringify({ data, has_more: hasMore, next_after_sequence: next, high_water_sequence: this.highWater, event_floor_sequence: 1, membership_generation: 1 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  private async historyReply(call: Call): Promise<Response> {
    await this.gates.get("history");
    const q = queryOf(call);
    const before = q.get("before_sequence");
    const limit = Number(q.get("limit") ?? 50);
    const pool = this.messages.filter((m) => before === null || (m["sequence"] as number) < Number(before)).sort((a, b) => (b["sequence"] as number) - (a["sequence"] as number));
    const page = pool.slice(0, limit);
    const hasMore = pool.length > page.length;
    const oldest = page.at(-1)?.["sequence"] as number | undefined;
    return new Response(
      JSON.stringify({
        data: [...page].reverse(),
        has_more: hasMore,
        next_before_sequence: hasMore ? (oldest ?? null) : null,
        next_after_sequence: null,
        history_start_sequence: 1,
        history_end_sequence: null,
        membership_generation: 1,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
}

// ── The client ────────────────────────────────────────────────────────────────────────────────

export interface Rig extends Setup {
  rt: FakeRealtime;
  connection: Connection;
  channels: Channels;
  sync: Sync;
  timelines: Timelines;
  /** The high water mark each room's join reply carries. */
  hw: Map<string, number>;
  ledgers: Map<string, Ledger>;
  ledger(room?: string): Ledger;
  /** Pushes a `room.event` on the room's topic. */
  push(event: Row, room?: string): void;
  /** The `GET` calls made for a room's `events` or `history`, with their queries. */
  calls(route: "events" | "history", room?: string): string[];
  /** The `receipt:delivered` frames the client sent, as message ids. */
  receipts(): string[];
}

export function rig(opts: { withSync?: boolean; extra?: (timelines: Timelines) => Service[]; adapter?: Partial<RuntimeAdapter> } = {}): Rig {
  const rt = new FakeRealtime();
  const connection = new Connection();
  const channels = new Channels(connection);
  const sync = new Sync(channels, connection);
  const timelines = new Timelines(channels, sync);
  const appState = makeAppState();
  const s = setup({
    services: [connection, channels, ...(opts.withSync === true ? [sync] : []), timelines, ...(opts.extra?.(timelines) ?? [])],
    adapter: { WebSocket: rt.WebSocket, appState, ...opts.adapter },
  });
  const hw = new Map<string, number>();
  rt.joinReply = (topic) => {
    if (!topic.startsWith("room:")) return { status: "ok", response: {} };
    const room = topic.slice("room:".length);
    return {
      status: "ok",
      response: {
        protocol_version: 1,
        room_id: room,
        kind: "group",
        high_water_sequence: hw.get(room) ?? 0,
        event_floor_sequence: 1,
        joined_sequence: 1,
        membership_generation: 1,
        history_start_sequence: 1,
        last_read_sequence: 0,
        read_watermarks: [],
        unread_count: 0,
      },
    };
  };
  const ledgers = new Map<string, Ledger>();
  const self: Rig = {
    ...s,
    rt,
    connection,
    channels,
    sync,
    timelines,
    hw,
    ledgers,
    ledger: (room = ROOM) => {
      let l = ledgers.get(room);
      if (l === undefined) {
        l = new Ledger(room, s);
        ledgers.set(room, l);
      }
      return l;
    },
    push: (event, room = ROOM) => {
      rt.pushEvent(`room:${room}`, "room.event", event);
    },
    calls: (route, room = ROOM) => s.server.calls.filter((c) => c.path.startsWith(`/rooms/${room}/${route}`)).map((c) => c.path),
    receipts: () => rt.sent("receipt:delivered").map((f) => (f[4] as { message_id: string }).message_id),
  };
  return self;
}

/** Starts the client and lets the connect and the joins finish. */
export async function startOnline(r: Rig): Promise<void> {
  await r.client.start();
  await settle();
}

/** Lets promise chains, frames and the store work finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 4; i++) await flush();
}

/**
 * For a rig with `withSync`: `GET /sync` serves the stored room unchanged, and the returned function
 * makes the inbox channel crash and join again, with the next sync call told its cursor expired, so
 * that the run goes through a snapshot (every room's messages, cursor and range dropped, then
 * `catchUp` for each mounted room). The room channels stay joined: their join replies are not renewed.
 * Call it before the client starts, so that the first run is an ordinary incremental one.
 */
export async function snapshotOnDemand(r: Rig): Promise<() => Promise<void>> {
  await seed(r, "meta", [{ name: SYNC_CURSOR_KEY, value: "cursor0" }]);
  let expired = false;
  r.server.on("GET /sync", (call) => {
    const withCursor = call.path.includes("cursor=");
    if (withCursor && expired) {
      expired = false;
      return failure(409, "sync_cursor_expired");
    }
    const rooms = withCursor ? [] : [makeRoom(ROOM, 3)];
    return reply(200, { data: { rooms, removals: [], message_hides: [] }, full_resync: !withCursor, next_cursor: withCursor ? "cursor2" : "cursor1", has_more: false });
  });
  return async () => {
    expired = true;
    r.rt.crashChannel(`inbox:${USER_ID}`);
    await settle();
    await vi.advanceTimersByTimeAsync(1000); // phoenix.js joins the closed channel again after 1 s
    await settle();
  };
}

/** Seeds a room with a cursor, a range and cached messages (sequence numbers), before the client starts. */
export async function seedRoom(r: Setup, room: string, cursor: number | null, messages: number[] = [], over: Record<string, unknown> = {}): Promise<void> {
  // The cached messages are the range, up to the cursor; a room with a cursor and none has the empty range.
  const range = cursor === null ? {} : { range_start: messages.length > 0 ? Math.min(...messages) : cursor + 1, range_end: cursor };
  await seed(r, "rooms", [storedRoom(room, { cursor, ...range }, over)]);
  await seed(r, "messages", messages.map((sequence) => storedMessage(room, sequence, `message${sequence}`)));
}

export type { Handler };
