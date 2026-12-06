import { describe, expect, it } from "vitest";
import { decodeKey, encodeIndexValue, encodeKey } from "../../src/store/encoding";
import { compareKeys, normalizeKey } from "../../src/store/types";
import type { Key } from "../../src/store/types";
import { nearbyKey, randomKey, randomNumber, randomString, seeded } from "./keys";

/** Binary order of two encoded keys. The encoding is ASCII, so code unit order is byte order. */
const compareEncoded = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function same(a: Key, b: Key): boolean {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  return Object.is(a, b);
}

describe("the shape of an encoded key", () => {
  it("encodes a number as 1 and 16 hex digits of its bits, the sign bit flipped for non-negative", () => {
    expect(encodeKey(0)).toBe("18000000000000000");
    expect(encodeKey(1)).toBe("1bff0000000000000");
    expect(encodeKey(-1)).toBe("1400fffffffffffff");
    expect(encodeKey(Number.MIN_VALUE)).toBe("18000000000000001");
    expect(encodeKey(-Number.MIN_VALUE)).toBe("17ffffffffffffffe");
  });

  it("encodes -0 as 0", () => {
    expect(encodeKey(-0)).toBe(encodeKey(0));
    expect(encodeKey([-0, "x"])).toBe(encodeKey([0, "x"]));
  });

  it("encodes a string as 3 and the string", () => {
    expect(encodeKey("")).toBe("3");
    expect(encodeKey("room-1")).toBe("3room-1");
  });

  it("encodes an array as 5 and its encoded parts joined by U+0001", () => {
    expect(encodeKey([])).toBe("5");
    expect(encodeKey([""])).toBe("53");
    expect(encodeKey(["a", 1])).toBe("53a\u00011bff0000000000000");
    expect(encodeKey(["r", "s"])).toBe("53r\u00013s");
  });

  it("uses only ASCII, and never U+0000", () => {
    const rand = seeded(11);
    for (let i = 0; i < 500; i++) {
      for (const char of encodeKey(randomKey(rand))) {
        expect(char.charCodeAt(0)).toBeGreaterThanOrEqual(1);
        expect(char.charCodeAt(0)).toBeLessThanOrEqual(127);
      }
    }
  });

  it("refuses what is not a valid key", () => {
    for (const bad of [Number.NaN, Infinity, -Infinity, "é", "a\u0000", "a\u0001", [[1]], [null], {}, null, undefined, true]) {
      expect(() => encodeKey(bad as never), String(bad)).toThrow(TypeError);
    }
  });
});

describe("decodeKey", () => {
  it("is the inverse of encodeKey for the examples", () => {
    for (const key of [0, 1, -1, 1.5, "", "a", [], [""], ["a", 1], [1, "a", -2.5], Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE]) {
      expect(decodeKey(encodeKey(key))).toEqual(key);
    }
    expect(Object.is(decodeKey(encodeKey(-0)), 0)).toBe(true);
  });

  it("refuses text that no key encodes to", () => {
    for (const bad of ["", "9abc", "1xyz", "1abc", "5!"]) expect(() => decodeKey(bad), bad).toThrow(RangeError);
  });
});

describe("round trip, on random keys", () => {
  it("returns every key, with -0 as 0", () => {
    const rand = seeded(2026);
    for (let i = 0; i < 5000; i++) {
      const key = randomKey(rand);
      const back = decodeKey(encodeKey(key));
      expect(same(back, normalizeKey(key)), JSON.stringify(key)).toBe(true);
    }
  });

  it("returns random numbers bit for bit", () => {
    const rand = seeded(99);
    for (let i = 0; i < 20000; i++) {
      const n = randomNumber(rand);
      expect(Object.is(decodeKey(encodeKey(n)), n === 0 ? 0 : n), String(n)).toBe(true);
    }
  });

  it("returns random strings", () => {
    const rand = seeded(5);
    for (let i = 0; i < 3000; i++) {
      const s = randomString(rand);
      expect(decodeKey(encodeKey(s))).toBe(s);
      expect(decodeKey(encodeKey([s, s]))).toEqual([s, s]);
    }
  });
});

describe("order, on random keys", () => {
  it("binary order of the encoding equals IndexedDB key order, for random pairs", () => {
    const rand = seeded(31337);
    for (let i = 0; i < 20000; i++) {
      const a = randomKey(rand);
      const b = rand() < 0.5 ? randomKey(rand) : nearbyKey(rand, a);
      expect(compareEncoded(encodeKey(a), encodeKey(b)), `${JSON.stringify(a)} ? ${JSON.stringify(b)}`).toBe(compareKeys(a, b));
    }
  });

  it("sorts a list the same way as compareKeys", () => {
    const rand = seeded(8);
    const keys: Key[] = [];
    for (let i = 0; i < 1500; i++) {
      const k = randomKey(rand);
      keys.push(k, nearbyKey(rand, k));
    }
    const byKeys = [...keys].sort(compareKeys).map((k) => encodeKey(k));
    const byEncoding = keys.map((k) => encodeKey(k)).sort(compareEncoded);
    expect(byEncoding).toEqual(byKeys);
  });

  it("orders numbers across the whole range, negatives first", () => {
    const numbers = [-Number.MAX_VALUE, -1e300, -1e10, -1000, -2.5, -1, -0.5, -1e-300, -Number.MIN_VALUE, 0, Number.MIN_VALUE, 1e-300, 0.5, 1, 2.5, 1000, 1e10, 1e300, Number.MAX_VALUE];
    const encoded = numbers.map((n) => encodeKey(n));
    expect([...encoded].sort(compareEncoded)).toEqual(encoded);
    expect(new Set(encoded).size).toBe(numbers.length);
  });

  it("puts numbers before strings before arrays", () => {
    const keys = [Number.MAX_VALUE, "", "~", [], ["a"]].map((k) => encodeKey(k as Key));
    expect([...keys].sort(compareEncoded)).toEqual(keys);
  });

  it("sorts a prefix before its extensions, and an extension before the next sibling", () => {
    const keys: Key[] = [["a"], ["a", 1], ["a", "b"], ["a", "b", 0], ["a\u0002"], ["b"]];
    const encoded = keys.map((k) => encodeKey(k));
    expect([...encoded].sort(compareEncoded)).toEqual(encoded);
  });
});

describe("encodeIndexValue", () => {
  it("encodes a valid key", () => {
    expect(encodeIndexValue("a")).toBe("3a");
    expect(encodeIndexValue(["a", 1])).toBe(encodeKey(["a", 1]));
    expect(encodeIndexValue(0)).toBe(encodeKey(0));
  });

  it("gives null for a value that is missing, null or not a valid key, so the row is left out", () => {
    for (const value of [undefined, null, true, false, Number.NaN, Infinity, {}, [{}], [null], "é", "a\u0001"]) {
      expect(encodeIndexValue(value), String(value)).toBeNull();
    }
  });
});
