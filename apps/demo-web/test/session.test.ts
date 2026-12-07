import { describe, expect, it } from "vitest";
import { clearSession, loadSession, saveSession } from "../src/session";

function memory(initial: Record<string, string> = {}): Pick<Storage, "getItem" | "setItem" | "removeItem"> & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

const SESSION = { subject: "demo-ada", name: "Ada", session: "session1" };

describe("the stored session", () => {
  it("keeps what was saved, and forgets it when cleared", () => {
    const storage = memory();
    expect(loadSession(storage)).toBeUndefined();
    saveSession(SESSION, storage);
    expect(loadSession(storage)).toEqual(SESSION);
    clearSession(storage);
    expect(loadSession(storage)).toBeUndefined();
  });

  it.each([
    ["not JSON", "{"],
    ["null", "null"],
    ["a session without a name", JSON.stringify({ subject: "demo-ada", session: "session1" })],
    ["a session with a number for its id", JSON.stringify({ subject: 1, name: "Ada", session: "session1" })],
  ])("treats %s as no session", (_label, raw) => {
    expect(loadSession(memory({ "narada-demo-session": raw }))).toBeUndefined();
  });

  it("survives a storage that throws (a private window)", () => {
    const broken = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
      removeItem: () => {
        throw new Error("denied");
      },
    };
    expect(loadSession(broken)).toBeUndefined();
    expect(() => saveSession(SESSION, broken)).not.toThrow();
    expect(() => clearSession(broken)).not.toThrow();
  });
});
