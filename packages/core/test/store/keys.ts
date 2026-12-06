// Random keys for the property tests: a small seeded generator, so a failure reproduces.
import type { Key, KeyPart } from "../../src/store/types";

/** mulberry32: a 32-bit seeded generator returning numbers in [0, 1). */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SPECIAL_NUMBERS = [
  0, -0, 1, -1, 0.5, -0.5, 2, 10, 100, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, -Number.MIN_VALUE,
  Number.EPSILON, -Number.EPSILON, Number.MAX_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, 1e21, -1e21, 1e-7, 123456.789,
]; // prettier-ignore

const view = new DataView(new ArrayBuffer(8));

export function randomNumber(rand: () => number): number {
  const kind = Math.floor(rand() * 5);
  if (kind === 0) return SPECIAL_NUMBERS[Math.floor(rand() * SPECIAL_NUMBERS.length)] as number;
  if (kind === 1) return Math.floor((rand() - 0.5) * 2e6); // integers, negative too
  if (kind === 2) return (rand() - 0.5) * 2 * 10 ** Math.floor((rand() - 0.5) * 600); // any magnitude
  if (kind === 3) return (rand() - 0.5) * 100; // small fractions
  // Random bits: any double, rejecting NaN and the infinities.
  for (;;) {
    view.setUint32(0, Math.floor(rand() * 4294967296));
    view.setUint32(4, Math.floor(rand() * 4294967296));
    const n = view.getFloat64(0);
    if (Number.isFinite(n)) return n;
  }
}

/** ASCII 2..127: the key rule excludes U+0000 and U+0001. */
export function randomString(rand: () => number): string {
  const length = Math.floor(rand() * 6);
  let out = "";
  for (let i = 0; i < length; i++) {
    // Favor a few characters, so that equal prefixes and ties are common.
    const pool = "aAbB09 ~\u007f\u0002";
    out += rand() < 0.5 ? pool[Math.floor(rand() * pool.length)] : String.fromCharCode(2 + Math.floor(rand() * 126));
  }
  return out;
}

export function randomPart(rand: () => number): KeyPart {
  return rand() < 0.5 ? randomNumber(rand) : randomString(rand);
}

export function randomKey(rand: () => number): Key {
  const kind = rand();
  if (kind < 0.3) return randomNumber(rand);
  if (kind < 0.55) return randomString(rand);
  const length = Math.floor(rand() * 5);
  return Array.from({ length }, () => randomPart(rand));
}

/** A key close to `key`: the neighbour that a sort has to get right. */
export function nearbyKey(rand: () => number, key: Key): Key {
  if (Array.isArray(key)) {
    const copy = [...key];
    const kind = rand();
    if (copy.length > 0 && kind < 0.4) copy[copy.length - 1] = randomPart(rand);
    else if (kind < 0.7) copy.push(randomPart(rand));
    else copy.pop();
    return copy;
  }
  if (typeof key === "number") {
    view.setFloat64(0, key);
    const bits = view.getBigUint64(0);
    view.setBigUint64(0, rand() < 0.5 ? bits + 1n : bits - 1n);
    const next = view.getFloat64(0);
    return Number.isFinite(next) ? next : key;
  }
  return key + (rand() < 0.5 ? "a" : "");
}
