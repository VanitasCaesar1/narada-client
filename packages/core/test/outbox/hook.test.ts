// The outbox against a real timeline: a send is completed, and a finished one deleted, in the
// transaction that moves the cursor.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Outbox } from "../../src/outbox/scheduler";
import { Uploads } from "../../src/outbox/uploads";
import type { OutboxEntry, Row } from "../../src/store/types";
import type { TimelineWrite } from "../../src/timeline/timeline";
import { hang, seed, USER_ID } from "../helpers";
import { useFakeClock } from "../connection-setup";
import { OTHER, ROOM, created, messageOf, rig, seedRoom, settle, snapshotOnDemand, startOnline } from "../timeline/rig";
import type { Rig } from "../timeline/rig";
import { fakeFiles } from "./files";
import { entryRow, SEND_PATH, sentReply } from "./rig";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

function withOutbox(): Rig {
  return rig({ extra: (timelines) => [new Outbox(timelines)] });
}

function withUploads(files: ReturnType<typeof fakeFiles>): Rig {
  return rig({
    adapter: { files },
    extra: (timelines) => {
      const uploads = new Uploads();
      return [uploads, new Outbox(timelines, uploads)];
    },
  });
}

async function table(r: Rig, name: string): Promise<Row[]> {
  const store = await r.openStore();
  const rows = await store.read([name], (tx) => tx.getAll(name, null));
  await store.close();
  return rows;
}

const outboxOf = async (r: Rig): Promise<OutboxEntry[]> => (await table(r, "outbox")) as unknown as OutboxEntry[];
const ownCreated = (sequence: number, id: string, clientId: string, over: Record<string, unknown> = {}): Row =>
  created(ROOM, sequence, id, { sender_id: USER_ID, client_message_id: clientId, ...over });

/** A room at `cursor` with messages 1..cursor cached, joined at `hw`, and the room mounted. */
async function open(r: Rig, cursor: number, hw: number, events: Row[] = []): Promise<void> {
  await seedRoom(r, ROOM, cursor, Array.from({ length: cursor }, (_, i) => i + 1));
  r.hw.set(ROOM, hw);
  r.ledger().highWater = hw;
  r.ledger().add(...events);
  await startOnline(r);
  r.timelines.mount(ROOM);
  await settle();
}

describe("a live message.created of the user's own send", () => {
  it("completes the send and, the cursor reaching it, deletes it in the same transaction", async () => {
    const r = withOutbox();
    r.server.on(`POST ${SEND_PATH}`, hang);
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 5, 5);
    expect((await outboxOf(r)).map((e) => e.status)).toEqual(["sending"]);
    r.push(ownCreated(6, "message6", "send1"));
    await settle();
    expect(await outboxOf(r)).toEqual([]);
    expect((await table(r, "messages")).filter((m) => m["id"] === "message6")).toHaveLength(1);
  });

  it("the HTTP reply that comes after it is a no-op", async () => {
    const r = withOutbox();
    let answer: (res: Response) => void = () => undefined;
    r.server.on(`POST ${SEND_PATH}`, () => new Promise<Response>((resolve) => void (answer = resolve)));
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 5, 5);
    r.push(ownCreated(6, "message6", "send1"));
    await settle();
    const before = await table(r, "messages");
    answer(sentReply(6, "message6", "send1"));
    await settle();
    expect(await outboxOf(r)).toEqual([]);
    expect(await table(r, "messages")).toEqual(before);
  });

  it("a send the HTTP reply completed first stays done until the cursor reaches its sequence", async () => {
    const r = withOutbox();
    r.server.on(`POST ${SEND_PATH}`, () => sentReply(8, "message8", "send1"));
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 5, 5);
    expect(await outboxOf(r)).toMatchObject([{ op_id: "send1", status: "done", result: { sequence: 8 } }]);
    r.push(created(ROOM, 6, "message6"));
    r.push(created(ROOM, 7, "message7"));
    await settle();
    expect(await outboxOf(r)).toMatchObject([{ op_id: "send1", status: "done" }]);
    r.push(ownCreated(8, "message8", "send1"));
    await settle();
    expect(await outboxOf(r)).toEqual([]);
    expect((await table(r, "messages")).filter((m) => m["id"] === "message8")).toHaveLength(1);
  });

  it("another sender's message is not the send, even with the same client_message_id", async () => {
    const r = withOutbox();
    r.server.on(`POST ${SEND_PATH}`, hang);
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 5, 5);
    r.push(created(ROOM, 6, "message6", { sender_id: OTHER, client_message_id: "send1" }));
    await settle();
    expect(await outboxOf(r)).toMatchObject([{ op_id: "send1", status: "sending" }]);
  });

  it("an own message with a client id no entry has changes nothing", async () => {
    const r = withOutbox();
    r.server.on(`POST ${SEND_PATH}`, hang);
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 5, 5);
    r.push(ownCreated(6, "message6", "send9"));
    await settle();
    expect(await outboxOf(r)).toMatchObject([{ op_id: "send1", status: "sending" }]);
  });
});

describe("replay and first open", () => {
  it("a replay page completes a send whose response was lost, and deletes it", async () => {
    const r = withOutbox();
    r.server.on(`POST ${SEND_PATH}`, hang);
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 5, 8, [created(ROOM, 6, "message6"), created(ROOM, 7, "message7"), ownCreated(8, "message8", "send1")]);
    expect(await outboxOf(r)).toEqual([]);
  });

  it("a replay page deletes a done send the cursor now reaches", async () => {
    const r = withOutbox();
    await seed(r, "outbox", [entryRow("send1", { status: "done", result: { message_id: "message8", revision: 1, sequence: 8 } })]);
    await open(r, 5, 8, [created(ROOM, 6, "message6"), created(ROOM, 7, "message7"), ownCreated(8, "message8", "send1")]);
    expect(await outboxOf(r)).toEqual([]);
  });

  it("the first-open page completes a send whose message it carries", async () => {
    const r = withOutbox();
    r.server.on(`POST ${SEND_PATH}`, hang);
    await seed(r, "outbox", [entryRow("send1")]);
    await seedRoom(r, ROOM, null);
    r.hw.set(ROOM, 5);
    r.ledger().messages = [1, 2, 3, 4].map((n) => messageOf(ROOM, n, `message${n}`)).concat(messageOf(ROOM, 5, "message5", { sender_id: USER_ID, client_message_id: "send1" }));
    await startOnline(r);
    r.timelines.mount(ROOM);
    await settle();
    expect(await outboxOf(r)).toEqual([]);
  });
});

describe("a full resync after the send completed", () => {
  it("the cursor does not stay behind the sent message: its page shows it once the outbox no longer does", async () => {
    // The scenario `forced-resync`: the room was joined at high water 2, the send completes (message 3, live), the
    // cursor reaches it and the entry is deleted; then the snapshot drops the room's messages and cursor.
    const r = rig({ withSync: true, extra: (timelines) => [new Outbox(timelines)] });
    const resync = await snapshotOnDemand(r);
    r.server.on(`POST ${SEND_PATH}`, () => sentReply(3, "message3", "send1"));
    await seed(r, "outbox", [entryRow("send1")]);
    await open(r, 2, 2);
    expect(await outboxOf(r)).toMatchObject([{ op_id: "send1", status: "done", result: { sequence: 3 } }]);
    r.ledger().add(ownCreated(3, "message3", "send1"));
    r.ledger().messages = [messageOf(ROOM, 1, "message1"), messageOf(ROOM, 2, "message2"), messageOf(ROOM, 3, "message3", { sender_id: USER_ID, client_message_id: "send1" })];
    r.push(ownCreated(3, "message3", "send1"));
    await settle();
    expect(await outboxOf(r)).toEqual([]);
    const open3 = r.ledger().hold("history");
    await resync();
    expect((await table(r, "messages")).map((m) => m["sequence"])).toEqual([]);
    open3();
    await settle();
    const room = (await table(r, "rooms")).find((x) => x["room_id"] === ROOM);
    expect((room?.["local"] as { cursor: number; range_end: number }).cursor).toBe(3);
    expect((room?.["local"] as { cursor: number; range_end: number }).range_end).toBe(3);
    expect((await table(r, "messages")).map((m) => m["sequence"])).toEqual([1, 2, 3]);
    expect(await outboxOf(r)).toEqual([]);
  });
});

describe("kept files", () => {
  it("the copies of a send the live message completed are removed once the timeline's transaction has committed", async () => {
    const files = fakeFiles();
    const r = withUploads(files);
    r.server.on(`POST ${SEND_PATH}`, hang);
    const kept = await files.keep({ name: "a.png", type: "image/png", size: 1 }, "send1");
    await seed(r, "outbox", [entryRow("send1", { payload: { text: "x", type: "text", custom: {}, reply_to_id: null, file_ids: ["file1"] } })]);
    await seed(r, "outbox_files", [{ file_id: "file1", op_id: "send1", name: "a.png", type: "image/png", size: 1, kept, sha256: "a", md5: "b", upload_id: "upload1" }]);
    await open(r, 5, 5);
    expect(files.stored.size).toBe(1);
    r.push(ownCreated(6, "message6", "send1"));
    await settle();
    expect(await outboxOf(r)).toEqual([]);
    expect(files.stored.size).toBe(0);
    expect(await table(r, "outbox_files")).toEqual([]);
  });
});

describe("Timelines.onWrite", () => {
  it("a hook sees each write's room, cursor and created messages, and can be removed", async () => {
    const r = withOutbox();
    const seen: TimelineWrite[] = [];
    const off = r.timelines.onWrite((_tx, write) => {
      seen.push(write);
      return Promise.resolve();
    });
    await open(r, 5, 5);
    r.push(created(ROOM, 6, "message6"));
    await settle();
    expect(seen.at(-1)).toMatchObject({ roomId: ROOM, cursor: 6 });
    expect(seen.at(-1)?.created.map((m) => m.id)).toEqual(["message6"]);
    off();
    const count = seen.length;
    r.push(created(ROOM, 7, "message7"));
    await settle();
    expect(seen).toHaveLength(count);
  });

  it("a hook that throws is logged and does not stop the write", async () => {
    const r = withOutbox();
    r.timelines.onWrite(() => Promise.reject(new Error("broken hook")));
    await open(r, 5, 5);
    r.push(created(ROOM, 6, "message6"));
    await settle();
    const room = (await table(r, "rooms")).find((x) => x["room_id"] === ROOM);
    expect((room?.["local"] as { cursor: number }).cursor).toBe(6);
    expect((await table(r, "messages")).some((m) => m["id"] === "message6")).toBe(true);
    expect(r.logs.some((l) => l.level === "error" && JSON.stringify(l.fields).includes("broken hook"))).toBe(true);
  });
});
