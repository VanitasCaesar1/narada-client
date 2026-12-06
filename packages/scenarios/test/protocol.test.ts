import { describe, expect, it } from "vitest";
import { ACTIONS, argsOf, parseHello, parseStepReply, parseStepRequest } from "../src/protocol.ts";

describe("parseStepRequest", () => {
  it("accepts a step with a known action", () => {
    const request = parseStepRequest(JSON.stringify({ step: 4, scenario: "offline-send", action: "send", args: { room: "room1", text: "hello" } }));
    expect(request).toEqual({ step: 4, scenario: "offline-send", action: "send", args: { room: "room1", text: "hello" } });
  });

  it("gives a step with no args an empty object", () => {
    expect(parseStepRequest('{"step":1,"scenario":"s","action":"start"}').args).toEqual({});
  });

  it.each([
    ["text that is not JSON", "not json", "is not JSON"],
    ["a list", "[]", "must be an object"],
    ["a step that is not an integer", '{"step":1.5,"scenario":"s","action":"start"}', "integer step"],
    ["no scenario", '{"step":1,"action":"start"}', "scenario name"],
    ["an action nobody knows", '{"step":1,"scenario":"s","action":"explode"}', 'unknown action "explode"'],
  ])("refuses %s", (_name, text, message) => {
    expect(() => parseStepRequest(text)).toThrow(message);
  });

  it("knows every action the host dispatches", () => {
    expect(new Set(ACTIONS).size).toBe(ACTIONS.length);
    for (const action of ["create", "start", "stop", "close", "restart", "send", "edit", "remove", "react", "retry", "discard", "markRead", "loadOlder", "network", "read", "waitFor", "inspect", "logs"]) {
      expect(ACTIONS).toContain(action);
    }
  });
});

describe("parseStepReply", () => {
  it("reads a success and a failure", () => {
    expect(parseStepReply('{"step":2,"ok":true,"value":{"key":"c:op1"}}')).toEqual({ step: 2, ok: true, value: { key: "c:op1" } });
    expect(parseStepReply('{"step":3,"ok":false,"error":"no client"}')).toEqual({ step: 3, ok: false, error: "no client" });
  });

  it("refuses a reply with no outcome", () => {
    expect(() => parseStepReply('{"step":2}')).toThrow("step and ok");
    expect(() => parseStepReply("nope")).toThrow("is not JSON");
  });
});

describe("parseHello", () => {
  it("reads the id, the kind and the capabilities", () => {
    expect(parseHello('{"hello":{"id":"b","kind":"chromium","capabilities":{"tabs":true,"selfRestart":false}}}')).toEqual({
      hello: { id: "b", kind: "chromium", capabilities: { tabs: true, selfRestart: false } },
    });
  });

  it("treats a missing capability as false", () => {
    expect(parseHello('{"hello":{"id":"a","kind":"node"}}').hello.capabilities).toEqual({ tabs: false, selfRestart: false });
  });

  it("refuses a first message that is not a hello", () => {
    expect(() => parseHello('{"step":1}')).toThrow("must be a hello");
    expect(() => parseHello('{"hello":{"id":"","kind":"node"}}')).toThrow("an id and a kind");
  });
});

describe("argsOf", () => {
  it("returns the args of the request", () => {
    const request = parseStepRequest('{"step":1,"scenario":"s","action":"network","args":{"online":false}}');
    expect(argsOf(request, "network")).toEqual({ online: false });
  });

  it("refuses args that are not an object", () => {
    expect(() => argsOf({ step: 1, scenario: "s", action: "network", args: [] }, "network")).toThrow("args must be an object");
  });
});
