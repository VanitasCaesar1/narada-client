import { describe, expect, it } from "vitest";
import {
  assertValidRange,
  compareKeys,
  getPath,
  isValidKey,
  isValidKeyPart,
  keyAt,
  keyInRange,
  normalizeKey,
} from "../../src/store/types";
import type { Key } from "../../src/store/types";
import { nearbyKey, randomKey, seeded } from "./keys";

describe("isValidKey", () => {
  it("accepts ASCII strings, finite numbers and flat arrays of them", () => {
    for (const key of ["", "a", "room-1", " ~", "\u007f", 0, -0, 1.5, -1e300, [], [1], ["a", 1, "b", -2]]) {
      expect(isValidKey(key), JSON.stringify(key)).toBe(true);
    }
  });

  it("rejects everything else", () => {
    const invalid = [
      undefined, null, true, false, Number.NaN, Infinity, -Infinity, {}, { a: 1 }, new Date(0), 10n, Symbol("x"),
      "é", "日本", "a\u0000b", "a\u0001b", [[]], [[1]], [1, null], [1, Number.NaN], ["a", {}], [undefined],
    ]; // prettier-ignore
    for (const key of invalid) expect(isValidKey(key), String(key)).toBe(false);
  });

  it("checks one part", () => {
    expect(isValidKeyPart("a")).toBe(true);
    expect(isValidKeyPart(["a"])).toBe(false);
  });
});

describe("normalizeKey", () => {
  it("turns -0 into 0, also inside arrays", () => {
    expect(Object.is(normalizeKey(-0), 0)).toBe(true);
    const [a, b] = normalizeKey([-0, "x"]) as [number, string];
    expect(Object.is(a, 0)).toBe(true);
    expect(b).toBe("x");
    expect(normalizeKey("a")).toBe("a");
  });
});

describe("compareKeys", () => {
  const ordered: Key[] = [
    -Number.MAX_VALUE, -1e10, -1, -Number.MIN_VALUE, 0, Number.MIN_VALUE, 1, 2, 10, Number.MAX_VALUE,
    "", " ", "0", "10", "9", "A", "a", "a b", "ab", "b", "~",
    [], [-5], [1], [1, 2], [1, "a"], ["a"], ["a", 1], ["a", 2], ["a", "b"], ["b"], ["b", -1],
  ]; // prettier-ignore

  it("orders numbers, then strings, then arrays, the IndexedDB way", () => {
    for (let i = 0; i < ordered.length; i++) {
      for (let j = 0; j < ordered.length; j++) {
        expect(compareKeys(ordered[i] as Key, ordered[j] as Key), `${JSON.stringify(ordered[i])} ? ${JSON.stringify(ordered[j])}`).toBe(
          Math.sign(i - j),
        );
      }
    }
  });

  it("treats -0 and 0 as equal", () => {
    expect(compareKeys(-0, 0)).toBe(0);
    expect(compareKeys([-0], [0])).toBe(0);
  });

  it("is antisymmetric and transitive on random keys", () => {
    const rand = seeded(7);
    const keys: Key[] = [];
    for (let i = 0; i < 300; i++) {
      const k = randomKey(rand);
      keys.push(k, nearbyKey(rand, k));
    }
    for (let i = 0; i < 2000; i++) {
      const a = keys[Math.floor(rand() * keys.length)] as Key;
      const b = keys[Math.floor(rand() * keys.length)] as Key;
      const c = keys[Math.floor(rand() * keys.length)] as Key;
      expect(compareKeys(a, b)).toBe(-compareKeys(b, a) || 0);
      if (compareKeys(a, b) <= 0 && compareKeys(b, c) <= 0) expect(compareKeys(a, c)).toBeLessThanOrEqual(0);
    }
  });
});

describe("keyInRange", () => {
  it("accepts everything without a range", () => {
    expect(keyInRange(["a", 1], undefined)).toBe(true);
    expect(keyInRange(5, {})).toBe(true);
  });

  it("applies closed and open bounds", () => {
    expect(keyInRange(2, { lower: 2, upper: 4 })).toBe(true);
    expect(keyInRange(4, { lower: 2, upper: 4 })).toBe(true);
    expect(keyInRange(2, { lower: 2, lowerOpen: true })).toBe(false);
    expect(keyInRange(4, { upper: 4, upperOpen: true })).toBe(false);
    expect(keyInRange(1, { lower: 2 })).toBe(false);
    expect(keyInRange(5, { upper: 4 })).toBe(false);
    expect(keyInRange(["r", 3], { lower: ["r", 2], upper: ["r", 9] })).toBe(true);
  });

  it("matches a prefix by whole parts", () => {
    expect(keyInRange(["room1", 4], { prefix: ["room1"] })).toBe(true);
    expect(keyInRange(["room1"], { prefix: ["room1"] })).toBe(true);
    expect(keyInRange(["room10", 4], { prefix: ["room1"] })).toBe(false);
    expect(keyInRange(["room1", 4], { prefix: ["room1", 4] })).toBe(true);
    expect(keyInRange(["room1", 5], { prefix: ["room1", 4] })).toBe(false);
    expect(keyInRange(["room1"], { prefix: ["room1", 4] })).toBe(false);
    expect(keyInRange(["a", 1], { prefix: [] })).toBe(true);
    expect(keyInRange("room1", { prefix: ["room1"] })).toBe(true);
  });
});

describe("assertValidRange", () => {
  it("refuses a prefix with bounds and invalid keys", () => {
    expect(() => assertValidRange({ prefix: ["a"], lower: "a" })).toThrow(TypeError);
    expect(() => assertValidRange({ lower: { a: 1 } as never })).toThrow(TypeError);
    expect(() => assertValidRange({ prefix: [Number.NaN] })).toThrow(TypeError);
    expect(() => assertValidRange({ prefix: ["a"] })).not.toThrow();
    expect(() => assertValidRange(undefined)).not.toThrow();
  });
});

describe("getPath and keyAt", () => {
  const row = { id: "a", n: 3, local: { archived_key: 0, activity_key: "2026" }, tag: null, flag: true, deep: { a: { b: 1 } } };

  it("reads dotted paths", () => {
    expect(getPath(row, "id")).toBe("a");
    expect(getPath(row, "local.activity_key")).toBe("2026");
    expect(getPath(row, "deep.a.b")).toBe(1);
    expect(getPath(row, "local.nope.x")).toBeUndefined();
    expect(getPath(null, "a")).toBeUndefined();
  });

  it("builds a key from a path, or undefined when a value is not a valid key", () => {
    expect(keyAt(row, "id")).toBe("a");
    expect(keyAt(row, ["local.archived_key", "local.activity_key"])).toEqual([0, "2026"]);
    expect(keyAt(row, ["id", "n"])).toEqual(["a", 3]);
    expect(keyAt(row, "missing")).toBeUndefined();
    expect(keyAt(row, "tag")).toBeUndefined();
    expect(keyAt(row, "flag")).toBeUndefined();
    expect(keyAt(row, "deep")).toBeUndefined();
    expect(keyAt(row, ["id", "tag"])).toBeUndefined();
    expect(keyAt({ k: [1, "a"] }, "k")).toEqual([1, "a"]);
    expect(Object.is(keyAt({ k: -0 }, "k"), 0)).toBe(true);
    expect(Object.is((keyAt({ a: -0, b: 1 }, ["a", "b"]) as number[])[0], 0)).toBe(true);
  });
});
