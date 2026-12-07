import { describe, expect, it } from "vitest";
import { OUTBOX_TABLES } from "../../src/outbox/entries";
import { CALL_TIMEOUT_MS, commit } from "../../src/outbox/run";
import { MAX_IN_FLIGHT, pickNext } from "../../src/outbox/scheduler";
import type { OutboxEntry } from "../../src/store/types";
import { failure, hang, ok, reply, seed, settle } from "../helpers";
import type { Call } from "../helpers";
import type { Row } from "../../src/store/types";
import { ROOM, SEND_PATH, entries, entryOf, entryRow, outboxRig, ownMessage, roomWithCursor, rows, sentReply, startAsUser } from "./rig";
import type { OutboxRig } from "./rig";

const MESSAGE_PATH = (id: string): string => `/rooms/${ROOM}/messages/${id}`;
const asEntry = (row: unknown): OutboxEntry => row as OutboxEntry;

/** Answers every send with the next message of the room. */
function answerSends(r: OutboxRig, first = 1): void {
  let sequence = first;
  r.server.on(`POST ${SEND_PATH}`, (call: Call) => {
    const n = sequence++;
    return sentReply(n, `message${n}`, (call.body as { client_message_id: string }).client_message_id);
  });
}

const callsTo = (r: OutboxRig, route: string): Call[] => r.server.calls.filter((c) => `${c.method} ${c.path}` === route);

/** Moves the clock by `ms` and fires the scheduler's timer. */
async function wake(r: OutboxRig, ms: number): Promise<void> {
  r.adapter.clock.now += ms;
  r.timers.fire(ms);
  await settle(8);
}

/** A handler that holds each call until the test releases it. */
function gate(r: OutboxRig, route: string): { open: () => number; release: (n: number, response?: () => Response) => void } {
  const waiting: ((res: Response) => void)[] = [];
  r.server.on(route, () => new Promise<Response>((resolve) => void waiting.push(resolve)));
  return {
    open: () => waiting.length,
    release: (n, response) => waiting[n]?.(response?.() ?? ok({})),
  };
}

// ── start ─────────────────────────────────────────────────────────────────────────────────────

describe("start", () => {
  it("sends nothing before the ticket call, and runs what is queued after it", async () => {
    const r = outboxRig();
    answerSends(r);
    await seed(r, "outbox", [entryRow("send1")]);
    expect(r.server.calls).toHaveLength(0);
    await startAsUser(r);
    expect(callsTo(r, `POST ${SEND_PATH}`)).toHaveLength(1);
  });

  it("puts what a crash left in sending back in the queue and sends it again with the same op id, counting the attempt", async () => {
    const r = outboxRig();
    answerSends(r);
    await seed(r, "outbox", [entryRow("send1", { status: "sending", attempts: 1, phase: "uploading" })]);
    await startAsUser(r);
    const [call] = callsTo(r, `POST ${SEND_PATH}`);
    expect(call?.body).toMatchObject({ client_message_id: "send1" });
    expect(await entryOf(r, "send1")).toMatchObject({ status: "done", attempts: 2 });
    expect((await entryOf(r, "send1"))?.phase).toBeUndefined();
  });

  it("deletes the done sends the cursor has reached, and keeps the others", async () => {
    const r = outboxRig();
    await seed(r, "rooms", [roomWithCursor(5)]);
    await seed(r, "outbox", [
      entryRow("send1", { status: "done", result: { message_id: "message3", revision: 1, sequence: 3 } }),
      entryRow("send2", { status: "done", result: { message_id: "message8", revision: 1, sequence: 8 } }),
    ]);
    await startAsUser(r);
    expect((await entries(r)).map((e) => e.op_id)).toEqual(["send2"]);
  });

  it("an outbox row that is not a send is not touched by the sweep while something waits for it", async () => {
    const r = outboxRig();
    await seed(r, "outbox", [
      entryRow("edit1", { kind: "edit", status: "done", target: { message_id: "message5" }, result: { message_id: "message5", revision: 2 } }),
      entryRow("edit2", { kind: "edit", status: "failed", target: { message_id: "message5" }, depends_on: ["edit1"] }),
    ]);
    await startAsUser(r);
    expect((await entries(r)).map((e) => e.op_id)).toEqual(["edit1", "edit2"]);
  });

  it("stop() ends the calls and leaves their entries as they were", async () => {
    const r = outboxRig();
    const g = gate(r, `POST ${SEND_PATH}`);
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    expect(g.open()).toBe(1);
    await r.client.stop();
    expect(await entryOf(r, "send1")).toMatchObject({ status: "sending", attempts: 1 });
    expect((await entryOf(r, "send1"))?.error).toBeUndefined();
  });
});

// ── requests ──────────────────────────────────────────────────────────────────────────────────

describe("requests", () => {
  it("a send: client_message_id, body, type; custom, reply_to_id and attachments only when set", async () => {
    const r = outboxRig();
    answerSends(r);
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("send2", { payload: { text: null, type: "image", custom: { a: 1 }, reply_to_id: "message9", file_ids: [] } }),
    ]);
    await startAsUser(r);
    const [one, two] = callsTo(r, `POST ${SEND_PATH}`);
    expect(one?.body).toEqual({ client_message_id: "send1", body: "text of send1", type: "text" });
    expect(two?.body).toEqual({ client_message_id: "send2", type: "image", custom: { a: 1 }, reply_to_id: "message9" });
  });

  it("an edit: operation_id, expected_revision (the cached revision) and body", async () => {
    const r = outboxRig();
    r.server.on(`PATCH ${MESSAGE_PATH("message5")}`, () => reply(200, { data: ownMessage(5, "message5", { revision: 4, body: "new" }) }));
    await seed(r, "messages", [ownMessage(5, "message5", { revision: 3 })]);
    await seed(r, "outbox", [entryRow("edit1", { kind: "edit", target: { message_id: "message5" }, payload: { text: "new" } })]);
    await startAsUser(r);
    expect(callsTo(r, `PATCH ${MESSAGE_PATH("message5")}`)[0]?.body).toEqual({ operation_id: "edit1", expected_revision: 3, body: "new" });
    expect((await rows(r, "messages")).find((m) => m["id"] === "message5")).toMatchObject({ revision: 4 });
    expect(await entries(r)).toEqual([]);
  });

  it("a delete, a reaction, a read, a hide, mute, archive and hide room", async () => {
    const r = outboxRig();
    r.server.on(`DELETE ${MESSAGE_PATH("message5")}`, () => reply(200, { data: ownMessage(5, "message5", { revision: 2, deleted_at: "2030-01-01T00:00:00Z", body: null }) }));
    r.server.on(`PUT ${MESSAGE_PATH("message6")}/reaction`, () => ok({}));
    r.server.on(`POST /rooms/${ROOM}/read`, () => ok({}));
    r.server.on(`POST ${MESSAGE_PATH("message7")}/hide`, () => ok({}));
    r.server.on(`PATCH /rooms/${ROOM}/me`, () => ok({}));
    r.server.on(`POST /rooms/${ROOM}/hide`, () => ok({}));
    await seed(r, "messages", [ownMessage(5, "message5", { revision: 1 })]);
    await seed(r, "outbox", [
      entryRow("delete1", { kind: "delete", target: { message_id: "message5" }, payload: null }),
      entryRow("react1", { kind: "reaction", target: { message_id: "message6" }, payload: { emoji: "👍", present: true } }),
      entryRow("read1", { kind: "read", payload: { message_id: "message8", sequence: 8 } }),
      entryRow("hide1", { kind: "hide_message", target: { message_id: "message7" }, payload: null }),
      entryRow("mute1", { kind: "room_mute", payload: true }),
      entryRow("archive1", { kind: "room_archive", payload: false }),
      entryRow("roomhide1", { kind: "room_hide", payload: null }),
    ]);
    await startAsUser(r);
    const sent = r.server.calls.filter((c) => !["GET", "PUT"].includes(c.method) || c.path.includes("/rooms/")).map((c) => [c.method, c.path, c.body]);
    expect(sent).toEqual(
      expect.arrayContaining([
        ["DELETE", MESSAGE_PATH("message5"), { operation_id: "delete1", expected_revision: 1 }],
        ["PUT", `${MESSAGE_PATH("message6")}/reaction`, { operation_id: "react1", emoji: "👍", present: true }],
        ["POST", `/rooms/${ROOM}/read`, { message_id: "message8" }],
        ["POST", `${MESSAGE_PATH("message7")}/hide`, undefined],
        ["PATCH", `/rooms/${ROOM}/me`, { notifications_muted: true }],
        ["PATCH", `/rooms/${ROOM}/me`, { archived: false }],
        ["POST", `/rooms/${ROOM}/hide`, undefined],
      ]),
    );
    expect(await entries(r)).toEqual([]);
  });

  it("the room id and message id are path-encoded", async () => {
    const r = outboxRig();
    r.server.on("POST /rooms/room%2F1/read", () => ok({}));
    await seed(r, "outbox", [entryRow("read1", { room_id: "room/1", kind: "read", payload: { message_id: "m", sequence: 1 } })]);
    await startAsUser(r);
    expect(callsTo(r, "POST /rooms/room%2F1/read")).toHaveLength(1);
  });
});

// ── completion ────────────────────────────────────────────────────────────────────────────────

describe("completion", () => {
  it("a send is done with the message's id, revision and sequence, and the message is stored", async () => {
    const r = outboxRig();
    answerSends(r, 5);
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "done", result: { message_id: "message5", revision: 1, sequence: 5 } });
    expect((await rows(r, "messages")).map((m) => [m["id"], m["client_message_id"]])).toEqual([["message5", "send1"]]);
  });

  it("a send whose sequence the cursor already passed is deleted at once", async () => {
    const r = outboxRig();
    answerSends(r, 5);
    await seed(r, "rooms", [roomWithCursor(9)]);
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    expect(await entries(r)).toEqual([]);
    expect(await rows(r, "messages")).toHaveLength(1);
  });

  it("a message of the reply that is not a message is invalid_response, a retry", async () => {
    const r = outboxRig();
    r.server.on(`POST ${SEND_PATH}`, () => ok({ nothing: true }));
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "queued", server_failures: 1, error: { code: "invalid_response" } });
  });
});

describe("a read's reply", () => {
  const state = (over: Record<string, unknown> = {}) => ({
    room_id: ROOM,
    message_id: "message3",
    read: true,
    read_at: null,
    unread_count: 0,
    last_read_sequence: 3,
    high_water_sequence: 3,
    ...over,
  });
  const readEntry = (): Row => entryRow("read1", { kind: "read", payload: { message_id: "message3", sequence: 3 } });
  const unreadOf = async (r: OutboxRig): Promise<unknown> => (await rows(r, "rooms")).find((x) => x["room_id"] === ROOM)?.["server"] as { unread_count: number } | undefined;

  it("stores its unread count on the room row, which keeps the count after the entry is gone", async () => {
    const r = outboxRig();
    r.server.on(`POST /rooms/${ROOM}/read`, () => ok(state()));
    await seed(r, "rooms", [roomWithCursor(null, { unread_count: 1, last_message_sequence: 3 })]);
    await seed(r, "outbox", [readEntry()]);
    await startAsUser(r);
    expect(await entries(r)).toEqual([]);
    expect(await unreadOf(r)).toMatchObject({ unread_count: 0, last_message_sequence: 3 });
  });

  it("does not lower a count a newer message raised: the reply was counted before it", async () => {
    const r = outboxRig();
    r.server.on(`POST /rooms/${ROOM}/read`, () => ok(state({ high_water_sequence: 3 })));
    await seed(r, "rooms", [roomWithCursor(null, { unread_count: 1, last_message_sequence: 4, last_message_sender_id: "user2" })]);
    await seed(r, "outbox", [readEntry()]);
    await startAsUser(r);
    expect(await entries(r)).toEqual([]);
    expect(await unreadOf(r)).toMatchObject({ unread_count: 1, last_message_sequence: 4 });
  });

  it.each([
    ["a higher count", state({ unread_count: 5 })],
    ["a reply that is not a read state", {}],
  ])("leaves the row alone for %s", async (_name, body) => {
    const r = outboxRig();
    r.server.on(`POST /rooms/${ROOM}/read`, () => ok(body));
    await seed(r, "rooms", [roomWithCursor(null, { unread_count: 2, last_message_sequence: 3 })]);
    await seed(r, "outbox", [readEntry()]);
    await startAsUser(r);
    expect(await entries(r)).toEqual([]);
    expect(await unreadOf(r)).toMatchObject({ unread_count: 2 });
  });
});

// ── order ─────────────────────────────────────────────────────────────────────────────────────

describe("order", () => {
  it("one send per room is in flight, oldest first", async () => {
    const r = outboxRig();
    const g = gate(r, `POST ${SEND_PATH}`);
    await seed(r, "outbox", [entryRow("send1"), entryRow("send2"), entryRow("send3")]);
    await startAsUser(r);
    expect(g.open()).toBe(1);
    expect(callsTo(r, `POST ${SEND_PATH}`)[0]?.body).toMatchObject({ client_message_id: "send1" });
    g.release(0, () => sentReply(1, "message1", "send1"));
    await settle(8);
    expect(g.open()).toBe(2);
    expect(callsTo(r, `POST ${SEND_PATH}`)[1]?.body).toMatchObject({ client_message_id: "send2" });
  });

  it("sends of two rooms run side by side", async () => {
    const r = outboxRig();
    const a = gate(r, `POST ${SEND_PATH}`);
    const b = gate(r, "POST /rooms/room2/messages");
    await seed(r, "outbox", [entryRow("send1"), entryRow("send2", { room_id: "room2" })]);
    await startAsUser(r);
    expect([a.open(), b.open()]).toEqual([1, 1]);
  });

  it("at most four entries run at once; a finished one makes room for the next", async () => {
    expect(MAX_IN_FLIGHT).toBe(4);
    const r = outboxRig();
    const reads = ["a", "b", "c", "d", "e", "f"].map((n) => entryRow(`read${n}`, { kind: "read", room_id: `room${n}`, payload: { message_id: "message1", sequence: 1 } }));
    const waiting: ((res: Response) => void)[] = [];
    for (const n of ["a", "b", "c", "d", "e", "f"]) {
      r.server.on(`POST /rooms/room${n}/read`, () => new Promise<Response>((resolve) => void waiting.push(resolve)));
    }
    await seed(r, "outbox", reads);
    await startAsUser(r);
    expect(waiting).toHaveLength(4);
    waiting[0]?.(ok({}));
    await settle(8);
    expect(waiting).toHaveLength(5);
  });

  it("an edit of a pending send waits for it, then uses its message id and revision", async () => {
    const r = outboxRig();
    answerSends(r, 5);
    r.server.on(`PATCH ${MESSAGE_PATH("message5")}`, (call) => reply(200, { data: ownMessage(5, "message5", { revision: 2, body: (call.body as { body: string }).body }) }));
    r.server.on(`DELETE ${MESSAGE_PATH("message5")}`, () => reply(200, { data: ownMessage(5, "message5", { revision: 3, body: null }) }));
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { text: "new" } }),
      entryRow("delete1", { kind: "delete", target: { send_op_id: "send1" }, depends_on: ["send1", "edit1"], payload: null }),
    ]);
    await startAsUser(r);
    expect(r.server.calls.filter((c) => c.method !== "GET" && c.path.startsWith("/rooms")).map((c) => [c.method, c.body])).toEqual([
      ["POST", { client_message_id: "send1", body: "text of send1", type: "text" }],
      ["PATCH", { operation_id: "edit1", expected_revision: 1, body: "new" }],
      ["DELETE", { operation_id: "delete1", expected_revision: 2 }],
    ]);
  });

  it("an edit whose send is gone and whose message is not cached fails with dependency_failed, with no call", async () => {
    const r = outboxRig();
    await seed(r, "outbox", [entryRow("edit1", { kind: "edit", target: { send_op_id: "send9" }, payload: { text: "x" } })]);
    await startAsUser(r);
    expect(await entryOf(r, "edit1")).toMatchObject({ status: "failed", error: { code: "dependency_failed", action: "give_up" } });
    expect(r.server.calls.filter((c) => c.path.startsWith("/rooms"))).toEqual([]);
  });

  it("a reply to a pending send carries the message id once the send is done", async () => {
    const r = outboxRig();
    answerSends(r, 5);
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("send2", { depends_on: ["send1"], payload: { text: "reply", type: "text", custom: {}, reply_to_id: null, reply_to_op: "send1", file_ids: [] } }),
    ]);
    await startAsUser(r);
    expect(callsTo(r, `POST ${SEND_PATH}`)[1]?.body).toMatchObject({ client_message_id: "send2", reply_to_id: "message5" });
  });
});

describe("a send that finishes", () => {
  it("renames what waited for it: a reaction on the pending send now names the message", async () => {
    const r = outboxRig();
    answerSends(r, 5);
    const waiting: ((res: Response) => void)[] = [];
    r.server.on(`PUT ${MESSAGE_PATH("message5")}/reaction`, () => new Promise<Response>((resolve) => void waiting.push(resolve)));
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("react1", { kind: "reaction", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { emoji: "👍", present: true } }),
    ]);
    await startAsUser(r);
    expect(waiting).toHaveLength(1);
    expect(await entryOf(r, "react1")).toMatchObject({ status: "sending", target: { message_id: "message5" }, target_key: "message5" });
  });

  it("an edit uses the revision an earlier done edit returned when the cache does not have the message", async () => {
    const r = outboxRig();
    r.server.on(`PATCH ${MESSAGE_PATH("message5")}`, () => reply(200, { data: ownMessage(5, "message5", { revision: 7 }) }));
    await seed(r, "outbox", [
      entryRow("edit1", { kind: "edit", status: "done", target: { message_id: "message5" }, result: { message_id: "message5", revision: 6 } }),
      entryRow("edit2", { kind: "edit", target: { message_id: "message5" }, depends_on: ["edit1"], payload: { text: "b" } }),
    ]);
    await startAsUser(r);
    expect(callsTo(r, `PATCH ${MESSAGE_PATH("message5")}`)[0]?.body).toMatchObject({ operation_id: "edit2", expected_revision: 6 });
  });
});

describe("pickNext: the line of a room's sends", () => {
  const e = (op: string, over: Partial<OutboxEntry> = {}): OutboxEntry => asEntry(entryRow(op, over));

  it("the oldest unfinished send is the only send of its room that can run", () => {
    const list = [e("send2"), e("send1"), e("send3", { room_id: "room2" })];
    expect(pickNext(list.filter((x) => x.op_id !== "send1"), 0)?.op_id).toBe("send2");
    expect(pickNext(list, 0)?.op_id).toBe("send2");
  });

  it("a send that waits for its time holds the line; the room's later sends wait", () => {
    const list = [e("send1", { next_attempt_at: 500 }), e("send2"), e("send3", { room_id: "room2" })];
    expect(pickNext(list, 0)?.op_id).toBe("send3");
    expect(pickNext([list[0] as OutboxEntry, list[1] as OutboxEntry], 0)).toBeUndefined();
    expect(pickNext([list[0] as OutboxEntry, list[1] as OutboxEntry], 500)?.op_id).toBe("send1");
  });

  it("a failed send is not in the line", () => {
    expect(pickNext([e("send1", { status: "failed" }), e("send2")], 0)?.op_id).toBe("send2");
  });

  it("a send that is sending holds the line, unless it is uploading", () => {
    expect(pickNext([e("send1", { status: "sending" }), e("send2")], 0)).toBeUndefined();
    expect(pickNext([e("send1", { status: "sending", phase: "uploading" }), e("send2")], 0)?.op_id).toBe("send2");
  });

  it("other kinds are not held by the line, and wait for what they depend on", () => {
    const list = [e("send1", { next_attempt_at: 500 }), e("react1", { kind: "reaction", depends_on: ["send1"] }), e("read1", { kind: "read" })];
    expect(pickNext(list, 0)?.op_id).toBe("read1");
    expect(pickNext([list[0] as OutboxEntry, list[1] as OutboxEntry], 500)?.op_id).toBe("send1");
  });

  it("a dependency that no longer exists counts as done", () => {
    expect(pickNext([e("react1", { kind: "reaction", depends_on: ["gone"] })], 0)?.op_id).toBe("react1");
  });
});

// ── errors ────────────────────────────────────────────────────────────────────────────────────

describe("errors", () => {
  it("a server failure waits a jittered backoff, holds the room's line, and resends with the same op id", async () => {
    const r = outboxRig();
    r.server.queue(`POST ${SEND_PATH}`, failure(500, "internal"));
    answerSends(r);
    await seed(r, "outbox", [entryRow("send1"), entryRow("send2")]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "queued", attempts: 1, server_failures: 1, next_attempt_at: r.adapter.clock.now + 500, error: { code: "internal", action: "retry_backoff" } });
    expect(callsTo(r, `POST ${SEND_PATH}`)).toHaveLength(1);
    expect(r.timers.delays).toEqual([500]);
    await wake(r, 500);
    const posts = callsTo(r, `POST ${SEND_PATH}`).map((c) => (c.body as { client_message_id: string }).client_message_id);
    expect(posts).toEqual(["send1", "send1", "send2"]);
    expect((await entries(r)).map((x) => x.status)).toEqual(["done", "done"]);
    expect((await entryOf(r, "send1"))?.error).toBeUndefined();
  });

  it("the backoff doubles with every attempt: 0.5 s, 1 s, 2 s, 4 s with a jitter of one half", async () => {
    const r = outboxRig();
    r.server.on(`POST ${SEND_PATH}`, () => failure(500, "internal"));
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      waits.push(...r.timers.delays);
      await wake(r, r.timers.delays[0] ?? 0);
    }
    expect(waits).toEqual([500, 1000, 2000, 4000]);
  });

  it("a failed send leaves the line: the room's next send goes on, and what depended on it fails", async () => {
    const r = outboxRig();
    r.server.queue(`POST ${SEND_PATH}`, failure(422, "validation_failed", { field: "body" }));
    answerSends(r);
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("send2"),
      entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { text: "x" } }),
    ]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "failed", error: { code: "validation_failed", action: "fix_request", details: { field: "body" } } });
    expect(await entryOf(r, "edit1")).toMatchObject({ status: "failed", error: { code: "dependency_failed" } });
    expect(await entryOf(r, "send2")).toMatchObject({ status: "done" });
  });

  it("rate_limited waits what the server says, and never counts toward the limit", async () => {
    const r = outboxRig();
    r.server.queue(`POST ${SEND_PATH}`, failure(429, "rate_limited", { retry_after: 7 }));
    answerSends(r);
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "queued", server_failures: 0, next_attempt_at: r.adapter.clock.now + 7000 });
    expect(r.timers.delays).toEqual([7000]);
    await wake(r, 7000);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "done" });
  });

  it("a lost call is retried and never counts: twelve in a row leave the send queued", async () => {
    const r = outboxRig();
    r.server.on(`POST ${SEND_PATH}`, () => {
      throw new TypeError("offline");
    });
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    for (let i = 0; i < 12; i++) await wake(r, r.timers.delays[0] ?? 0);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "queued", server_failures: 0, attempts: 13, error: { code: "network_error" } });
  });

  it("a call nobody answers is a lost call after 30 s: the send is tried again with its op id, and the line moves on", async () => {
    const r = outboxRig();
    r.server.queue(`POST ${SEND_PATH}`, hang);
    answerSends(r);
    await seed(r, "outbox", [entryRow("send1"), entryRow("send2")]);
    await startAsUser(r);
    // In flight, and holding the room's line.
    expect(await entryOf(r, "send1")).toMatchObject({ status: "sending", attempts: 1 });
    expect(callsTo(r, `POST ${SEND_PATH}`)).toHaveLength(1);
    expect(r.timers.delays).toEqual([CALL_TIMEOUT_MS]);
    r.adapter.clock.now += CALL_TIMEOUT_MS;
    r.timers.fire(CALL_TIMEOUT_MS);
    await settle(8);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "queued", server_failures: 0, error: { code: "network_error", details: { timeout: true } } });
    await wake(r, r.timers.delays[0] ?? 0);
    const posts = callsTo(r, `POST ${SEND_PATH}`).map((c) => (c.body as { client_message_id: string }).client_message_id);
    expect(posts).toEqual(["send1", "send1", "send2"]);
    expect((await entries(r)).map((x) => x.status)).toEqual(["done", "done"]);
  });

  it("ten consecutive server failures fail the entry", async () => {
    const r = outboxRig();
    r.server.on(`POST ${SEND_PATH}`, () => failure(503, "internal"));
    await seed(r, "outbox", [entryRow("send1"), entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { text: "x" } })]);
    await startAsUser(r);
    for (let i = 0; i < 9; i++) {
      expect((await entryOf(r, "send1"))?.status).toBe("queued");
      await wake(r, r.timers.delays[0] ?? 0);
    }
    expect(callsTo(r, `POST ${SEND_PATH}`)).toHaveLength(10);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "failed", error: { code: "internal" } });
    expect(await entryOf(r, "edit1")).toMatchObject({ status: "failed", error: { code: "dependency_failed" } });
  });

  it("stale_revision retries once with the revision the server named; a second one fails", async () => {
    const r = outboxRig();
    const route = `PATCH ${MESSAGE_PATH("message5")}`;
    r.server.queue(route, failure(409, "stale_revision", { current_revision: 4 }));
    r.server.queue(route, reply(200, { data: ownMessage(5, "message5", { revision: 5 }) }));
    r.server.queue(route, failure(409, "stale_revision", { current_revision: 7 }));
    r.server.queue(route, failure(409, "stale_revision", { current_revision: 8 }));
    await seed(r, "messages", [ownMessage(5, "message5", { revision: 3 })]);
    await seed(r, "outbox", [
      entryRow("edit1", { kind: "edit", target: { message_id: "message5" }, payload: { text: "a" } }),
      entryRow("edit2", { kind: "edit", target: { message_id: "message5" }, payload: { text: "b" }, depends_on: ["edit1"] }),
    ]);
    await startAsUser(r);
    expect(callsTo(r, route).map((c) => (c.body as { expected_revision: number }).expected_revision)).toEqual([3, 4, 5, 7]);
    // edit1 is done and stays: the failed edit2 still depends on it (a retry needs its revision).
    expect(await entryOf(r, "edit1")).toMatchObject({ status: "done", payload: { expected_revision: 4 } });
    expect(await entryOf(r, "edit2")).toMatchObject({ status: "failed", error: { code: "stale_revision" } });
  });

  it("message_deleted finishes an edit with nothing applied, and logs the dropped write", async () => {
    const r = outboxRig();
    r.server.on(`PATCH ${MESSAGE_PATH("message5")}`, () => failure(422, "message_deleted"));
    await seed(r, "outbox", [entryRow("edit1", { kind: "edit", target: { message_id: "message5" }, payload: { text: "a" } })]);
    await startAsUser(r);
    expect(await entries(r)).toEqual([]);
    expect(r.logs.some((l) => l.level === "warn" && l.message.includes("dropped"))).toBe(true);
  });

  it("message_deleted on a send fails it", async () => {
    const r = outboxRig();
    r.server.on(`POST ${SEND_PATH}`, () => failure(422, "message_deleted"));
    await seed(r, "outbox", [entryRow("send1")]);
    await startAsUser(r);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "failed", error: { code: "message_deleted" } });
  });

  it("a forbidden write fails and keeps its error for the app", async () => {
    const r = outboxRig();
    r.server.on(`POST /rooms/${ROOM}/read`, () => failure(403, "forbidden"));
    await seed(r, "outbox", [entryRow("read1", { kind: "read", payload: { message_id: "message1", sequence: 1 } })]);
    await startAsUser(r);
    expect(await entryOf(r, "read1")).toMatchObject({ status: "failed", error: { code: "forbidden", action: "give_up" } });
  });

  it("device_revoked leaves the entry waiting and checks the device through the ticket call", async () => {
    const r = outboxRig();
    r.server.queue(`POST /rooms/${ROOM}/read`, failure(403, "device_revoked"));
    r.server.on(`POST /rooms/${ROOM}/read`, () => ok({}));
    await seed(r, "outbox", [entryRow("read1", { kind: "read", payload: { message_id: "message1", sequence: 1 } })]);
    await startAsUser(r);
    expect(r.server.count("POST /socket-ticket")).toBe(2);
    expect(await entryOf(r, "read1")).toMatchObject({ status: "queued", error: { code: "device_revoked" }, next_attempt_at: r.adapter.clock.now + 1000 });
  });

  it("an entry that was removed while its call ran is left alone by the outcome", async () => {
    const r = outboxRig();
    const g = gate(r, `POST /rooms/${ROOM}/read`);
    await seed(r, "outbox", [entryRow("read1", { kind: "read", payload: { message_id: "message1", sequence: 1 } })]);
    await startAsUser(r);
    const store = await r.openStore();
    await store.write(["outbox"], async (tx) => {
      await tx.delete("outbox", "read1");
    });
    await store.close();
    g.release(0);
    await settle(8);
    expect(await entries(r)).toEqual([]);
  });
});

// ── removing a running entry ──────────────────────────────────────────────────────────────────

describe("cancel", () => {
  it("cancel() ends the call of a running entry and frees its place; the row is left to the caller", async () => {
    const r = outboxRig();
    const waiting: ((res: Response) => void)[] = [];
    for (const n of ["a", "b", "c", "d", "e"]) {
      r.server.on(`POST /rooms/room${n}/read`, () => new Promise<Response>((resolve) => void waiting.push(resolve)));
    }
    await seed(r, "outbox", ["a", "b", "c", "d", "e"].map((n) => entryRow(`read${n}`, { kind: "read", room_id: `room${n}`, payload: { message_id: "message1", sequence: 1 } })));
    await startAsUser(r);
    expect(waiting).toHaveLength(4);
    r.outbox.cancel("reada");
    await settle(8);
    expect(waiting).toHaveLength(5);
    expect(await entryOf(r, "reada")).toMatchObject({ status: "sending" });
    expect((await entryOf(r, "reada"))?.error).toBeUndefined();
  });
});

// ── commit ────────────────────────────────────────────────────────────────────────────────────

describe("commit", () => {
  it("applies nothing for an entry that is no longer sending (the other completion of a send got there first)", async () => {
    const r = outboxRig();
    await seed(r, "outbox", [entryRow("send1", { status: "done", result: { message_id: "message5", revision: 1, sequence: 5 } })]);
    let applied = 0;
    const store = await r.openStore();
    await store.write(OUTBOX_TABLES, (tx) =>
      commit(tx, "send1", {
        result: { message_id: "other", revision: 9, sequence: 9 },
        apply: () => {
          applied += 1;
          return Promise.resolve();
        },
      }),
    );
    await store.close();
    expect(applied).toBe(0);
    expect(await entryOf(r, "send1")).toMatchObject({ result: { message_id: "message5" } });
  });
});
