import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalRoom } from "../../src/sync";
import { advance, dropRange, hasOlder, lowerStart, openRange } from "../../src/timeline/range";
import { openMemoryStore } from "../../src/store/memory";
import { STORE_SCHEMA } from "../../src/store/schema";
import type { Row } from "../../src/store/types";
import { failure } from "../helpers";
import { useFakeClock } from "../connection-setup";
import { ROOM, created, edited, eventOf, messageOf, reacted, rig, seedRoom, settle, startOnline, storedMessage, storedRoom } from "./rig";
import type { Rig } from "./rig";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

const local = (over: Partial<LocalRoom> = {}): LocalRoom => ({ cursor: null, range_start: null, range_end: null, archived_key: 0, activity_key: "", ...over });
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const history = (from: number, to: number): Row[] => range(from, to).map((n) => messageOf(ROOM, n, `message${n}`));

// ── The range functions ───────────────────────────────────────────────────────────────────────

describe("range", () => {
  it("a first page is the range: from its oldest message to the cursor", () => {
    expect(openRange(local(), 60, { oldest: 11, hasMore: true })).toMatchObject({ cursor: 60, range_start: 11, range_end: 60, has_older: true });
    expect(openRange(local(), 3, { oldest: 1, hasMore: false })).toMatchObject({ cursor: 3, range_start: 1, range_end: 3, has_older: false });
  });

  it("an empty room has the empty range [cursor + 1, cursor] and nothing older", () => {
    const opened = openRange(local(), 3, { oldest: undefined, hasMore: false });
    expect(opened).toMatchObject({ cursor: 3, range_start: 4, range_end: 3 });
    expect(hasOlder(opened)).toBe(false);
  });

  it("applying an event moves the cursor and the range end together, never down", () => {
    const l = openRange(local(), 10, { oldest: 4, hasMore: true });
    expect(advance(l, 11)).toMatchObject({ cursor: 11, range_start: 4, range_end: 11 });
    expect(advance(l, 10)).toBe(l);
    expect(advance(l, 7)).toBe(l);
    // A room with a cursor and no range keeps having none.
    expect(advance(local({ cursor: 2 }), 3)).toMatchObject({ cursor: 3, range_start: null, range_end: null });
  });

  it("loading older lowers the start, and hasOlder follows the page's has_more", () => {
    const l = openRange(local(), 60, { oldest: 11, hasMore: true });
    const lowered = lowerStart(l, { oldest: 4, hasMore: true });
    expect(lowered).toMatchObject({ range_start: 4, range_end: 60 });
    expect(hasOlder(lowered)).toBe(true);
    const last = lowerStart(lowered, { oldest: 1, hasMore: false });
    expect(last.range_start).toBe(1);
    expect(hasOlder(last)).toBe(false);
  });

  it("an empty older page ends the history and does not move the start", () => {
    const l = openRange(local(), 60, { oldest: 11, hasMore: true });
    const done = lowerStart(l, { oldest: undefined, hasMore: true });
    expect(done.range_start).toBe(11);
    expect(hasOlder(done)).toBe(false);
  });

  it("hasOlder is false for a room with no range", () => {
    expect(hasOlder(local())).toBe(false);
  });

  it("dropRange deletes the room's messages only and clears its cursor and range", async () => {
    const store = await openMemoryStore("range-unit", STORE_SCHEMA);
    await store.write(["rooms", "messages"], async (tx) => {
      await tx.put("rooms", storedRoom(ROOM, { cursor: 5, range_start: 1, range_end: 5, has_older: true }));
      for (const n of [1, 2, 3]) await tx.put("messages", storedMessage(ROOM, n, `message${n}`));
      await tx.put("messages", storedMessage("room2", 1, "other1"));
    });
    await store.write(["rooms", "messages"], (tx) => dropRange(tx, ROOM));
    await store.write(["rooms", "messages"], (tx) => dropRange(tx, "room9"));
    const rows = await store.read(["rooms", "messages"], async (tx) => ({
      room: (await tx.get("rooms", ROOM)) as { local: LocalRoom },
      messages: await tx.getAll("messages", null),
    }));
    expect(rows.room.local).toMatchObject({ cursor: null, range_start: null, range_end: null });
    expect(hasOlder(rows.room.local)).toBe(false);
    expect(rows.messages.map((m) => m["room_id"])).toEqual(["room2"]);
    await store.destroy();
  });
});

// ── The range in a running client ─────────────────────────────────────────────────────────────

async function rooms(r: Rig): Promise<Row[]> {
  const store = await r.openStore();
  const rows = await store.read(["rooms"], (tx) => tx.getAll("rooms", null));
  await store.close();
  return rows;
}

async function localOf(r: Rig): Promise<LocalRoom> {
  return ((await rooms(r)).find((x) => x["room_id"] === ROOM) as { local: LocalRoom }).local;
}

async function cached(r: Rig): Promise<number[]> {
  const store = await r.openStore();
  const rows = await store.read(["messages"], (tx) => tx.getAll("messages", null));
  await store.close();
  return rows.filter((m) => m["room_id"] === ROOM).map((m) => m["sequence"] as number);
}

async function messageById(r: Rig, id: string): Promise<Row | undefined> {
  const store = await r.openStore();
  const rows = await store.read(["messages"], (tx) => tx.getAll("messages", "by_id", { lower: id, upper: id }));
  await store.close();
  return rows[0];
}

/** An online client with the room mounted. `pages` is what `GET /history` serves. */
async function openRoom(r: Rig, opts: { cursor: number | null; hw: number; messages?: number[]; events?: Row[]; pages?: Row[] }): Promise<void> {
  await seedRoom(r, ROOM, opts.cursor, opts.messages ?? []);
  r.hw.set(ROOM, opts.hw);
  const ledger = r.ledger();
  ledger.highWater = opts.hw;
  if (opts.events !== undefined) ledger.add(...opts.events);
  if (opts.pages !== undefined) ledger.messages = opts.pages;
  await startOnline(r);
  r.timelines.mount(ROOM);
  await settle();
}

describe("the range while a room opens and events apply", () => {
  it("first open: the page is the range, ending at the cursor", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 60, pages: history(1, 60) });
    expect(await localOf(r)).toMatchObject({ cursor: 60, range_start: 11, range_end: 60, has_older: true });
  });

  it("first open of a short room: the whole history is the range and nothing is older", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 3, pages: history(1, 3) });
    expect(await localOf(r)).toMatchObject({ cursor: 3, range_start: 1, range_end: 3, has_older: false });
  });

  it("an empty room's range grows as messages arrive, and a created message always lands inside it", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 3 });
    expect(await localOf(r)).toMatchObject({ cursor: 3, range_start: 4, range_end: 3 });
    r.push(created(ROOM, 4, "message4"));
    r.push(created(ROOM, 5, "message5"));
    await settle();
    expect(await localOf(r)).toMatchObject({ cursor: 5, range_start: 4, range_end: 5 });
    expect(await cached(r)).toEqual([4, 5]);
  });

  it("applying event N = cursor + 1 sets range_end to N, whatever the event is", async () => {
    const r = rig();
    await openRoom(r, { cursor: 10, hw: 10, messages: range(6, 10) });
    r.push(created(ROOM, 11, "message11"));
    r.push(eventOf(ROOM, 12, "room.updated", null, { room_id: ROOM, name: "renamed", frozen: false, send_until: null, changed: ["name"] }));
    r.push(eventOf(ROOM, 13, "poll.opened", null, {}));
    await settle();
    expect(await localOf(r)).toMatchObject({ cursor: 13, range_start: 6, range_end: 13 });
  });

  it("an event for a message below range_start only advances the cursor and the range end", async () => {
    const r = rig();
    await openRoom(r, { cursor: 10, hw: 10, messages: range(6, 10) });
    r.push(edited(ROOM, 11, "message2", 2, 2, "old message, edited"));
    r.push(reacted(ROOM, 12, "message2", "user2", "+"));
    await settle();
    expect(await localOf(r)).toMatchObject({ cursor: 12, range_start: 6, range_end: 12 });
    expect(await cached(r)).toEqual(range(6, 10));
  });

  it("a replay moves the range end to where the replay ended", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 8, messages: range(1, 5), events: [created(ROOM, 6, "message6"), eventOf(ROOM, 8, "poll.opened", null, {})] });
    expect(await localOf(r)).toMatchObject({ cursor: 8, range_start: 1, range_end: 8 });
  });

  it("a large gap drops the cached messages and the range, then the newest page is the new range", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 1006, messages: range(1, 5), pages: history(960, 1006) });
    expect(await localOf(r)).toMatchObject({ cursor: 1006, range_start: 960, range_end: 1006, has_older: false });
    expect(await cached(r)).toEqual(range(960, 1006));
  });

  it("cursor_below_floor starts the range again from the newest page", async () => {
    const r = rig();
    r.server.queue(`GET /rooms/${ROOM}/events`, failure(409, "cursor_below_floor", { floor_sequence: 40 }));
    await openRoom(r, { cursor: 5, hw: 90, messages: range(1, 5), pages: history(1, 90) });
    expect(await localOf(r)).toMatchObject({ cursor: 90, range_start: 41, range_end: 90, has_older: true });
    expect(await cached(r)).toEqual(range(41, 90));
  });
});

// ── loadOlder ─────────────────────────────────────────────────────────────────────────────────

describe("loadOlder", () => {
  it("pages history before range_start, stores the page and lowers range_start", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    expect(await localOf(r)).toMatchObject({ range_start: 71, range_end: 120 });
    const result = await r.timelines.loadOlder(ROOM);
    expect(result).toEqual({ loaded: 50, hasOlder: true });
    expect(r.calls("history")).toEqual([`/rooms/${ROOM}/history?limit=50`, `/rooms/${ROOM}/history?before_sequence=71&limit=50`]);
    expect(await localOf(r)).toMatchObject({ cursor: 120, range_start: 21, range_end: 120, has_older: true });
    expect(await cached(r)).toEqual(range(21, 120));
  });

  it("hasOlder stays true until a page reports there is no more", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    expect((await r.timelines.loadOlder(ROOM)).hasOlder).toBe(true);
    expect(await r.timelines.loadOlder(ROOM)).toEqual({ loaded: 20, hasOlder: false });
    expect(await localOf(r)).toMatchObject({ range_start: 1, has_older: false });
    expect(await cached(r)).toEqual(range(1, 120));
    // Nothing older: no more requests.
    const before = r.calls("history").length;
    expect(await r.timelines.loadOlder(ROOM)).toEqual({ loaded: 0, hasOlder: false });
    expect(r.calls("history")).toHaveLength(before);
  });

  it("loads older history after a large gap dropped the cache (the old messages come back by scrolling)", async () => {
    const r = rig();
    await openRoom(r, { cursor: 5, hw: 1200, messages: range(1, 5), pages: history(1, 1200) });
    expect(await cached(r)).toEqual(range(1151, 1200));
    await r.timelines.loadOlder(ROOM);
    expect(await localOf(r)).toMatchObject({ range_start: 1101, range_end: 1200 });
  });

  it("does nothing for a room that has no range", async () => {
    const r = rig();
    await seedRoom(r, ROOM, null);
    await startOnline(r);
    expect(await r.timelines.loadOlder(ROOM)).toEqual({ loaded: 0, hasOlder: false });
    expect(r.calls("history")).toEqual([]);
  });

  it("two calls at once share one request", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    const a = r.timelines.loadOlder(ROOM);
    const b = r.timelines.loadOlder(ROOM);
    expect(await a).toEqual(await b);
    expect(r.calls("history").filter((c) => c.includes("before_sequence"))).toHaveLength(1);
  });

  it("applies live events for older messages on top of the page, whether or not the page already shows them", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    const open = r.ledger().hold("history");
    const loading = r.timelines.loadOlder(ROOM);
    await settle();
    // While the page is on its way: a reaction to, and an edit of, messages that are not cached yet.
    r.push(reacted(ROOM, 121, "message30", "user2", "+"));
    r.push(edited(ROOM, 122, "message31", 31, 2, "edited meanwhile"));
    await settle();
    expect(await cached(r)).toEqual(range(71, 120));
    open();
    await loading;
    await settle();
    expect(await messageById(r, "message30")).toMatchObject({ reactions: [{ user_id: "user2", emoji: "+" }] });
    expect(await messageById(r, "message31")).toMatchObject({ body: "edited meanwhile", revision: 2 });
    expect(await localOf(r)).toMatchObject({ cursor: 122, range_start: 21, range_end: 122 });
  });

  it("a page whose range was dropped meanwhile stores nothing", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    const open = r.ledger().hold("history");
    const loading = r.timelines.loadOlder(ROOM);
    await settle();
    // A full resync drops the room's messages and range while the page is on its way.
    const store = await r.openStore();
    await store.write(["rooms", "messages"], async (tx) => {
      const row = (await tx.get("rooms", ROOM)) as { local: Record<string, unknown> };
      await tx.put("rooms", { ...row, local: { ...row.local, cursor: null, range_start: null, range_end: null } });
      await tx.clear("messages");
    });
    await store.close();
    open();
    expect(await loading).toEqual({ loaded: 0, hasOlder: false });
    expect(await cached(r)).toEqual([]);
  });

  it("a hidden message is not stored but the range still covers it", async () => {
    const r = rig();
    const store = await r.openStore();
    await store.write(["hidden_messages"], (tx) => tx.put("hidden_messages", { room_id: ROOM, message_id: "message100" }));
    await store.close();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    await r.timelines.loadOlder(ROOM);
    expect(await cached(r)).toEqual([...range(21, 99), ...range(101, 120)]);
    expect(await localOf(r)).toMatchObject({ range_start: 21 });
  });

  it("stop cancels it: the page is not stored and the call resolves", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    const open = r.ledger().hold("history");
    const loading = r.timelines.loadOlder(ROOM);
    await settle();
    await r.client.stop();
    open();
    expect(await loading).toEqual({ loaded: 0, hasOlder: false });
    expect(await cached(r)).toEqual(range(71, 120));
  });

  it("a failed request rejects, and the next call tries again", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    r.server.queue(`GET /rooms/${ROOM}/history`, failure(500, "internal_error"));
    await expect(r.timelines.loadOlder(ROOM)).rejects.toMatchObject({ status: 500 });
    expect(await localOf(r)).toMatchObject({ range_start: 71 });
    expect(await r.timelines.loadOlder(ROOM)).toEqual({ loaded: 50, hasOlder: true });
  });

  it("room_not_found treats the room as removed", async () => {
    const r = rig();
    await openRoom(r, { cursor: null, hw: 120, pages: history(1, 120) });
    r.server.queue(`GET /rooms/${ROOM}/history`, failure(404, "room_not_found"));
    await expect(r.timelines.loadOlder(ROOM)).rejects.toMatchObject({ code: "room_not_found" });
    expect(await rooms(r)).toEqual([]);
    expect(await cached(r)).toEqual([]);
  });
});
