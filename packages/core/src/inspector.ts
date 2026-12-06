// `client.inspect()` (see the design, "Live queries and the inspector"): a plain object for
// debugging. It is exempt from Goal 3, so it shows sequence numbers; its shape is not a stable API,
// and the demo apps' inspector panel is its only user.

import type { ConnectionStatus } from "./client";
import type { OutboxEntry, Store } from "./store/types";
import type { RoomRow } from "./sync";

export interface Inspection {
  connection: ConnectionStatus;
  /** Each cached room: how far its timeline got against the room's high-water sequence number. */
  rooms: { roomId: string; cursor: number | null; highWater: number; rangeStart: number | null; rangeEnd: number | null }[];
  /** Every outbox entry, with how often it was tried and why it failed last. */
  outbox: { opId: string; roomId: string; kind: string; status: string; attempts: number; lastError?: { code: string; action: string } }[];
  /** `navigator.storage.persist()`: true or false as the browser answered, null when it is not available, undefined when it has not answered yet (Firefox asks the user) or on a platform without it. */
  storage: { persisted: boolean | null | undefined };
}

export async function inspect(store: Store & { persisted?: () => Promise<boolean | null | undefined> }, connection: ConnectionStatus): Promise<Inspection> {
  const { rooms, outbox } = await store.read(["rooms", "outbox"], async (tx) => ({
    rooms: (await tx.getAll("rooms", null)) as unknown as RoomRow[],
    outbox: (await tx.getAll("outbox", "by_room")) as unknown as OutboxEntry[],
  }));
  return {
    connection,
    rooms: rooms.map((r) => ({
      roomId: r.room_id,
      cursor: r.local.cursor,
      highWater: r.server.high_water_sequence,
      rangeStart: r.local.range_start,
      rangeEnd: r.local.range_end,
    })),
    outbox: outbox.map((e) => ({
      opId: e.op_id,
      roomId: e.room_id,
      kind: e.kind,
      status: e.status,
      attempts: e.attempts,
      ...(e.error === undefined ? {} : { lastError: { code: e.error.code, action: e.error.action } }),
    })),
    storage: { persisted: await store.persisted?.() },
  };
}
