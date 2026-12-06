import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USER_ID } from "../helpers";
import { useFakeClock } from "../connection-setup";
import { ROOM, created, messageOf, rig, seedRoom, settle, startOnline } from "./rig";
import type { Rig } from "./rig";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A mounted, joined room at cursor 5 with five cached messages. */
async function open(r: Rig, room = ROOM): Promise<() => void> {
  await seedRoom(r, room, 5, range(1, 5));
  r.hw.set(room, 5);
  r.ledger(room).highWater = 5;
  await startOnline(r);
  const release = r.timelines.mount(room);
  await settle();
  return release;
}

describe("delivered receipts", () => {
  it("sends one for the first message another member sends, at once", async () => {
    const r = rig();
    await open(r);
    r.push(created(ROOM, 6, "message6"));
    await settle();
    expect(r.receipts()).toEqual(["message6"]);
    expect(r.rt.sent("receipt:delivered")[0]?.[2]).toBe(`room:${ROOM}`);
  });

  it("coalesces the messages that follow within a second into one receipt for the newest", async () => {
    const r = rig();
    await open(r);
    r.push(created(ROOM, 6, "message6"));
    await settle();
    r.push(created(ROOM, 7, "message7"));
    r.push(created(ROOM, 8, "message8"));
    r.push(created(ROOM, 9, "message9"));
    await settle();
    expect(r.receipts()).toEqual(["message6"]);
    // The timer waits for the rest of the second.
    expect(r.timers.delays).toContain(1000);
    r.timers.fire(1000);
    await settle();
    expect(r.receipts()).toEqual(["message6", "message9"]);
  });

  it("sends at most one per room per second, each room on its own", async () => {
    const r = rig();
    await seedRoom(r, "room2", 5, range(1, 5));
    r.hw.set("room2", 5);
    await open(r);
    r.timelines.mount("room2");
    await settle();
    r.push(created(ROOM, 6, "message6"));
    r.push(created("room2", 6, "other6"), "room2");
    await settle();
    expect(r.receipts().sort()).toEqual(["message6", "other6"]);
  });

  it("sends none for the user's own messages", async () => {
    const r = rig();
    await open(r);
    r.push(created(ROOM, 6, "message6", { sender_id: USER_ID }));
    await settle();
    expect(r.receipts()).toEqual([]);
    r.push(created(ROOM, 7, "message7"));
    await settle();
    expect(r.receipts()).toEqual(["message7"]);
  });

  it("sends none when the room is not open on a screen: a channel that only lingers gets no receipt", async () => {
    const r = rig();
    const release = await open(r);
    release();
    expect(r.channels.roomStatus(ROOM)).toBe("lingering");
    r.push(created(ROOM, 6, "message6"));
    await settle();
    expect(r.receipts()).toEqual([]);
  });

  it("a receipt that was due while the channel was not joined is dropped, not queued", async () => {
    const r = rig();
    const release = await open(r);
    r.push(created(ROOM, 6, "message6"));
    await settle();
    r.push(created(ROOM, 7, "message7"));
    await settle();
    // The second one waits for its timer; the view goes away before it fires.
    release();
    r.timers.fire(1000);
    await settle();
    expect(r.receipts()).toEqual(["message6"]);
    // Mounting again sends nothing for what was dropped.
    r.timelines.mount(ROOM);
    await settle();
    expect(r.receipts()).toEqual(["message6"]);
  });

  it("sends one for the newest message of a replay", async () => {
    const r = rig();
    await seedRoom(r, ROOM, 5, range(1, 5));
    r.hw.set(ROOM, 8);
    const ledger = r.ledger();
    ledger.add(created(ROOM, 6, "message6"), created(ROOM, 7, "message7"), created(ROOM, 8, "message8"));
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(r.receipts()).toEqual(["message8"]);
  });

  it("sends one for the newest message of the first page", async () => {
    const r = rig();
    await seedRoom(r, ROOM, null);
    r.hw.set(ROOM, 3);
    r.ledger().messages = range(1, 3).map((n) => messageOf(ROOM, n, `message${n}`));
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(r.receipts()).toEqual(["message3"]);
  });

  it("sends none for an event that changed nothing (a duplicate)", async () => {
    const r = rig();
    await open(r);
    r.push(created(ROOM, 5, "message5"));
    await settle();
    expect(r.receipts()).toEqual([]);
  });
});
