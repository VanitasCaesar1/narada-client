import { describe, expect, it } from "vitest";
import { PREDICATES, predicate } from "../src/predicates.ts";
import type { MessageView } from "../src/views.ts";

const message = (over: Partial<MessageView>): MessageView =>
  ({ key: "c:op1", text: "hello", type: "text", status: "sent", editedAt: null, deleted: false, reactions: [], errorCode: null, ...over }) as MessageView;
const list = (messages: MessageView[], over: Record<string, unknown> = {}): unknown => ({ messages, isLoading: false, isLoadingOlder: false, hasOlder: false, ...over });

describe("predicates", () => {
  it("compares the texts of the text messages only", () => {
    const view = list([message({ text: "message1" }), message({ key: "c:op2", text: "joined", type: "system" }), message({ key: "c:op3", text: "message2" })]);
    expect(predicate("texts_are")(view, { texts: ["message1", "message2"] })).toBe(true);
    expect(predicate("texts_are")(view, { texts: ["message2", "message1"] })).toBe(false);
  });

  it("tells a pending, a sent and a failed message apart", () => {
    const view = list([message({ text: "message1", status: "pending" }), message({ key: "c:op2", text: "message2", status: "failed", errorCode: "message_too_long" })]);
    expect(predicate("has_pending")(view, { text: "message1" })).toBe(true);
    expect(predicate("has_sent")(view, { text: "message1" })).toBe(false);
    expect(predicate("has_failed")(view, { text: "message2" })).toBe(true);
  });

  it("wants every text exactly once and sent", () => {
    const sent = list([message({ text: "message1" }), message({ key: "c:op2", text: "message2" })]);
    expect(predicate("all_sent_once")(sent, { texts: ["message1", "message2"] })).toBe(true);
    const doubled = list([message({ text: "message1" }), message({ key: "k2", text: "message1" })]);
    expect(predicate("all_sent_once")(doubled, { texts: ["message1"] })).toBe(false);
  });

  it("sees a dropped cache only while the room is loading and the old texts are gone", () => {
    expect(predicate("dropped_cache")(list([], { isLoading: true }), { gone: ["message1"] })).toBe(true);
    expect(predicate("dropped_cache")(list([message({ text: "message1" })], { isLoading: true }), { gone: ["message1"] })).toBe(false);
    expect(predicate("dropped_cache")(list([]), { gone: ["message1"] })).toBe(false);
  });

  it("reads the connection and the outbox", () => {
    expect(predicate("online")({ state: "online" }, {})).toBe(true);
    expect(predicate("blocked_with")({ state: "blocked", errorCode: "store_too_new" }, { code: "store_too_new" })).toBe(true);
    const outbox = [{ kind: "send", status: "queued" }, { kind: "send", status: "done" }];
    expect(predicate("outbox_has")(outbox, { kind: "send", status: "queued" })).toBe(true);
    expect(predicate("outbox_count_of")(outbox, { kind: "send", status: "done", count: 1 })).toBe(true);
    expect(predicate("outbox_settled")(outbox, {})).toBe(false);
    expect(predicate("outbox_settled")([{ kind: "send", status: "done" }], {})).toBe(true);
  });

  it("reads one message", () => {
    expect(predicate("message_gone")(null, {})).toBe(true);
    expect(predicate("message_edited_to")(message({ text: "edited", editedAt: 5 }), { text: "edited" })).toBe(true);
    expect(predicate("message_edited_to")(message({ text: "edited" }), { text: "edited" })).toBe(false);
    expect(predicate("message_failed_with")(message({ status: "failed", errorCode: "forbidden" }), { code: "forbidden" })).toBe(true);
  });

  it("says which param is missing", () => {
    expect(() => predicate("has_text")(list([]), {})).toThrow('string param "text"');
    expect(() => predicate("count_is")(list([]), {})).toThrow('number param "count"');
  });

  it("lists the known names when one is unknown", () => {
    expect(() => predicate("nope")).toThrow(/nope/);
    expect(Object.keys(PREDICATES).length).toBeGreaterThan(30);
  });
});
