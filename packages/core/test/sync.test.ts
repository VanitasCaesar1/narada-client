import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Channels } from "../src/channels";
import { Connection } from "../src/connection";
import type { Service } from "../src/client";
import { SYNC_CURSOR_KEY, Sync } from "../src/sync";
import type { SyncResult } from "../src/sync";
import type { Row } from "../src/store/types";
import { USER_ID, failure, outboxRow, reply, seed, setup } from "./helpers";
import type { Call, Setup } from "./helpers";
import { flush, useFakeClock } from "./connection-setup";
import { FakeRealtime, makeAppState } from "./socket-helpers";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

const INBOX = `inbox:${USER_ID}`;

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────────

function makeRoom(id: string, version: number, over: Record<string, unknown> = {}): Row {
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

/** A stored `rooms` row, with the `local` part the timeline would have written. */
function storedRoom(id: string, version: number, local: Record<string, unknown> = {}, over: Record<string, unknown> = {}): Row {
  return {
    room_id: id,
    server: makeRoom(id, version, over),
    local: { cursor: null, range_start: null, range_end: null, archived_key: 0, activity_key: "", ...local },
  };
}

function storedMessage(room: string, sequence: number, id: string): Row {
  return { room_id: room, sequence, id, sender_id: "sender1", client_message_id: `client-${id}`, body: `body ${id}`, revision: 1 };
}

interface PageInit {
  rooms?: Row[];
  removals?: { id: string; reason?: string; version: number }[];
  hides?: { room_id: string; message_id: string }[];
  full?: boolean;
  next: string;
  more?: boolean;
}

/** A `GET /sync` reply: a Log response, so its paging fields sit next to `data`. */
function page(init: PageInit): Response {
  return reply(200, {
    data: {
      rooms: init.rooms ?? [],
      removals: (init.removals ?? []).map((r) => ({ reason: "left", ...r })),
      message_hides: init.hides ?? [],
    },
    full_resync: init.full ?? false,
    next_cursor: init.next,
    has_more: init.more ?? false,
  });
}

/** A snapshot page. */
const snap = (init: Omit<PageInit, "full">): Response => page({ ...init, full: true });

const cursorOf = (call: Call): string | undefined => new URL(`http://x${call.path}`).searchParams.get("cursor") ?? undefined;

/** The cursors of the `GET /sync` calls so far; undefined for a call without one. */
const syncCursors = (s: Rig): (string | undefined)[] => s.server.calls.filter((c) => c.path.startsWith("/sync")).map(cursorOf);

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

interface Rig extends Setup {
  rt: FakeRealtime;
  connection: Connection;
  sync: Sync;
  appState: ReturnType<typeof makeAppState>;
  synced: SyncResult[];
}

function rig(extra: (connection: Connection) => Service[] = () => [], withSync = true): Rig {
  const rt = new FakeRealtime();
  const connection = new Connection();
  const channels = new Channels(connection);
  const sync = new Sync(channels, connection);
  const appState = makeAppState();
  const s = setup({
    services: [connection, channels, ...(withSync ? [sync] : []), ...extra(connection)],
    adapter: { WebSocket: rt.WebSocket, appState },
  });
  const synced: SyncResult[] = [];
  sync.onSynced((r) => void synced.push(r));
  return { ...s, rt, connection, sync, appState, synced };
}

async function startOnline(s: Rig): Promise<void> {
  await s.client.start();
  await flush();
}

async function table(s: Setup, name: string): Promise<Row[]> {
  const store = await s.openStore();
  const rows = await store.read([name], (tx) => tx.getAll(name, null));
  await store.close();
  return rows;
}

async function cursor(s: Setup): Promise<unknown> {
  const rows = await table(s, "meta");
  return rows.find((r) => r["name"] === SYNC_CURSOR_KEY)?.["value"];
}

async function roomIds(s: Setup): Promise<string[]> {
  return (await table(s, "rooms")).map((r) => String(r["room_id"]));
}

async function roomRow(s: Setup, id: string): Promise<Row | undefined> {
  return (await table(s, "rooms")).find((r) => r["room_id"] === id);
}

const versionOf = (row: Row | undefined): unknown => (row?.["server"] as Row | undefined)?.["version"];
const localOf = (row: Row | undefined): Row => (row?.["local"] ?? {}) as Row;

async function messageIds(s: Setup): Promise<string[]> {
  return (await table(s, "messages")).map((r) => String(r["id"]));
}

async function tombstones(s: Setup): Promise<Record<string, unknown>> {
  return Object.fromEntries((await table(s, "tombstones")).map((r) => [String(r["room_id"]), r["version"]]));
}

async function hiddenIds(s: Setup): Promise<string[]> {
  return (await table(s, "hidden_messages")).map((r) => `${String(r["room_id"])}/${String(r["message_id"])}`);
}

function push(s: Rig, event: string, payload: unknown): void {
  s.rt.pushEvent(INBOX, event, payload);
}

const updated = (room: Row, reason = "room.updated", messageId: string | null = null): unknown => ({ reason, message_id: messageId, room });

/** The server answers `GET /sync` with these replies in turn; a call after the last one gets an empty incremental page. */
function script(s: Rig, ...replies: (Response | ((call: Call) => Response | Promise<Response>))[]): void {
  s.server.queue("GET /sync", ...replies);
  s.server.on("GET /sync", () => page({ next: "idle-cursor" }));
}

// ── Starting ──────────────────────────────────────────────────────────────────────────────────

describe("when it runs", () => {
  it("calls /sync only after the inbox channel is joined, and the client is online once the engine has started", async () => {
    const s = rig();
    const joinedAtCall: string[][] = [];
    s.server.on("GET /sync", () => {
      joinedAtCall.push(s.rt.joined());
      return page({ next: "c1" });
    });
    const seen: string[] = [];
    s.client.connection.subscribe(() => void seen.push(s.client.connection.get().state));
    await startOnline(s);
    expect(joinedAtCall).toHaveLength(1);
    expect(joinedAtCall[0]).toContain(INBOX);
    expect(seen).toEqual(["starting", "connecting", "online"]);
  });

  it("stays connecting while a registered sync engine has not started, then goes online", async () => {
    // A stand-in for an engine that never starts: it only registers, so the connection waits for it.
    const s = rig((connection) => [{ start: () => connection.requireSync(), stop: () => Promise.resolve() }], false);
    await startOnline(s);
    expect(s.rt.joined()).toContain(INBOX);
    expect(s.client.connection.get().state).toBe("connecting");
    s.connection.reportSyncStarted();
    expect(s.client.connection.get().state).toBe("online");
  });

  it("is online without a sync engine registered (the engine is optional for the connection)", async () => {
    const s = rig(() => [], false);
    await startOnline(s);
    expect(s.client.connection.get().state).toBe("online");
  });

  it("runs again after a reconnect, from the saved cursor", async () => {
    const s = rig();
    script(s, page({ rooms: [makeRoom("room1", 3)], next: "c1" }));
    await startOnline(s);
    expect(await cursor(s)).toBe("c1");
    s.rt.last.serverClose(1006);
    await flush();
    expect(s.client.connection.get().state).toBe("offline");
    s.timers.fire(500);
    await flush();
    expect(s.client.connection.get().state).toBe("online");
    expect(syncCursors(s)).toEqual([undefined, "c1"]);
  });
});

// ── Paging and snapshots ──────────────────────────────────────────────────────────────────────

describe("a snapshot", () => {
  it("pages with next_cursor, then runs one incremental call from the last cursor", async () => {
    const s = rig();
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4), makeRoom("room2", 5)], next: "page2", more: true }),
      snap({ rooms: [makeRoom("room3", 6)], next: "page3", more: true }),
      snap({ rooms: [makeRoom("room4", 7)], next: "after-snapshot", more: false }),
      page({ rooms: [makeRoom("room2", 9)], next: "after-incremental" }),
    );
    await startOnline(s);
    expect(syncCursors(s)).toEqual([undefined, "page2", "page3", "after-snapshot"]);
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2", "room3", "room4"]);
    expect(versionOf(await roomRow(s, "room2"))).toBe(9);
    expect(await cursor(s)).toBe("after-incremental");
    expect(s.synced).toEqual([{ snapshot: true }]);
  });

  it("writes each page as it arrives, and saves no cursor before the last page", async () => {
    const s = rig();
    const second = gate();
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4)], next: "page2", more: true }),
      async () => {
        await second.wait;
        return snap({ rooms: [makeRoom("room2", 5)], next: "final", more: false });
      },
    );
    await startOnline(s);
    // The inbox renders after the first page ...
    expect(await roomIds(s)).toEqual(["room1"]);
    // ... but the snapshot's page cursors are in memory only.
    expect(await cursor(s)).toBeUndefined();
    second.open();
    await flush();
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2"]);
    expect(await cursor(s)).toBe("idle-cursor");
  });

  it("deletes rooms it did not list (no tombstone), and drops every room's messages, range and cursor", async () => {
    const s = rig();
    await seed(s, "rooms", [
      storedRoom("room1", 4, { cursor: 40, range_start: 10, range_end: 40 }),
      storedRoom("room2", 4, { cursor: 8, range_start: 1, range_end: 8 }),
      storedRoom("gone", 3, { cursor: 5, range_start: 1, range_end: 5 }),
    ]);
    await seed(s, "messages", [storedMessage("room1", 40, "msg1"), storedMessage("room2", 8, "msg2"), storedMessage("gone", 5, "msg3")]);
    script(s, snap({ rooms: [makeRoom("room1", 4), makeRoom("room2", 5)], next: "c1" }));
    await startOnline(s);
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2"]);
    expect(await tombstones(s)).toEqual({});
    expect(await messageIds(s)).toEqual([]);
    for (const id of ["room1", "room2"]) {
      expect(localOf(await roomRow(s, id))).toMatchObject({ cursor: null, range_start: null, range_end: null });
    }
  });

  it("keeps hidden_messages and the outbox through a full resync", async () => {
    const s = rig();
    await seed(s, "hidden_messages", [
      { room_id: "room1", message_id: "msg1" },
      { room_id: "gone", message_id: "msg9" },
    ]);
    await seed(s, "outbox", [outboxRow("op1", "queued"), outboxRow("op2", "failed")]);
    await seed(s, "rooms", [storedRoom("gone", 3)]);
    script(s, snap({ rooms: [makeRoom("room1", 4)], next: "c1" }));
    await startOnline(s);
    expect(await roomIds(s)).toEqual(["room1"]);
    expect((await hiddenIds(s)).sort()).toEqual(["gone/msg9", "room1/msg1"]);
    expect((await table(s, "outbox")).map((r) => r["op_id"]).sort()).toEqual(["op1", "op2"]);
  });

  it("keeps the local part of a stored room that the snapshot lists, apart from the range and cursor", async () => {
    const s = rig();
    await seed(s, "rooms", [storedRoom("room1", 4, { cursor: 7, range_start: 2, range_end: 7 })]);
    script(s, snap({ rooms: [makeRoom("room1", 4, { archived: true, last_message_at: "2026-01-02T03:04:05.000000Z" })], next: "c1" }));
    await startOnline(s);
    const row = await roomRow(s, "room1");
    expect(localOf(row)).toEqual({
      cursor: null,
      range_start: null,
      range_end: null,
      archived_key: 1,
      activity_key: "2026-01-02T03:04:05.000000Z",
    });
  });

  it("an interrupted snapshot starts over after a restart: the listed set is not kept", async () => {
    const s = rig();
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4), makeRoom("room2", 4)], next: "page2", more: true }),
      // The page that would finish the snapshot never arrives before the stop.
      () => new Promise<Response>(() => undefined),
    );
    await startOnline(s);
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2"]);
    expect(await cursor(s)).toBeUndefined();
    await s.client.stop();
    await flush();

    // The next start asks again without a cursor; a different snapshot is complete on its own.
    s.server.queue("GET /sync", snap({ rooms: [makeRoom("room1", 5)], next: "final", more: false }));
    await s.client.start();
    await flush();
    expect(syncCursors(s)).toEqual([undefined, "page2", undefined, "final"]);
    expect(await roomIds(s)).toEqual(["room1"]); // room2 was not in the new snapshot
    expect(await cursor(s)).toBe("idle-cursor");
  });

  it("a snapshot cut short by a lost connection does not delete rooms either", async () => {
    const s = rig();
    const stuck = gate();
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4)], next: "page2", more: true }),
      async () => {
        await stuck.wait;
        return snap({ rooms: [makeRoom("room2", 5)], next: "final", more: false });
      },
    );
    await seed(s, "rooms", [storedRoom("room3", 2)]);
    await startOnline(s);
    s.rt.last.serverClose(1006);
    await flush();
    stuck.open();
    await flush();
    // Nothing of the cancelled run is applied after it: room2 is missing, and room3 was not deleted.
    expect((await roomIds(s)).sort()).toEqual(["room1", "room3"]);
    expect(await cursor(s)).toBeUndefined();
  });
});

// ── Incremental sync ──────────────────────────────────────────────────────────────────────────

describe("an incremental sync", () => {
  it("starts from the saved cursor, pages while has_more is true and saves each page's cursor", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 3), storedRoom("room2", 3)]);
    script(
      s,
      page({ rooms: [makeRoom("room1", 5)], next: "c2", more: true }),
      page({ rooms: [makeRoom("room3", 6)], next: "c3", more: false }),
    );
    await startOnline(s);
    expect(syncCursors(s)).toEqual(["saved", "c2"]);
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2", "room3"]);
    expect(versionOf(await roomRow(s, "room1"))).toBe(5);
    expect(await cursor(s)).toBe("c3");
    expect(s.synced).toEqual([{ snapshot: false }]);
  });

  it("keeps cached messages and ranges", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 3, { cursor: 9, range_start: 5, range_end: 9 })]);
    await seed(s, "messages", [storedMessage("room1", 9, "msg1")]);
    script(s, page({ rooms: [makeRoom("room1", 4, { unread_count: 2 })], next: "c2" }));
    await startOnline(s);
    expect(await messageIds(s)).toEqual(["msg1"]);
    expect(localOf(await roomRow(s, "room1"))).toMatchObject({ cursor: 9, range_start: 5, range_end: 9 });
  });

  it("recomputes the derived index columns from the new server room", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 3)]);
    script(s, page({ rooms: [makeRoom("room1", 4, { archived: true, last_message_at: "2026-02-03T04:05:06.000000Z" })], next: "c2" }));
    await startOnline(s);
    expect(localOf(await roomRow(s, "room1"))).toMatchObject({ archived_key: 1, activity_key: "2026-02-03T04:05:06.000000Z" });
  });

  it("is idempotent: the same page twice leaves the same rows", async () => {
    const s = rig();
    const same = (): Response => page({ rooms: [makeRoom("room1", 4)], removals: [{ id: "room2", version: 6 }], hides: [{ room_id: "room1", message_id: "msg1" }], next: "c2" });
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room2", 3)]);
    script(s, same);
    await startOnline(s);
    const first = [await table(s, "rooms"), await table(s, "tombstones"), await table(s, "hidden_messages")];
    s.rt.last.serverClose(1006);
    await flush();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    s.server.queue("GET /sync", same);
    s.timers.fire(500);
    await flush();
    expect([await table(s, "rooms"), await table(s, "tombstones"), await table(s, "hidden_messages")]).toEqual(first);
  });

  it("ignores an older copy of a stored room, and replaces it at an equal or higher version", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 5, {}, { name: "stored" }), storedRoom("room2", 5, {}, { name: "stored" }), storedRoom("room3", 5, {}, { name: "stored" })]);
    script(
      s,
      page({
        rooms: [makeRoom("room1", 4, { name: "older" }), makeRoom("room2", 5, { name: "equal" }), makeRoom("room3", 6, { name: "newer" })],
        next: "c2",
      }),
    );
    await startOnline(s);
    const names = Object.fromEntries((await table(s, "rooms")).map((r) => [r["room_id"], (r["server"] as Row)["name"]]));
    expect(names).toEqual({ room1: "stored", room2: "equal", room3: "newer" });
  });
});

// ── Live pushes and pages, in either order ────────────────────────────────────────────────────

describe("live pushes and paged updates", () => {
  it("a live update newer than the page's copy wins, when the push arrives while the page is on its way", async () => {
    const s = rig();
    const held = gate();
    script(s, async () => {
      await held.wait;
      return snap({ rooms: [makeRoom("room1", 3, { name: "paged" })], next: "c1" });
    });
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 5, { name: "live" })));
    await flush();
    expect(versionOf(await roomRow(s, "room1"))).toBe(5);
    held.open();
    await flush();
    const row = await roomRow(s, "room1");
    expect(versionOf(row)).toBe(5);
    expect((row?.["server"] as Row)["name"]).toBe("live");
  });

  it("a live update older than the page's copy is ignored, when the push arrives after the page", async () => {
    const s = rig();
    script(s, snap({ rooms: [makeRoom("room1", 6, { name: "paged" })], next: "c1" }));
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 4, { name: "late" })));
    await flush();
    expect(((await roomRow(s, "room1"))?.["server"] as Row)["name"]).toBe("paged");
  });

  it("a live update applies before the first page, and a newer live update wins over the page after it", async () => {
    const s = rig();
    const held = gate();
    script(s, async () => {
      await held.wait;
      return snap({ rooms: [makeRoom("room1", 3, { name: "paged" }), makeRoom("room2", 8, { name: "paged" })], next: "c1" });
    });
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 4, { name: "live" })));
    push(s, "inbox.updated", updated(makeRoom("room2", 7, { name: "live" })));
    await flush();
    held.open();
    await flush();
    const names = Object.fromEntries((await table(s, "rooms")).map((r) => [r["room_id"], (r["server"] as Row)["name"]]));
    expect(names).toEqual({ room1: "live", room2: "paged" });
  });

  it("a room created live while the snapshot pages is brought back by the incremental call that follows", async () => {
    const s = rig();
    const held = gate();
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4)], next: "page2", more: true }),
      async () => {
        await held.wait;
        return snap({ rooms: [makeRoom("room2", 5)], next: "after-snapshot" });
      },
      page({ rooms: [makeRoom("room3", 9)], next: "after-incremental" }),
    );
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room3", 9)));
    await flush();
    expect(await roomIds(s)).toContain("room3"); // live pushes apply while the snapshot pages
    held.open();
    await flush();
    // The snapshot did not list it, so its end deleted it; the incremental page restored it.
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2", "room3"]);
    expect(await cursor(s)).toBe("after-incremental");
  });

  it("live pushes apply in the order they arrived", async () => {
    const s = rig();
    script(s, page({ next: "c1" }));
    await startOnline(s);
    for (let version = 1; version <= 5; version++) push(s, "inbox.updated", updated(makeRoom("room1", version, { name: `v${version}` })));
    await flush();
    expect(((await roomRow(s, "room1"))?.["server"] as Row)["name"]).toBe("v5");
  });

  it("an unreadable live payload is ignored", async () => {
    const s = rig();
    script(s, page({ next: "c1" }));
    await startOnline(s);
    push(s, "inbox.updated", { reason: "room.updated", room: { id: "room1" } });
    push(s, "inbox.removed", { id: 5 });
    push(s, "inbox.updated", "nonsense");
    await flush();
    expect(await roomIds(s)).toEqual([]);
    expect(await tombstones(s)).toEqual({});
    expect(s.logs.filter((l) => l.level === "warn" && l.namespace === "sync")).toHaveLength(3);
  });
});

// ── Tombstones ────────────────────────────────────────────────────────────────────────────────

describe("tombstones", () => {
  it("a live removal deletes the room's messages and range, and writes the tombstone", async () => {
    const s = rig();
    await seed(s, "rooms", [storedRoom("room1", 5, { cursor: 9, range_start: 3, range_end: 9 }), storedRoom("room2", 5, { cursor: 4, range_start: 1, range_end: 4 })]);
    await seed(s, "messages", [storedMessage("room1", 8, "msg1"), storedMessage("room1", 9, "msg2"), storedMessage("room2", 4, "msg3")]);
    script(s, page({ next: "c1" }));
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await startOnline(s);
    push(s, "inbox.removed", { id: "room1", reason: "left", version: 7 });
    await flush();
    expect(await roomIds(s)).toEqual(["room2"]);
    expect(await messageIds(s)).toEqual(["msg3"]);
    expect(await tombstones(s)).toEqual({ room1: 7 });
    expect(localOf(await roomRow(s, "room2"))).toMatchObject({ range_start: 1, range_end: 4 }); // other rooms are not touched
  });

  it("a removal from sync does the same", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 5, { cursor: 9, range_start: 3, range_end: 9 })]);
    await seed(s, "messages", [storedMessage("room1", 9, "msg1")]);
    script(s, page({ removals: [{ id: "room1", reason: "hidden", version: 8 }], next: "c2" }));
    await startOnline(s);
    expect(await roomIds(s)).toEqual([]);
    expect(await messageIds(s)).toEqual([]);
    expect(await tombstones(s)).toEqual({ room1: 8 });
  });

  it("an update whose version is not greater than the tombstone is ignored, in a push and in a page", async () => {
    const s = rig();
    await seed(s, "tombstones", [{ room_id: "room1", version: 7 }, { room_id: "room2", version: 7 }]);
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    script(s, page({ rooms: [makeRoom("room2", 7)], next: "c2" }));
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 6)));
    push(s, "inbox.updated", updated(makeRoom("room1", 7)));
    await flush();
    expect(await roomIds(s)).toEqual([]);
    expect(await tombstones(s)).toEqual({ room1: 7, room2: 7 });
  });

  it("a newer version stores the room and clears the tombstone", async () => {
    const s = rig();
    await seed(s, "tombstones", [{ room_id: "room1", version: 7 }, { room_id: "room2", version: 7 }]);
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    script(s, page({ rooms: [makeRoom("room2", 8)], next: "c2" }));
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 8)));
    await flush();
    expect((await roomIds(s)).sort()).toEqual(["room1", "room2"]);
    expect(await tombstones(s)).toEqual({});
  });

  it("a stale removal (the room has a newer version stored) changes nothing", async () => {
    const s = rig();
    await seed(s, "rooms", [storedRoom("room1", 9, { range_start: 1, range_end: 4 })]);
    await seed(s, "messages", [storedMessage("room1", 4, "msg1")]);
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    script(s, page({ next: "c2" }));
    await startOnline(s);
    push(s, "inbox.removed", { id: "room1", reason: "hidden", version: 6 });
    await flush();
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(await messageIds(s)).toEqual(["msg1"]);
    expect(await tombstones(s)).toEqual({});
  });

  it("a removal of a room that is not stored still leaves a tombstone, and a lower removal never lowers it", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    script(s, page({ removals: [{ id: "room1", version: 6 }], next: "c2" }));
    await startOnline(s);
    push(s, "inbox.removed", { id: "room1", reason: "left", version: 4 });
    push(s, "inbox.removed", { id: "room2", reason: "left", version: 3 });
    await flush();
    expect(await tombstones(s)).toEqual({ room1: 6, room2: 3 });
  });

  it("a removal that arrives before the room's older page copy keeps the room out (either order)", async () => {
    const s = rig();
    const held = gate();
    script(s, async () => {
      await held.wait;
      return snap({ rooms: [makeRoom("room1", 4)], next: "c1" });
    });
    await startOnline(s);
    push(s, "inbox.removed", { id: "room1", reason: "left", version: 6 });
    await flush();
    held.open();
    await flush();
    expect(await roomIds(s)).toEqual([]);
    expect(await tombstones(s)).toEqual({ room1: 6 });
  });

  it("a removal, then the same room's later push after a rejoin, brings it back", async () => {
    const s = rig();
    await seed(s, "rooms", [storedRoom("room1", 5)]);
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    script(s, page({ next: "c2" }));
    await startOnline(s);
    push(s, "inbox.removed", { id: "room1", reason: "hidden", version: 6 });
    await flush();
    expect(await roomIds(s)).toEqual([]);
    push(s, "inbox.updated", updated(makeRoom("room1", 9), "message.created"));
    await flush();
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(localOf(await roomRow(s, "room1"))).toMatchObject({ cursor: null, range_start: null, range_end: null });
    expect(await tombstones(s)).toEqual({});
  });
});

// ── Hidden messages ───────────────────────────────────────────────────────────────────────────

describe("message hides", () => {
  it("each entry of message_hides is remembered and its cached message row is deleted", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 3, { range_start: 1, range_end: 3 })]);
    await seed(s, "messages", [storedMessage("room1", 1, "msg1"), storedMessage("room1", 2, "msg2"), storedMessage("room1", 3, "msg3")]);
    script(
      s,
      page({
        rooms: [makeRoom("room1", 4)],
        hides: [
          { room_id: "room1", message_id: "msg2" },
          { room_id: "room1", message_id: "uncached" },
        ],
        next: "c2",
      }),
    );
    await startOnline(s);
    expect(await messageIds(s)).toEqual(["msg1", "msg3"]);
    expect((await hiddenIds(s)).sort()).toEqual(["room1/msg2", "room1/uncached"]);
    expect(localOf(await roomRow(s, "room1"))).toMatchObject({ range_start: 1, range_end: 3 });
  });

  it("a live message.hidden replaces the room and applies the hide", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 3)]);
    await seed(s, "messages", [storedMessage("room1", 1, "msg1"), storedMessage("room1", 2, "msg2")]);
    script(s, page({ next: "c2" }));
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 4, { last_message_preview: "after hide" }), "message.hidden", "msg2"));
    await flush();
    expect(await messageIds(s)).toEqual(["msg1"]);
    expect(await hiddenIds(s)).toEqual(["room1/msg2"]);
    expect(((await roomRow(s, "room1"))?.["server"] as Row)["last_message_preview"]).toBe("after hide");
  });

  it("a hide applies even when its room update is older than the stored room", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    await seed(s, "rooms", [storedRoom("room1", 9)]);
    await seed(s, "messages", [storedMessage("room1", 1, "msg1")]);
    script(s, page({ next: "c2" }));
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 4), "message.hidden", "msg1"));
    await flush();
    expect(versionOf(await roomRow(s, "room1"))).toBe(9);
    expect(await messageIds(s)).toEqual([]);
    expect(await hiddenIds(s)).toEqual(["room1/msg1"]);
  });

  it("another reason does not hide anything, whatever its message_id", async () => {
    const s = rig();
    script(s, page({ next: "c1" }));
    await startOnline(s);
    push(s, "inbox.updated", updated(makeRoom("room1", 4), "message.deleted", "msg1"));
    await flush();
    expect(await hiddenIds(s)).toEqual([]);
  });

  it("a hide survives the next full resync", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "saved" }]);
    script(
      s,
      page({ hides: [{ room_id: "room1", message_id: "msg1" }], next: "c2" }),
      failure(409, "sync_cursor_expired"),
      snap({ rooms: [makeRoom("room1", 5)], next: "c3" }),
    );
    await startOnline(s);
    s.rt.last.serverClose(1006);
    await flush();
    s.timers.fire(500);
    await flush();
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(await hiddenIds(s)).toEqual(["room1/msg1"]);
  });
});

// ── Failures and recovery ─────────────────────────────────────────────────────────────────────

describe("sync_cursor_expired", () => {
  it("clears the cursor and starts again from a snapshot", async () => {
    const s = rig();
    await seed(s, "meta", [{ name: SYNC_CURSOR_KEY, value: "old" }]);
    await seed(s, "rooms", [storedRoom("stale", 3, { range_start: 1, range_end: 2 })]);
    await seed(s, "messages", [storedMessage("stale", 2, "msg1")]);
    script(s, failure(409, "sync_cursor_expired"), snap({ rooms: [makeRoom("room1", 4)], next: "fresh" }));
    await startOnline(s);
    expect(syncCursors(s)).toEqual(["old", undefined, "fresh"]);
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(await messageIds(s)).toEqual([]);
    expect(await cursor(s)).toBe("idle-cursor");
    expect(s.synced).toEqual([{ snapshot: true }]);
  });

  it("a snapshot cursor that expires part-way starts the snapshot again", async () => {
    const s = rig();
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4)], next: "page2", more: true }),
      failure(409, "sync_cursor_expired"),
      snap({ rooms: [makeRoom("room2", 5)], next: "final" }),
    );
    await startOnline(s);
    expect(syncCursors(s)).toEqual([undefined, "page2", undefined, "final"]);
    // The first page's room was not in the second snapshot, so the end of that one deleted it.
    expect(await roomIds(s)).toEqual(["room2"]);
  });

  it("an expired answer to a call without a cursor is an ordinary failure: it waits and tries again", async () => {
    const s = rig();
    script(s, failure(409, "sync_cursor_expired"), snap({ rooms: [makeRoom("room1", 4)], next: "c1" }));
    await startOnline(s);
    expect(syncCursors(s)).toEqual([undefined]);
    expect(s.timers.delays).toContain(500);
    s.timers.fire(500);
    await flush();
    expect(syncCursors(s)).toEqual([undefined, undefined, "c1"]); // the snapshot, then its incremental call
    expect(await roomIds(s)).toEqual(["room1"]);
  });
});

describe("failures", () => {
  it("retries a failed call with the connection backoff, and the client stays online", async () => {
    const s = rig();
    script(s, failure(503, "auth_unavailable"), failure(500, "internal_error"), page({ rooms: [makeRoom("room1", 4)], next: "c1" }));
    await startOnline(s);
    expect(s.client.connection.get().state).toBe("online");
    expect(syncCursors(s)).toHaveLength(1);
    s.timers.fire(500); // attempt 1: random 0.5 of 1000 ms
    await flush();
    expect(syncCursors(s)).toHaveLength(2);
    s.timers.fire(1000); // attempt 2: random 0.5 of 2000 ms
    await flush();
    expect(syncCursors(s)).toHaveLength(3);
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(await cursor(s)).toBe("c1");
  });

  it("waits as long as a rate limit says", async () => {
    const s = rig();
    script(s, failure(429, "rate_limited", {}, { "retry-after": "7" }), page({ next: "c1" }));
    await startOnline(s);
    expect(s.timers.delays).toContain(7000);
  });

  it("a reply that is not a sync page is an invalid response, retried", async () => {
    const s = rig();
    script(s, reply(200, { data: { rooms: "no" }, full_resync: false, has_more: false }), page({ next: "c1" }));
    await startOnline(s);
    expect(s.synced).toEqual([]);
    s.timers.fire(500);
    await flush();
    expect(s.synced).toEqual([{ snapshot: false }]);
  });

  it("leaves out entries it cannot read and applies the rest", async () => {
    const s = rig();
    script(s, page({ rooms: [makeRoom("room1", 4), { id: "room2" }], removals: [{ id: "room3", version: 2 }, { version: 1 } as never], next: "c1" }));
    await startOnline(s);
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(await tombstones(s)).toEqual({ room3: 2 });
    expect(s.logs.some((l) => l.level === "warn" && l.namespace === "sync")).toBe(true);
  });

  it("a lost inbox channel cancels the run: its late page is not applied", async () => {
    const s = rig();
    const late = gate();
    script(s, async () => {
      await late.wait;
      return page({ rooms: [makeRoom("room1", 4)], next: "late" });
    });
    await startOnline(s);
    s.rt.last.serverClose(1006);
    await flush();
    late.open();
    await flush();
    expect(await roomIds(s)).toEqual([]);
    expect(await cursor(s)).toBeUndefined();
  });

  it("a stopped client applies nothing more, live pushes included", async () => {
    const s = rig();
    script(s, page({ next: "c1" }));
    await startOnline(s);
    await s.client.stop();
    push(s, "inbox.updated", updated(makeRoom("room1", 4)));
    await flush();
    expect(await roomIds(s)).toEqual([]);
  });
});

// ── resetLocalData ────────────────────────────────────────────────────────────────────────────

describe("resetLocalData", () => {
  it("drops the cache and the cursor, then syncs again from a snapshot; the outbox and the hides stay", async () => {
    const s = rig();
    await seed(s, "hidden_messages", [{ room_id: "room1", message_id: "msg1" }]);
    await seed(s, "outbox", [outboxRow("op1", "queued")]);
    script(
      s,
      snap({ rooms: [makeRoom("room1", 4)], next: "c1" }),
      page({ next: "c1b" }),
      snap({ rooms: [makeRoom("room2", 5)], next: "c2" }),
    );
    await startOnline(s);
    expect(await roomIds(s)).toEqual(["room1"]);
    await s.client.resetLocalData();
    await flush();
    expect(syncCursors(s)).toEqual([undefined, "c1", undefined, "c2"]);
    expect(await roomIds(s)).toEqual(["room2"]);
    expect(await hiddenIds(s)).toEqual(["room1/msg1"]);
    expect((await table(s, "outbox")).map((r) => r["op_id"])).toEqual(["op1"]);
    expect(s.synced).toEqual([{ snapshot: true }, { snapshot: true }]);
  });

  it("a page that is still on its way when the cache is reset is not applied", async () => {
    const s = rig();
    const old = gate();
    script(
      s,
      async () => {
        await old.wait;
        return page({ rooms: [makeRoom("stale", 4)], next: "old-cursor" });
      },
      snap({ rooms: [makeRoom("room1", 5)], next: "fresh" }),
    );
    await startOnline(s);
    await s.client.resetLocalData();
    old.open();
    await flush();
    expect(await roomIds(s)).toEqual(["room1"]);
    expect(await cursor(s)).toBe("idle-cursor");
  });

  it("does not start a sync while the inbox channel is not joined; the next join does", async () => {
    const s = rig();
    script(s, page({ next: "c1" }), snap({ rooms: [makeRoom("room1", 5)], next: "c2" }));
    await startOnline(s);
    s.rt.last.serverClose(1006);
    await flush();
    const before = syncCursors(s).length;
    await s.client.resetLocalData();
    await flush();
    expect(syncCursors(s)).toHaveLength(before);
    s.timers.fire(500);
    await flush();
    expect(syncCursors(s).slice(before)).toEqual([undefined, "c2"]);
    expect(await roomIds(s)).toEqual(["room1"]);
  });

  it("still works on a stopped client, which has no services to tell", async () => {
    const s = rig();
    script(s, snap({ rooms: [makeRoom("room1", 4)], next: "c1" }));
    await startOnline(s);
    await s.client.stop();
    await s.client.resetLocalData();
    expect(await roomIds(s)).toEqual([]);
    expect(await cursor(s)).toBeUndefined();
  });
});

// ── The listener ──────────────────────────────────────────────────────────────────────────────

describe("onSynced", () => {
  it("is called once per run that reached the end, not for a cancelled one", async () => {
    const s = rig();
    const held = gate();
    script(
      s,
      async () => {
        await held.wait;
        return page({ next: "c1" });
      },
      page({ next: "c2" }),
    );
    await startOnline(s);
    s.rt.last.serverClose(1006);
    await flush();
    held.open();
    await flush();
    expect(s.synced).toEqual([]);
    s.timers.fire(500);
    await flush();
    expect(s.synced).toEqual([{ snapshot: false }]);
  });
});
