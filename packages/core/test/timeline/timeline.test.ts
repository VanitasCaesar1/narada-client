import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Row } from "../../src/store/types";
import { failure, reply, seed } from "../helpers";
import { useFakeClock } from "../connection-setup";
import { ROOM, created, deleted, edited, eventOf, makeRoom, messageOf, reacted, rig, seedRoom, settle, snapshotOnDemand, startOnline, storedMessage } from "./rig";
import type { Rig } from "./rig";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

// ── Helpers ───────────────────────────────────────────────────────────────────────────────────

async function table(r: Rig, name: string): Promise<Row[]> {
  const store = await r.openStore();
  const rows = await store.read([name], (tx) => tx.getAll(name, null));
  await store.close();
  return rows;
}

/** The sequence numbers of the cached messages of the room, in order. */
async function cached(r: Rig, room = ROOM): Promise<number[]> {
  return (await table(r, "messages")).filter((m) => m["room_id"] === room).map((m) => m["sequence"] as number);
}

async function cursorOf(r: Rig, room = ROOM): Promise<number | null | undefined> {
  const row = (await table(r, "rooms")).find((x) => x["room_id"] === room);
  return row === undefined ? undefined : ((row["local"] as { cursor: number | null }).cursor);
}

/** The `local` part of the room: the cursor and the range. */
async function localOf(r: Rig, room = ROOM): Promise<{ cursor: number | null; range_start: number | null; range_end: number | null }> {
  const row = (await table(r, "rooms")).find((x) => x["room_id"] === room);
  return row?.["local"] as { cursor: number | null; range_start: number | null; range_end: number | null };
}

async function messageById(r: Rig, id: string): Promise<Row | undefined> {
  return (await table(r, "messages")).find((m) => m["id"] === id);
}

/** A room with a cursor and cached messages, a join reply at `hw`, and the ledger's events; the client is online and the room mounted. */
async function openRoom(r: Rig, opts: { cursor: number | null; hw: number; messages?: number[]; events?: Row[]; pages?: Row[] }): Promise<() => void> {
  await seedRoom(r, ROOM, opts.cursor, opts.messages ?? []);
  r.hw.set(ROOM, opts.hw);
  const ledger = r.ledger();
  ledger.highWater = opts.hw;
  if (opts.events !== undefined) ledger.add(...opts.events);
  if (opts.pages !== undefined) ledger.messages = opts.pages;
  await startOnline(r);
  const release = r.timelines.mount(ROOM);
  await settle();
  return release;
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const createdRange = (from: number, to: number): Row[] => range(from, to).map((n) => created(ROOM, n, `message${n}`));

// ── First open ────────────────────────────────────────────────────────────────────────────────

describe("the first-open path", () => {
  it("joins the room first, then loads the newest page of 50, with the cursor at the join reply's high water", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 60, pages: range(1, 60).map((n) => messageOf(ROOM, n, `message${n}`)) });
    expect(r.rt.joined()).toContain(`room:${ROOM}`);
    expect(r.calls("history")).toEqual([`/rooms/${ROOM}/history?limit=50`]);
    expect(r.calls("events")).toEqual([]);
    expect(await cached(r)).toEqual(range(11, 60));
    expect(await cursorOf(r)).toBe(60);
  });

  it("applies live events that arrive during the fetch on top, and drops the ones at or below the high water", async () => {
    const r = rig();
    await seedRoom(r, ROOM, null);
    r.hw.set(ROOM, 5);
    const ledger = r.ledger();
    ledger.messages = range(1, 5).map((n) => messageOf(ROOM, n, `message${n}`));
    const open = ledger.hold("history");
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(await cursorOf(r)).toBeNull();
    r.push(created(ROOM, 5, "message5", { body: "from the live push" }));
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 7, "message7"));
    await settle();
    // Nothing is applied while the page is on its way: there is no cursor yet.
    expect(await cached(r)).toEqual([]);
    open();
    await settle();
    expect(await cursorOf(r)).toBe(7);
    expect(await cached(r)).toEqual(range(1, 7));
    expect(await messageById(r, "message5")).toMatchObject({ body: "body of message5" });
  });

  it("a message the page already shows past the high water is applied once more without changing it", async () => {
    const r = rig();
    await seedRoom(r, ROOM, null);
    r.hw.set(ROOM, 5);
    const ledger = r.ledger();
    ledger.messages = range(1, 6).map((n) => messageOf(ROOM, n, `message${n}`));
    const open = ledger.hold("history");
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    r.push(created(ROOM, 6, "message6"));
    open();
    await settle();
    expect(await cursorOf(r)).toBe(6);
    expect(await cached(r)).toEqual(range(1, 6));
  });

  it("an empty room opens with its cursor and no messages", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 3 });
    expect(await cursorOf(r)).toBe(3);
    expect(await cached(r)).toEqual([]);
  });

  it("does nothing for a room that is not stored: the sync that stores it runs catchUp", async () => {
    const r = rig();
    r.hw.set(ROOM, 4);
    r.ledger().messages = [messageOf(ROOM, 4, "message4")];
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(r.calls("history")).toEqual([]);
    expect(await table(r, "rooms")).toEqual([]);
  });
});

// ── Live events ───────────────────────────────────────────────────────────────────────────────

describe("live events", () => {
  it("applies events in order, each one moving the cursor", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 7, "message7"));
    await settle();
    expect(await cursorOf(r)).toBe(7);
    expect(await cached(r)).toEqual(range(1, 7));
    expect(r.calls("events")).toEqual([]);
  });

  it("drops duplicates and events at or below the cursor", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(created(ROOM, 5, "message5", { body: "replayed" }));
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 6, "message6", { body: "twice" }));
    r.push(created(ROOM, 3, "message3", { body: "old" }));
    await settle();
    expect(await cursorOf(r)).toBe(6);
    expect(await cached(r)).toEqual(range(1, 6));
    expect(await messageById(r, "message6")).toMatchObject({ body: "body of message6" });
    expect(await messageById(r, "message5")).toMatchObject({ body: "body of message5" });
  });

  it("applies events that arrive out of order once the missing one comes, with no replay", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(created(ROOM, 7, "message7"));
    r.push(created(ROOM, 8, "message8"));
    await settle();
    expect(await cursorOf(r)).toBe(5);
    expect(r.timers.delays).toContain(500);
    r.push(created(ROOM, 6, "message6"));
    await settle();
    expect(await cursorOf(r)).toBe(8);
    expect(await cached(r)).toEqual(range(1, 8));
    expect(r.calls("events")).toEqual([]);
    // The gap closed, so the 500 ms timer is gone.
    expect(r.timers.delays).not.toContain(500);
  });

  it("replays from the cursor when a gap is still open after 500 ms", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5), events: createdRange(6, 8) });
    r.push(created(ROOM, 8, "message8"));
    await settle();
    expect(r.calls("events")).toEqual([]);
    r.timers.fire(500);
    await settle();
    expect(r.calls("events")).toEqual([`/rooms/${ROOM}/events?after_sequence=5&limit=100`]);
    expect(await cursorOf(r)).toBe(8);
    expect(await cached(r)).toEqual(range(1, 8));
  });

  it("starts the replay at once when the buffer holds 500 events", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5), events: createdRange(6, 506) });
    // Event 6 never arrives; 7 to 506 are 500 events.
    for (const event of createdRange(7, 506)) r.push(event);
    await settle();
    // No timer was fired: the full buffer started the replay.
    expect(r.calls("events")[0]).toBe(`/rooms/${ROOM}/events?after_sequence=5&limit=100`);
    expect(r.calls("events")).toHaveLength(6);
    expect(await cursorOf(r)).toBe(506);
    expect((await cached(r)).length).toBe(506);
  });

  it("events dropped while the buffer is full are replayed once more after the replay", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5), events: createdRange(6, 506) });
    const open = r.ledger().hold("events");
    for (const event of createdRange(7, 506)) r.push(event);
    await settle();
    // The replay is waiting for the server; one more event finds the buffer full and is dropped.
    r.push(created(ROOM, 507, "message507"));
    await settle();
    open();
    await settle();
    const calls = r.calls("events");
    expect(calls[0]).toBe(`/rooms/${ROOM}/events?after_sequence=5&limit=100`);
    expect(calls.at(-1)).toBe(`/rooms/${ROOM}/events?after_sequence=506&limit=100`);
    expect(await cursorOf(r)).toBe(506);
  });

  it("holds live events back while a replay runs and applies them after it", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    // A join reply with a higher high water starts a replay; hold its reply.
    const ledger = r.ledger();
    ledger.add(...createdRange(6, 8));
    const open = ledger.hold("events");
    r.hw.set(ROOM, 8);
    r.rt.closeChannel(`room:${ROOM}`);
    await settle();
    r.timers.fire(1000);
    await settle();
    // Event 6 follows the cursor, but the replay owns the room until it is done: it is not applied under it.
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 9, "message9"));
    await settle();
    expect(await cursorOf(r)).toBe(5);
    open();
    await settle();
    expect(await cursorOf(r)).toBe(9);
    expect(await cached(r)).toEqual(range(1, 9));
    // The replay was not interrupted and started over.
    expect(r.calls("events")).toEqual([`/rooms/${ROOM}/events?after_sequence=5&limit=100`]);
  });
});

// ── What an event may insert ──────────────────────────────────────────────────────────────────

describe("which events insert a row", () => {
  it("a live edit of a message that is not cached creates no row, and the cursor moves on", async () => {
    const r = rig();
    // A cache that lacks message 3, for instance one that was dropped.
    await openRoom(r, { cursor: 10, hw: 10, messages: range(8, 10) });
    r.push(edited(ROOM, 11, "message3", 3, 2, "edited"));
    r.push(reacted(ROOM, 12, "message3", "user2", "+"));
    r.push(deleted(ROOM, 13, "message3", 3, 3));
    await settle();
    expect(await cursorOf(r)).toBe(13);
    expect(await cached(r)).toEqual(range(8, 10));
  });

  it("an edit of a cached message updates it", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(edited(ROOM, 6, "message4", 4, 2, "fixed"));
    await settle();
    expect(await messageById(r, "message4")).toMatchObject({ body: "fixed", revision: 2 });
    expect(await cached(r)).toEqual(range(1, 5));
  });

  it("skips events for hidden messages and still moves the cursor", async () => {
    const r = rig();
    await seed(r, "hidden_messages", [{ room_id: ROOM, message_id: "message7" }]);
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 7, "message7"));
    r.push(reacted(ROOM, 8, "message7", "user2", "+"));
    r.push(created(ROOM, 9, "message9"));
    await settle();
    expect(await cursorOf(r)).toBe(9);
    expect(await cached(r)).toEqual([1, 2, 3, 4, 5, 6, 9]);
  });

  it("skips hidden messages in a replay too", async () => {
    const r = rig();
    await seed(r, "hidden_messages", [{ room_id: ROOM, message_id: "message7" }]);
    await openRoom(r, { cursor: 5, hw: 8, messages: range(1, 5), events: createdRange(6, 8) });
    expect(await cursorOf(r)).toBe(8);
    expect(await cached(r)).toEqual([1, 2, 3, 4, 5, 6, 8]);
  });

  it("an event of an unknown type only moves the cursor", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(eventOf(ROOM, 6, "poll.opened", null, { question: "?" }));
    r.push(created(ROOM, 7, "message7"));
    await settle();
    expect(await cursorOf(r)).toBe(7);
    expect(await cached(r)).toEqual([1, 2, 3, 4, 5, 7]);
  });

  it("room.updated and membership events change the stored room", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5 });
    r.push(eventOf(ROOM, 6, "room.updated", null, { room_id: ROOM, name: "renamed", frozen: true, send_until: null, changed: ["name", "frozen"] }));
    await settle();
    const row = (await table(r, "rooms"))[0] as { server: { name: string; policy: { frozen: boolean } }; local: { cursor: number } };
    expect(row.server).toMatchObject({ name: "renamed", policy: { frozen: true } });
    expect(row.local.cursor).toBe(6);
  });
});

// ── catchUp ───────────────────────────────────────────────────────────────────────────────────

describe("catchUp after a join", () => {
  it("does nothing for a room that is up to date", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    expect(r.calls("events")).toEqual([]);
    expect(r.calls("history")).toEqual([]);
  });

  it("replays a gap of a few events from the cursor", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 8, messages: range(1, 5), events: createdRange(6, 8) });
    expect(r.calls("events")).toEqual([`/rooms/${ROOM}/events?after_sequence=5&limit=100`]);
    expect(r.calls("history")).toEqual([]);
    expect(await cursorOf(r)).toBe(8);
    expect(await cached(r)).toEqual(range(1, 8));
  });

  it("pages a longer replay: each page is one request and one transaction", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 255, messages: range(1, 5), events: createdRange(6, 255) });
    expect(r.calls("events")).toEqual([
      `/rooms/${ROOM}/events?after_sequence=5&limit=100`,
      `/rooms/${ROOM}/events?after_sequence=105&limit=100`,
      `/rooms/${ROOM}/events?after_sequence=205&limit=100`,
    ]);
    expect(await cursorOf(r)).toBe(255);
    expect((await cached(r)).length).toBe(255);
  });

  it("a gap of exactly 1,000 events is still replayed (10 pages)", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 1005, messages: [1, 2, 3], events: createdRange(6, 1005) });
    expect(r.calls("events")).toHaveLength(10);
    expect(r.calls("history")).toEqual([]);
    expect(await cursorOf(r)).toBe(1005);
    expect(await cached(r)).toContain(3);
  });

  it("a gap of more than 1,000 events drops the room's cached messages and loads the newest page", async () => {
    const r = rig();
    await seedRoom(r, "room2", 7, [6, 7]);
    await openRoom(r, {
      cursor: 5,
      hw: 1006,
      messages: range(1, 5),
      pages: range(960, 1006).map((n) => messageOf(ROOM, n, `message${n}`)),
    });
    expect(r.calls("events")).toEqual([]);
    expect(r.calls("history")).toEqual([`/rooms/${ROOM}/history?limit=50`]);
    expect(await cached(r)).toEqual(range(960, 1006));
    expect(await cursorOf(r)).toBe(1006);
    // Another room's cache is not touched.
    expect(await cached(r, "room2")).toEqual([6, 7]);
  });

  it("runs after every join of the room, including after the channel is closed and joined again", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.ledger().add(...createdRange(6, 9));
    r.hw.set(ROOM, 9);
    r.rt.closeChannel(`room:${ROOM}`);
    await settle();
    r.timers.fire(1000);
    await settle();
    expect(r.calls("events")).toEqual([`/rooms/${ROOM}/events?after_sequence=5&limit=100`]);
    expect(await cursorOf(r)).toBe(9);
  });

  it("runs for every mounted room after a sync (design step 6)", async () => {
    const r = rig({ withSync: true });
    r.server.on("GET /sync", (call) =>
      call.path.includes("cursor=")
        ? reply(200, { data: { rooms: [], removals: [], message_hides: [] }, full_resync: false, next_cursor: "c2", has_more: false })
        : reply(200, { data: { rooms: [makeRoom(ROOM, 3)], removals: [], message_hides: [] }, full_resync: true, next_cursor: "c1", has_more: false }),
    );
    r.hw.set(ROOM, 4);
    r.ledger().highWater = 4;
    r.ledger().messages = range(1, 4).map((n) => messageOf(ROOM, n, `message${n}`));
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(r.calls("history").length).toBeGreaterThanOrEqual(1);
    expect(await cursorOf(r)).toBe(4);
    expect(await cached(r)).toEqual(range(1, 4));
  });

  it("keeps what was applied since the join when a full resync drops the cache: the cursor is not left below the page", async () => {
    const r = rig({ withSync: true });
    const resync = await snapshotOnDemand(r);
    // The join reply says 2; message 3 arrives live and applies, then the snapshot drops the room's cache.
    const ledger = r.ledger();
    await openRoom(r, { cursor: 2, hw: 2, messages: [1, 2], pages: range(1, 2).map((n) => messageOf(ROOM, n, `message${n}`)) });
    ledger.add(created(ROOM, 3, "message3"));
    ledger.messages = range(1, 3).map((n) => messageOf(ROOM, n, `message${n}`));
    r.push(created(ROOM, 3, "message3"));
    await settle();
    expect(await localOf(r)).toMatchObject({ cursor: 3, range_end: 3 });
    const open = ledger.hold("history");
    await resync();
    expect(await localOf(r)).toMatchObject({ cursor: null, range_start: null, range_end: null });
    expect(await cached(r)).toEqual([]);
    open();
    await settle();
    // The page holds message 3; the join reply (2) is older than what this client already saw.
    expect(await cached(r)).toEqual([1, 2, 3]);
    expect(await localOf(r)).toMatchObject({ cursor: 3, range_start: 1, range_end: 3 });
    expect(r.calls("events")).toEqual([]);
  });

  it("a cursor that live events moved above the join reply is no reason to drop the cache when the room is mounted again", async () => {
    const r = rig();
    const release = await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 7, "message7"));
    await settle();
    expect(await cursorOf(r)).toBe(7);
    release();
    r.timelines.mount(ROOM); // within the channel's linger: no new join, the old reply (5) is what catchUp has
    await settle();
    expect(r.calls("history")).toEqual([]);
    expect(await cached(r)).toEqual(range(1, 7));
    expect(await cursorOf(r)).toBe(7);
  });

  it("starts over when a full resync cleared the room's cursor during a replay", async () => {
    const r = rig();
    await seedRoom(r, ROOM, 5, range(1, 5));
    r.hw.set(ROOM, 8);
    const ledger = r.ledger();
    ledger.highWater = 8;
    ledger.add(...createdRange(6, 8));
    ledger.messages = range(1, 8).map((n) => messageOf(ROOM, n, `message${n}`));
    const open = ledger.hold("events");
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    // The snapshot's last page: the room's messages and cursor are dropped.
    const store = await r.openStore();
    await store.write(["rooms", "messages"], async (tx) => {
      const row = (await tx.get("rooms", ROOM)) as { local: Record<string, unknown> };
      await tx.put("rooms", { ...row, local: { ...row.local, cursor: null, range_start: null, range_end: null } });
      await tx.clear("messages");
    });
    await store.close();
    open();
    await settle();
    expect(r.calls("history")).toHaveLength(1);
    expect(await cursorOf(r)).toBe(8);
    expect(await cached(r)).toEqual(range(1, 8));
  });
});

// ── cursor_below_floor and cursor_after_high_water ────────────────────────────────────────────

describe("replay errors", () => {
  it("cursor_below_floor drops the cache and reopens the room instead of replaying from the floor", async () => {
    const r = rig();
    r.server.queue(`GET /rooms/${ROOM}/events`, failure(409, "cursor_below_floor", { floor_sequence: 40 }));
    await openRoom(r, { cursor: 5, hw: 9, messages: range(1, 5), pages: range(3, 9).map((n) => messageOf(ROOM, n, `message${n}`)) });
    expect(r.calls("events")).toEqual([`/rooms/${ROOM}/events?after_sequence=5&limit=100`]);
    expect(r.calls("events").some((c) => c.includes("after_sequence=40"))).toBe(false);
    expect(r.calls("history")).toEqual([`/rooms/${ROOM}/history?limit=50`]);
    expect(await cached(r)).toEqual(range(3, 9));
    expect(await cursorOf(r)).toBe(9);
  });

  it("cursor_after_high_water on a replay does the same", async () => {
    const r = rig();
    r.server.queue(`GET /rooms/${ROOM}/events`, failure(409, "cursor_after_high_water", { high_water_sequence: 3 }));
    await openRoom(r, { cursor: 5, hw: 8, messages: range(1, 5), pages: range(4, 8).map((n) => messageOf(ROOM, n, `message${n}`)) });
    expect(r.calls("history")).toHaveLength(1);
    expect(await cached(r)).toEqual(range(4, 8));
    expect(await cursorOf(r)).toBe(8);
  });

  it("a cursor above the join reply's high water (a restore) drops the cache without asking the server", async () => {
    const r = rig();
    await openRoom(r, { cursor: 20, hw: 10, messages: range(15, 20), pages: range(6, 10).map((n) => messageOf(ROOM, n, `message${n}`)) });
    expect(r.calls("events")).toEqual([]);
    expect(r.calls("history")).toHaveLength(1);
    expect(await cached(r)).toEqual(range(6, 10));
    expect(await cursorOf(r)).toBe(10);
  });
});

// ── A room that is gone ───────────────────────────────────────────────────────────────────────

describe("a room that is gone", () => {
  it("room_not_found on the join writes a tombstone at the stored version and deletes the room's messages", async () => {
    const r = rig();
    await seed(r, "rooms", [
      {
        room_id: ROOM,
        server: makeRoom(ROOM, 4),
        local: { cursor: 5, range_start: null, range_end: null, archived_key: 0, activity_key: "" },
      },
    ]);
    await seed(r, "messages", range(1, 5).map((n) => storedMessage(ROOM, n, `message${n}`)));
    r.rt.joinReply = (topic) =>
      topic.startsWith("room:")
        ? { status: "error", response: { code: "room_not_found", message: "Room not found.", status: 404, details: {} } }
        : { status: "ok", response: {} };
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(r.channels.roomStatus(ROOM)).toBe("gone");
    expect(await table(r, "tombstones")).toEqual([{ room_id: ROOM, version: 4 }]);
    expect(await table(r, "rooms")).toEqual([]);
    expect(await cached(r)).toEqual([]);
  });

  it("room_not_found on a replay treats the room as removed too", async () => {
    const r = rig();
    r.server.queue(`GET /rooms/${ROOM}/events`, failure(404, "room_not_found"));
    await seedRoom(r, ROOM, 5, range(1, 5));
    r.hw.set(ROOM, 8);
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(await table(r, "tombstones")).toEqual([{ room_id: ROOM, version: 1 }]);
    expect(await cached(r)).toEqual([]);
  });
});

// ── Lifecycle ─────────────────────────────────────────────────────────────────────────────────

describe("stop and resetLocalData", () => {
  it("stop cancels a first open that is on its way: its page is never written", async () => {
    const r = rig();
    await seedRoom(r, ROOM, null);
    r.hw.set(ROOM, 5);
    const ledger = r.ledger();
    ledger.messages = range(1, 5).map((n) => messageOf(ROOM, n, `message${n}`));
    const open = ledger.hold("history");
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    await r.client.stop();
    open();
    await settle();
    expect(await cached(r)).toEqual([]);
    expect(await cursorOf(r)).toBeNull();
  });

  it("stop cancels a replay the same way", async () => {
    const r = rig();
    await seedRoom(r, ROOM, 5, range(1, 5));
    r.hw.set(ROOM, 8);
    const ledger = r.ledger();
    ledger.add(...createdRange(6, 8));
    const open = ledger.hold("events");
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    await r.client.stop();
    open();
    await settle();
    expect(await cursorOf(r)).toBe(5);
    expect(await cached(r)).toEqual(range(1, 5));
  });

  it("resetLocalData cancels the work in flight and ignores events until the cache is cleared", async () => {
    const r = rig();
    await seedRoom(r, ROOM, 5, range(1, 5));
    r.hw.set(ROOM, 8);
    const ledger = r.ledger();
    ledger.add(...createdRange(6, 8));
    const open = ledger.hold("events");
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    await r.client.resetLocalData();
    open();
    await settle();
    expect(await table(r, "rooms")).toEqual([]);
    expect(await cached(r)).toEqual([]);
  });

  it("applies events again after the reset", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    await r.client.resetLocalData();
    // The sync would bring the room back; put it back by hand.
    await seedRoom(r, ROOM, 5, range(1, 5));
    r.push(created(ROOM, 6, "message6"));
    await settle();
    expect(await cursorOf(r)).toBe(6);
  });
});

describe("views", () => {
  it("leaves the room channel 10 s after the last view and forgets the room", async () => {
    const r = rig();
    const release = await openRoom(r, { cursor: 5, hw: 5, messages: range(1, 5) });
    const second = r.timelines.mount(ROOM);
    release();
    expect(r.channels.roomStatus(ROOM)).toBe("joined");
    second();
    second();
    expect(r.channels.roomStatus(ROOM)).toBe("lingering");
    r.timers.fire(10_000);
    await settle();
    expect(r.rt.left()).toEqual([`room:${ROOM}`]);
  });
});
