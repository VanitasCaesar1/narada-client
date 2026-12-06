// The order-preserving key encoding the SQL adapters share (see the design, "Store schema").
//
// A key and an index column are stored as a type-tagged string whose binary order matches
// IndexedDB key order: numbers, then strings, then arrays.
//
//   number  "1" + 16 lowercase hex digits of the IEEE-754 bits, with the sign bit flipped for a
//           non-negative number and every bit flipped for a negative one (-0 is stored as 0)
//   string  "3" + the string
//   array   "5" + the encoded parts joined by "\u0001"
//
// Columns use COLLATE BINARY. Strings in keys are ASCII without U+0000 and U+0001, which is what
// makes the separator safe and keeps byte order equal to code unit order.

import { isValidKey, normalizeKey } from "./types";
import type { Key, KeyPart } from "./types";

const SEPARATOR = "\u0001";
const SIGN_BIT = 0x8000_0000_0000_0000n;
const ALL_BITS = 0xffff_ffff_ffff_ffffn;

const view = new DataView(new ArrayBuffer(8));

function encodeNumber(n: number): string {
  view.setFloat64(0, n === 0 ? 0 : n);
  const bits = view.getBigUint64(0);
  const ordered = (bits & SIGN_BIT) === 0n ? bits | SIGN_BIT : ~bits & ALL_BITS;
  return "1" + ordered.toString(16).padStart(16, "0");
}

function decodeNumber(text: string): number {
  if (!/^[0-9a-f]{16}$/.test(text)) throw new RangeError("invalid encoded number");
  const ordered = BigInt("0x" + text);
  const bits = (ordered & SIGN_BIT) !== 0n ? ordered & ~SIGN_BIT & ALL_BITS : ~ordered & ALL_BITS;
  view.setBigUint64(0, bits);
  return view.getFloat64(0);
}

function encodePart(part: KeyPart): string {
  return typeof part === "number" ? encodeNumber(part) : "3" + part;
}

function decodePart(text: string): KeyPart {
  if (text.startsWith("1")) return decodeNumber(text.slice(1));
  if (text.startsWith("3")) return text.slice(1);
  throw new RangeError("invalid encoded key part");
}

/** Encodes a valid key. Throws on anything else. */
export function encodeKey(key: Key): string {
  if (!isValidKey(key)) throw new TypeError("not a valid key");
  const normalized = normalizeKey(key);
  if (Array.isArray(normalized)) return "5" + normalized.map(encodePart).join(SEPARATOR);
  return encodePart(normalized);
}

/** The inverse of `encodeKey`. */
export function decodeKey(text: string): Key {
  if (text.startsWith("5")) {
    const body = text.slice(1);
    return body === "" ? [] : body.split(SEPARATOR).map(decodePart);
  }
  return decodePart(text);
}

/**
 * The column value for an index value: the encoded key, or null when the value is missing, null or
 * not a valid key, so that the row is left out of that index (SQL range queries exclude NULL).
 */
export function encodeIndexValue(value: unknown): string | null {
  return isValidKey(value) ? encodeKey(value) : null;
}
