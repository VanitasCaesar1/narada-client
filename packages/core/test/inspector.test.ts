import { describe, expect, it } from "vitest";
import { openMemoryStore } from "../src/store/memory";
import { USER_ID, seed, settle, setup } from "./helpers";
import { ROOM, storedRoom } from "./timeline/rig";

const entry = (op: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  op_id: op,
  room_id: ROOM,
  kind: "send",
  status: "queued",
  depends_on: [],
  payload: {},
  attempts: 0,
  server_failures: 0,
  next_attempt_at: 0,
  created_at: 1,
  ...over,
});

describe("client.inspect()", () => {
  it("needs a started client", async () => {
    const s = setup();
    await expect(s.client.inspect()).rejects.toThrow("started client");
  });

  it("reports the connection, each room's cursor against its high water, and the outbox", async () => {
    const s = setup();
    await seed(s, "meta", [{ name: "user_id", value: USER_ID }]);
    await seed(s, "rooms", [
      storedRoom(ROOM, { cursor: 7, range_start: 3, range_end: 7 }, { high_water_sequence: 9 }),
      storedRoom("room2", {}, { high_water_sequence: 4 }),
    ]);
    await seed(s, "outbox", [
      entry("op1", { attempts: 2, status: "failed", error: { code: "forbidden", action: "give_up", details: {} } }),
      entry("op2", { kind: "room_mute", status: "sending", created_at: 2 }),
    ]);
    await s.client.start();
    await settle(8);
    const info = await s.client.inspect();
    expect(info.connection.state).toBe(s.client.connection.get().state);
    expect(info.rooms).toEqual([
      { roomId: ROOM, cursor: 7, highWater: 9, rangeStart: 3, rangeEnd: 7 },
      { roomId: "room2", cursor: null, highWater: 4, rangeStart: null, rangeEnd: null },
    ]);
    expect(info.outbox).toEqual([
      { opId: "op1", roomId: ROOM, kind: "send", status: "failed", attempts: 2, lastError: { code: "forbidden", action: "give_up" } },
      { opId: "op2", roomId: ROOM, kind: "room_mute", status: "sending", attempts: 0 },
    ]);
    expect(info.storage).toEqual({ persisted: undefined });
  });

  it("reports what the web store says about persistence", async () => {
    const s = setup({
      adapter: {
        openStore: async (name, schema) => Object.assign(await openMemoryStore(name, schema), { persisted: () => Promise.resolve(true) }),
      },
    });
    await s.client.start();
    await settle(8);
    expect((await s.client.inspect()).storage).toEqual({ persisted: true });
  });
});
