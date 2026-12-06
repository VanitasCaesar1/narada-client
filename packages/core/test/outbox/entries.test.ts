import { describe, expect, it } from "vitest";
import type { Codec, CodecContext } from "../../src/codec";
import type { OutboxEntry, Row } from "../../src/store/types";
import { ok, seed, serverInfo } from "../helpers";
import { ROOM, USER_ID, entries, entryOf, entryRow, ofKind, ownMessage, roomWithCursor, rows, rulesRig, startAsUser } from "./rig";
import type { OutboxRig } from "./rig";

/** A rules rig that is started, with the user known. */
async function started(opts: { codec?: Codec } = {}): Promise<OutboxRig> {
  const r = rulesRig(opts);
  await startAsUser(r);
  return r;
}

const payloadOf = (e: OutboxEntry | undefined): Record<string, unknown> => (e?.payload ?? {}) as Record<string, unknown>;

// ── send ──────────────────────────────────────────────────────────────────────────────────────

describe("send", () => {
  it("writes a queued send with its text, type and custom data, and no dependency edge", async () => {
    const r = await started();
    await r.actions.send(ROOM, "hello", { custom: { a: 1 } });
    const [e] = await entries(r);
    expect(e).toMatchObject({
      kind: "send",
      room_id: ROOM,
      status: "queued",
      attempts: 0,
      server_failures: 0,
      next_attempt_at: 0,
      depends_on: [],
      payload: { text: "hello", type: "text", custom: { a: 1 }, reply_to_id: null, file_ids: [] },
    });
    expect(e?.op_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("keeps a room's sends in order even when the clock does not move", async () => {
    const r = await started();
    for (const text of ["one", "two", "three"]) await r.actions.send(ROOM, text);
    const all = await entries(r);
    expect(all.map((e) => payloadOf(e)["text"])).toEqual(["one", "two", "three"]);
    expect(new Set(all.map((e) => e.created_at)).size).toBe(3);
  });

  it("stores the text as the codec encoded it, with the room and the sender in its context", async () => {
    const seen: CodecContext[] = [];
    const codec: Codec = {
      encode: (text, ctx) => {
        seen.push(ctx);
        return Promise.resolve(`enc(${text})`);
      },
      decode: (body) => Promise.resolve(body),
    };
    const r = await started({ codec });
    await r.actions.send(ROOM, "hello");
    expect(payloadOf((await entries(r))[0])["text"]).toBe("enc(hello)");
    expect(seen).toEqual([{ roomId: ROOM, senderId: USER_ID }]);
  });

  it("a reply to a sent message carries its id; a reply to a pending send waits for it", async () => {
    const r = await started();
    await r.actions.send(ROOM, "first");
    const [first] = await entries(r);
    await r.actions.send(ROOM, "to a pending one", { replyTo: `c:${first?.op_id}` });
    await r.actions.send(ROOM, "to a sent one", { replyTo: "id:message5" });
    const [, pending, sent] = await entries(r);
    expect(pending?.depends_on).toEqual([first?.op_id]);
    expect(payloadOf(pending)).toMatchObject({ reply_to_id: null, reply_to_op: first?.op_id });
    expect(sent?.depends_on).toEqual([]);
    expect(payloadOf(sent)).toMatchObject({ reply_to_id: "message5" });
  });

  it("refuses a reply to a failed send, and writes nothing", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { status: "failed" })]);
    await expect(r.actions.send(ROOM, "reply", { replyTo: "c:send1" })).rejects.toMatchObject({ code: "dependency_failed" });
    expect(await entries(r)).toHaveLength(1);
  });

  it("refuses attachments until the upload step exists", async () => {
    const r = await started();
    await expect(r.actions.send(ROOM, "look", { attachments: [{ name: "a.png", type: "image/png", size: 3 }] })).rejects.toMatchObject({ code: "not_supported" });
    expect(await entries(r)).toEqual([]);
  });
});

// ── edit ──────────────────────────────────────────────────────────────────────────────────────

describe("edit", () => {
  it("rewrites a queued send that no attempt has started: no new entry", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { payload: { text: "old", type: "text", custom: {}, reply_to_id: null, file_ids: [] } })]);
    await r.actions.edit(ROOM, "c:send1", "new");
    const all = await entries(r);
    expect(all).toHaveLength(1);
    expect(payloadOf(all[0])).toMatchObject({ text: "new", type: "text" });
  });

  it("a send that is sending, or was tried already, gets an edit entry that depends on it", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { status: "sending", attempts: 1 }), entryRow("send2", { attempts: 2 })]);
    await r.actions.edit(ROOM, "c:send1", "one");
    await r.actions.edit(ROOM, "c:send2", "two");
    const edits = await ofKind(r, "edit");
    expect(edits.map((e) => [e.depends_on, e.target, e.target_key])).toEqual([
      [["send1"], { send_op_id: "send1" }, "op:send1"],
      [["send2"], { send_op_id: "send2" }, "op:send2"],
    ]);
    expect(edits.map((e) => payloadOf(e)["text"])).toEqual(["one", "two"]);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "sending" });
  });

  it("a failed send is not editable, and nothing is written", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { status: "failed" })]);
    await expect(r.actions.edit(ROOM, "c:send1", "new")).rejects.toMatchObject({ code: "not_editable", action: "give_up" });
    expect(await entries(r)).toHaveLength(1);
    expect(await entryOf(r, "send1")).toMatchObject({ status: "failed" });
  });

  it("a sent message gets an edit entry that depends on its earlier unfinished edits and deletes", async () => {
    const r = await started();
    await seed(r, "messages", [ownMessage(5, "message5")]);
    await seed(r, "outbox", [
      entryRow("edit1", { kind: "edit", target: { message_id: "message5" }, payload: { text: "a" } }),
      entryRow("edit2", { kind: "edit", target: { message_id: "message5" }, payload: { text: "b" }, status: "sending" }),
      entryRow("edit3", { kind: "edit", target: { message_id: "message5" }, payload: { text: "c" }, status: "failed" }),
      entryRow("edit4", { kind: "edit", target: { message_id: "message6" }, payload: { text: "other message" } }),
    ]);
    await r.actions.edit(ROOM, "id:message5", "d");
    const added = (await entries(r)).at(-1);
    expect(added).toMatchObject({ kind: "edit", target: { message_id: "message5" }, status: "queued" });
    expect([...(added?.depends_on ?? [])].sort()).toEqual(["edit1", "edit2"]);
    expect(payloadOf(added)).toEqual({ text: "d" });
  });

  it("a send that is done but waits for the cursor is a sent message", async () => {
    const r = await started();
    await seed(r, "messages", [ownMessage(5, "message5", { client_message_id: "send1" })]);
    await seed(r, "outbox", [entryRow("send1", { status: "done", result: { message_id: "message5", revision: 1, sequence: 5 } })]);
    await r.actions.edit(ROOM, "c:send1", "new");
    const added = (await ofKind(r, "edit"))[0];
    expect(added).toMatchObject({ target: { message_id: "message5" }, depends_on: [] });
  });

  it("an edit that is too long fails at once with limit_exceeded, after encode", async () => {
    const r = rulesRig();
    const info = serverInfo();
    r.server.on("GET /server", () => ok({ ...info, limits: { ...(info["limits"] as object), message_body_max: 4 } }));
    await startAsUser(r);
    await seed(r, "messages", [ownMessage(5, "message5")]);
    await expect(r.actions.edit(ROOM, "id:message5", "hello")).rejects.toMatchObject({ code: "limit_exceeded", details: { limit: "message_body_max", value: 4 } });
    expect(await entries(r)).toEqual([]);
  });
});

// ── delete ────────────────────────────────────────────────────────────────────────────────────

describe("delete", () => {
  it("deletes a queued send with its dependants; a reply to it stays and loses the link", async () => {
    const r = await started();
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { text: "x" } }),
      entryRow("edit2", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1", "edit1"], payload: { text: "y" } }),
      entryRow("react1", { kind: "reaction", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { emoji: "👍", present: true } }),
      entryRow("reply1", { depends_on: ["send1"], payload: { text: "reply", type: "text", custom: {}, reply_to_id: null, reply_to_op: "send1", file_ids: [] } }),
      entryRow("other1"),
    ]);
    await r.actions.remove(ROOM, "c:send1");
    expect((await entries(r)).map((e) => e.op_id).sort()).toEqual(["other1", "reply1"]);
    const reply = await entryOf(r, "reply1");
    expect(reply?.depends_on).toEqual([]);
    expect(payloadOf(reply)).toEqual({ text: "reply", type: "text", custom: {}, reply_to_id: null, file_ids: [] });
  });

  it("a send that is uploading is removed and its upload cancelled", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { status: "sending", phase: "uploading", attempts: 1 })]);
    await r.actions.remove(ROOM, "c:send1");
    expect(await entries(r)).toEqual([]);
    expect(r.cancelled).toEqual(["send1"]);
  });

  it("a send that is sending gets a delete entry that depends on it, and its queued edits are cancelled", async () => {
    const r = await started();
    await seed(r, "outbox", [
      entryRow("send1", { status: "sending", attempts: 1 }),
      entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], payload: { text: "x" } }),
    ]);
    await r.actions.remove(ROOM, "c:send1");
    const all = await entries(r);
    expect(all.map((e) => e.kind)).toEqual(["send", "delete"]);
    expect(all[1]).toMatchObject({ target: { send_op_id: "send1" }, depends_on: ["send1"], status: "queued" });
    expect(r.cancelled).toEqual([]);
  });

  it("a sent message gets a delete entry; queued edits are cancelled and a sending edit is waited for", async () => {
    const r = await started();
    await seed(r, "messages", [ownMessage(5, "message5")]);
    await seed(r, "outbox", [
      entryRow("edit1", { kind: "edit", target: { message_id: "message5" }, payload: { text: "a" }, status: "sending" }),
      entryRow("edit2", { kind: "edit", target: { message_id: "message5" }, payload: { text: "b" }, depends_on: ["edit1"] }),
      entryRow("edit3", { kind: "edit", target: { message_id: "message5" }, payload: { text: "c" }, depends_on: ["edit1", "edit2"] }),
    ]);
    await r.actions.remove(ROOM, "id:message5");
    const all = await entries(r);
    expect(all.map((e) => [e.op_id, e.kind])).toEqual([["edit1", "edit"], [expect.any(String), "delete"]]);
    expect(all[1]).toMatchObject({ target: { message_id: "message5" }, depends_on: ["edit1"] });
  });

  it("a second delete of the same message adds nothing", async () => {
    const r = await started();
    await seed(r, "messages", [ownMessage(5, "message5")]);
    await r.actions.remove(ROOM, "id:message5");
    await r.actions.remove(ROOM, "id:message5");
    expect(await ofKind(r, "delete")).toHaveLength(1);
  });

  it("on a failed send it is discard(): the entry and its dependants go", async () => {
    const r = await started();
    await seed(r, "outbox", [
      entryRow("send1", { status: "failed" }),
      entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], status: "failed", error: { code: "dependency_failed", action: "give_up", details: {} } }),
    ]);
    await r.actions.remove(ROOM, "c:send1");
    expect(await entries(r)).toEqual([]);
  });

  it("removing an entry sweeps the done entries nothing waits for any more", async () => {
    const r = await started();
    await seed(r, "outbox", [
      entryRow("edit1", { kind: "edit", target: { message_id: "message5" }, status: "done", result: { message_id: "message5", revision: 2 } }),
      entryRow("edit2", { kind: "edit", target: { message_id: "message5" }, depends_on: ["edit1"], payload: { text: "x" } }),
    ]);
    await r.actions.remove(ROOM, "id:message5");
    expect((await entries(r)).map((e) => e.kind)).toEqual(["delete"]);
  });
});

// ── reactions ─────────────────────────────────────────────────────────────────────────────────

describe("react", () => {
  const mine = (emoji = "👍"): Row => ownMessage(5, "message5", { reactions: [{ user_id: USER_ID, emoji }] });

  it("writes an entry for a state the server does not have, and none for the state it has", async () => {
    const r = await started();
    await seed(r, "messages", [mine()]);
    await r.actions.react(ROOM, "id:message5", "👍", true);
    expect(await entries(r)).toEqual([]);
    await r.actions.react(ROOM, "id:message5", "👍", false);
    const [e] = await entries(r);
    expect(e).toMatchObject({ kind: "reaction", target: { message_id: "message5" }, target_key: "message5", payload: { emoji: "👍", present: false }, depends_on: [] });
  });

  it("with no cached message the state is unknown, so an entry is always written", async () => {
    const r = await started();
    await r.actions.react(ROOM, "id:message9", "👍", true);
    expect(await ofKind(r, "reaction")).toHaveLength(1);
  });

  it("is one entry per (message, emoji)", async () => {
    const r = await started();
    await r.actions.react(ROOM, "id:message5", "👍", true);
    await r.actions.react(ROOM, "id:message5", "🎉", true);
    await r.actions.react(ROOM, "id:message5", "👍", true);
    expect((await ofKind(r, "reaction")).map((e) => payloadOf(e)["emoji"])).toEqual(["👍", "🎉"]);
  });

  it("a queued entry that says the opposite of the server is cancelled by a state equal to the server's", async () => {
    const r = await started();
    await seed(r, "messages", [mine()]);
    await r.actions.react(ROOM, "id:message5", "👍", false);
    expect(await ofKind(r, "reaction")).toHaveLength(1);
    await r.actions.react(ROOM, "id:message5", "👍", true);
    expect(await ofKind(r, "reaction")).toEqual([]);
  });

  it("a queued entry is replaced in place, under a new operation id, when the server's state is not known", async () => {
    const r = await started();
    await r.actions.react(ROOM, "id:message5", "👍", true);
    const [first] = await ofKind(r, "reaction");
    await r.actions.react(ROOM, "id:message5", "👍", false);
    const [second, ...rest] = await ofKind(r, "reaction");
    expect(rest).toEqual([]);
    expect(second?.op_id).not.toBe(first?.op_id);
    expect(second).toMatchObject({ payload: { emoji: "👍", present: false }, status: "queued", attempts: 0, created_at: first?.created_at });
  });

  it("while an entry is sending, the opposite state is a new entry that depends on it, and the same state adds nothing", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("react1", { kind: "reaction", target: { message_id: "message5" }, payload: { emoji: "👍", present: true }, status: "sending", attempts: 1 })]);
    await r.actions.react(ROOM, "id:message5", "👍", true);
    expect(await entries(r)).toHaveLength(1);
    await r.actions.react(ROOM, "id:message5", "👍", false);
    const all = await entries(r);
    expect(all).toHaveLength(2);
    expect(all[1]).toMatchObject({ depends_on: ["react1"], payload: { emoji: "👍", present: false }, status: "queued" });
    // Back to the first state: the queued entry is cancelled, measured against the one in flight.
    await r.actions.react(ROOM, "id:message5", "👍", true);
    expect((await entries(r)).map((e) => e.op_id)).toEqual(["react1"]);
  });

  it("a failed entry is discarded and, when the state differs from the server's, a new one is created", async () => {
    const r = await started();
    await seed(r, "messages", [mine()]);
    await seed(r, "outbox", [entryRow("react1", { kind: "reaction", target: { message_id: "message5" }, payload: { emoji: "👍", present: false }, status: "failed" })]);
    await r.actions.react(ROOM, "id:message5", "👍", false);
    const all = await entries(r);
    expect(all).toHaveLength(1);
    expect(all[0]?.op_id).not.toBe("react1");
    expect(all[0]).toMatchObject({ status: "queued", payload: { emoji: "👍", present: false } });
    await seed(r, "outbox", [{ ...(entryRow("react2", { kind: "reaction", target: { message_id: "message5" }, payload: { emoji: "👍", present: false }, status: "failed" })) }]);
    await r.actions.react(ROOM, "id:message5", "👍", true);
    expect(await entries(r)).toEqual([]);
  });

  it("on a pending send it depends on the send", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { status: "sending", attempts: 1 })]);
    await r.actions.react(ROOM, "c:send1", "👍", true);
    const [reaction] = await ofKind(r, "reaction");
    expect(reaction).toMatchObject({ target: { send_op_id: "send1" }, target_key: "op:send1", depends_on: ["send1"] });
  });
});

// ── mark read ─────────────────────────────────────────────────────────────────────────────────

describe("markRead", () => {
  async function withMessages(): Promise<OutboxRig> {
    const r = await started();
    await seed(r, "rooms", [roomWithCursor(9, { last_read_sequence: 2 })]);
    await seed(r, "messages", [3, 4, 5, 6].map((n) => ownMessage(n, `message${n}`)));
    return r;
  }

  it("writes one read entry per room with the message and its sequence, and the latest position wins", async () => {
    const r = await withMessages();
    await r.actions.markRead(ROOM, "id:message4");
    expect(await ofKind(r, "read")).toHaveLength(1);
    expect((await ofKind(r, "read"))[0]).toMatchObject({ payload: { message_id: "message4", sequence: 4 }, depends_on: [], status: "queued" });
    await r.actions.markRead(ROOM, "id:message6");
    const [read, ...rest] = await ofKind(r, "read");
    expect(rest).toEqual([]);
    expect(read?.payload).toEqual({ message_id: "message6", sequence: 6 });
  });

  it("is never lowered: a lower or equal position, or one the server has, adds nothing", async () => {
    const r = await withMessages();
    await r.actions.markRead(ROOM, "id:message5");
    await r.actions.markRead(ROOM, "id:message4");
    await r.actions.markRead(ROOM, "id:message5");
    expect((await ofKind(r, "read"))[0]?.payload).toEqual({ message_id: "message5", sequence: 5 });
    const s = await started();
    await seed(s, "rooms", [roomWithCursor(9, { last_read_sequence: 5 })]);
    await seed(s, "messages", [ownMessage(4, "message4"), ownMessage(5, "message5")]);
    await s.actions.markRead(ROOM, "id:message5");
    expect(await entries(s)).toEqual([]);
  });

  it("while a read is sending, a higher position is a new entry that depends on it", async () => {
    const r = await withMessages();
    await seed(r, "outbox", [entryRow("read1", { kind: "read", payload: { message_id: "message4", sequence: 4 }, status: "sending", attempts: 1 })]);
    await r.actions.markRead(ROOM, "id:message6");
    const all = await entries(r);
    expect(all[1]).toMatchObject({ kind: "read", depends_on: ["read1"], payload: { message_id: "message6", sequence: 6 } });
  });

  it("a failed read is discarded and a new one written", async () => {
    const r = await withMessages();
    await seed(r, "outbox", [entryRow("read1", { kind: "read", payload: { message_id: "message4", sequence: 4 }, status: "failed" })]);
    await r.actions.markRead(ROOM, "id:message5");
    const all = await entries(r);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: "queued", payload: { message_id: "message5", sequence: 5 } });
  });

  it("marking a pending message read is skipped", async () => {
    const r = await withMessages();
    await seed(r, "outbox", [entryRow("send1", { status: "sending", attempts: 1 })]);
    await r.actions.markRead(ROOM, "c:send1");
    expect(await ofKind(r, "read")).toEqual([]);
  });

  it("without a key it reads up to the newest cached message inside the range", async () => {
    const r = await started();
    await seed(r, "rooms", [roomWithCursor(5, { last_read_sequence: 0 })]);
    await seed(r, "messages", [ownMessage(4, "message4"), ownMessage(5, "message5"), ownMessage(8, "message8")]);
    await r.actions.markRead(ROOM);
    expect((await ofKind(r, "read"))[0]?.payload).toEqual({ message_id: "message5", sequence: 5 });
  });
});

// ── hide message ──────────────────────────────────────────────────────────────────────────────

describe("hideMessage", () => {
  it("adds the message to hidden_messages and removes it from the cache in the same transaction as the entry", async () => {
    const r = await started();
    await seed(r, "messages", [ownMessage(5, "message5"), ownMessage(6, "message6")]);
    await r.actions.hideMessage(ROOM, "id:message5");
    expect(await rows(r, "hidden_messages")).toEqual([{ room_id: ROOM, message_id: "message5" }]);
    expect((await rows(r, "messages")).map((m) => m["id"])).toEqual(["message6"]);
    expect((await entries(r)).map((e) => [e.kind, e.target])).toEqual([["hide_message", { message_id: "message5" }]]);
  });

  it("repeated hides collapse into one entry; a failed one is replaced", async () => {
    const r = await started();
    await r.actions.hideMessage(ROOM, "id:message5");
    await r.actions.hideMessage(ROOM, "id:message5");
    await r.actions.hideMessage(ROOM, "id:message6");
    expect(await ofKind(r, "hide_message")).toHaveLength(2);
    const [first] = await ofKind(r, "hide_message");
    await seed(r, "outbox", [{ ...(entryRow(first?.op_id ?? "", { kind: "hide_message", target: { message_id: "message5" }, status: "failed" })) }]);
    await r.actions.hideMessage(ROOM, "id:message5");
    const hides = (await ofKind(r, "hide_message")).filter((e) => e.target?.message_id === "message5");
    expect(hides).toHaveLength(1);
    expect(hides[0]?.status).toBe("queued");
  });

  it("a send that is not finished is not hidden", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { status: "sending", attempts: 1 })]);
    await r.actions.hideMessage(ROOM, "c:send1");
    expect(await ofKind(r, "hide_message")).toEqual([]);
    expect(await rows(r, "hidden_messages")).toEqual([]);
  });
});

// ── mute, archive, hide room ──────────────────────────────────────────────────────────────────

describe("room settings", () => {
  it("writes one entry per (room, kind) with the state as payload, none for the state the server has", async () => {
    const r = await started();
    await seed(r, "rooms", [roomWithCursor(1, { notifications_muted: false, archived: true })]);
    await r.actions.setMuted(ROOM, false);
    await r.actions.setArchived(ROOM, true);
    expect(await entries(r)).toEqual([]);
    await r.actions.setMuted(ROOM, true);
    await r.actions.setArchived(ROOM, false);
    expect((await entries(r)).map((e) => [e.kind, e.payload, e.depends_on])).toEqual([
      ["room_mute", true, []],
      ["room_archive", false, []],
    ]);
  });

  it("a queued entry is replaced in place, and cancelled when the new state is the server's", async () => {
    const r = await started();
    await r.actions.setMuted(ROOM, true);
    const [first] = await entries(r);
    await r.actions.setMuted(ROOM, false);
    const [second, ...rest] = await entries(r);
    expect(rest).toEqual([]);
    expect(second).toMatchObject({ op_id: first?.op_id, payload: false });
    await seed(r, "rooms", [roomWithCursor(1, { notifications_muted: false })]);
    await r.actions.setMuted(ROOM, true);
    await r.actions.setMuted(ROOM, false);
    expect(await entries(r)).toEqual([]);
  });

  it("while an entry is sending, a different state is a new entry that depends on it; a failed one is replaced", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("mute1", { kind: "room_mute", payload: true, status: "sending", attempts: 1 })]);
    await r.actions.setMuted(ROOM, false);
    expect((await entries(r)).map((e) => [e.op_id === "mute1" ? "mute1" : "new", e.depends_on, e.payload])).toEqual([
      ["mute1", [], true],
      ["new", ["mute1"], false],
    ]);
    const s = await started();
    await seed(s, "outbox", [entryRow("mute1", { kind: "room_mute", payload: true, status: "failed" })]);
    await s.actions.setMuted(ROOM, true);
    const [replaced, ...rest] = await entries(s);
    expect(rest).toEqual([]);
    expect(replaced).toMatchObject({ payload: true, status: "queued" });
    expect(replaced?.op_id).not.toBe("mute1");
  });

  it("hide room depends on the room's earlier unfinished sends, and is one entry per room", async () => {
    const r = await started();
    await seed(r, "outbox", [
      entryRow("send1"),
      entryRow("send2", { status: "sending", attempts: 1 }),
      entryRow("send3", { status: "failed" }),
      entryRow("send4", { room_id: "room2" }),
    ]);
    await r.actions.hideRoom(ROOM);
    await r.actions.hideRoom(ROOM);
    const hides = await ofKind(r, "room_hide");
    expect(hides).toHaveLength(1);
    expect([...(hides[0]?.depends_on ?? [])].sort()).toEqual(["send1", "send2"]);
    await seed(r, "outbox", [{ ...(entryRow(hides[0]?.op_id ?? "", { kind: "room_hide", status: "failed" })) }]);
    await r.actions.hideRoom(ROOM);
    expect((await ofKind(r, "room_hide"))[0]?.status).toBe("queued");
  });
});

// ── retry and discard ─────────────────────────────────────────────────────────────────────────

describe("retry and discard", () => {
  const failedSend = (): Row =>
    entryRow("send1", { status: "failed", attempts: 4, server_failures: 3, next_attempt_at: 99, error: { code: "internal", action: "retry_backoff", details: {} }, phase: "uploading" });

  it("retry() queues a failed send again with its counters reset, and revives what failed because of it", async () => {
    const r = await started();
    await seed(r, "outbox", [
      failedSend(),
      entryRow("edit1", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1"], status: "failed", error: { code: "dependency_failed", action: "give_up", details: {} } }),
      entryRow("edit2", { kind: "edit", target: { send_op_id: "send1" }, depends_on: ["send1", "edit1"], status: "failed", error: { code: "forbidden", action: "give_up", details: {} } }),
    ]);
    await r.actions.retry(ROOM, "c:send1");
    const send = await entryOf(r, "send1");
    expect(send).toMatchObject({ status: "queued", attempts: 0, server_failures: 0, next_attempt_at: 0 });
    expect(send?.error).toBeUndefined();
    expect(send?.phase).toBeUndefined();
    expect(await entryOf(r, "edit1")).toMatchObject({ status: "queued" });
    expect(await entryOf(r, "edit2")).toMatchObject({ status: "failed", error: { code: "forbidden" } });
  });

  it("discard() deletes a failed send and what depends on it", async () => {
    const r = await started();
    await seed(r, "outbox", [failedSend(), entryRow("react1", { kind: "reaction", target: { send_op_id: "send1" }, depends_on: ["send1"], status: "failed", payload: { emoji: "👍", present: true } }), entryRow("send2")]);
    await r.actions.discard(ROOM, "c:send1");
    expect((await entries(r)).map((e) => e.op_id)).toEqual(["send2"]);
  });

  it("retry() and discard() leave a send that has not failed alone", async () => {
    const r = await started();
    await seed(r, "outbox", [entryRow("send1", { attempts: 2, status: "queued" })]);
    await r.actions.retry(ROOM, "c:send1");
    await r.actions.discard(ROOM, "c:send1");
    expect(await entryOf(r, "send1")).toMatchObject({ status: "queued", attempts: 2 });
  });
});
