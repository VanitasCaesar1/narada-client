import { describe, expect, it } from "vitest";
import { NaradaError } from "../src/errors";
import { checkTicketSubject, decodeToken, recordUserId } from "../src/identity";
import { createLogFactory } from "../src/log";
import { openMemoryStore } from "../src/store/memory";
import { STORE_SCHEMA } from "../src/store/schema";
import { jwt, uniqueUser } from "./helpers";

describe("decodeToken", () => {
  it("reads sub and exp without verifying anything", () => {
    expect(decodeToken(jwt("alice", { exp: 1_800_000_000 }))).toEqual({ sub: "alice", exp: 1_800_000_000 });
    expect(decodeToken(jwt("alice"))).toEqual({ sub: "alice" });
  });

  it("reads a sub with characters outside ASCII", () => {
    expect(decodeToken(jwt("zoë/日本😀"))?.sub).toBe("zoë/日本😀");
  });

  it("accepts a payload with base64 padding or the standard alphabet", () => {
    const payload = Buffer.from(JSON.stringify({ sub: "a?>b" }), "utf8").toString("base64");
    expect(payload).toMatch(/[+/=]/);
    expect(decodeToken(`e30.${payload}.sig`)).toEqual({ sub: "a?>b" });
  });

  it.each([
    ["not a jwt", "opaque-token"],
    ["two segments", "a.b"],
    ["four segments", "a.b.c.d"],
    ["not base64", "a.@@@.c"],
    ["not JSON", `a.${Buffer.from("hello").toString("base64url")}.c`],
    ["a JSON array", `a.${Buffer.from("[1]").toString("base64url")}.c`],
    ["no sub", `a.${Buffer.from("{}").toString("base64url")}.c`],
    ["an empty sub", `a.${Buffer.from('{"sub":""}').toString("base64url")}.c`],
    ["a numeric sub", `a.${Buffer.from('{"sub":7}').toString("base64url")}.c`],
    ["a truncated segment", "a.e.c"],
    ["invalid UTF-8", `a.${Buffer.from([0x7b, 0xff, 0x7d]).toString("base64url")}.c`],
  ])("returns null for %s", (_name, token) => {
    expect(decodeToken(token)).toBeNull();
  });
});

describe("checkTicketSubject", () => {
  it("passes for the client's user and raises user_mismatch with both subjects otherwise", () => {
    expect(() => checkTicketSubject("alice", "alice")).not.toThrow();
    try {
      checkTicketSubject("mallory", "alice");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(NaradaError);
      const error = err as NaradaError;
      expect([error.code, error.action, error.details]).toEqual(["user_mismatch", "give_up", { expected: "alice", actual: "mallory" }]);
    }
  });
});

describe("recordUserId", () => {
  it("stores the id, and replaces a different one with a log line", async () => {
    const store = await openMemoryStore(`identity-${uniqueUser()}`, STORE_SCHEMA);
    const lines: string[] = [];
    const log = createLogFactory({ logLevel: "info", logger: (_l, _n, message) => void lines.push(message) })("identity");
    const read = async (): Promise<unknown> => (await store.read(["meta"], (tx) => tx.get("meta", "user_id")))?.["value"];

    await recordUserId(store, "user-a", log);
    expect(await read()).toBe("user-a");
    expect(lines).toEqual([]);

    await recordUserId(store, "user-a", log);
    expect(lines).toEqual([]);

    await recordUserId(store, "user-b", log);
    expect(await read()).toBe("user-b");
    expect(lines).toHaveLength(1);
  });
});
