import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Sha256, sha256Hex, utf8Encode } from "../src/hash";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const reference = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** A repeatable byte sequence, so a failing length can be reproduced. */
function pattern(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

describe("Sha256", () => {
  it("matches the FIPS 180 vectors", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256Hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq")).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
  });

  it("hashes one million 'a' in chunks of any size", () => {
    const expected = "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0";
    const all = new Uint8Array(1_000_000).fill(0x61);
    expect(new Sha256().update(all).digestHex()).toBe(expected);
    const hash = new Sha256();
    for (let i = 0; i < all.length; i += 997) hash.update(all.subarray(i, i + 997));
    expect(hash.digestHex()).toBe(expected);
  });

  it("agrees with node:crypto around the block and padding boundaries", () => {
    for (const length of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 1000]) {
      const data = pattern(length, length + 1);
      expect(new Sha256().update(data).digestHex(), `length ${length}`).toBe(reference(data));
    }
  });

  it("gives the same digest however the input is split", () => {
    for (const length of [55, 56, 63, 64, 65, 200]) {
      const data = pattern(length, 7);
      for (let cut = 0; cut <= length; cut++) {
        const hash = new Sha256().update(data.subarray(0, cut)).update(data.subarray(cut));
        expect(hash.digestHex(), `length ${length}, cut ${cut}`).toBe(reference(data));
      }
    }
  });

  it("agrees with node:crypto on random inputs split at random places", () => {
    for (let round = 0; round < 200; round++) {
      const data = new Uint8Array(randomBytes(Math.floor(Math.random() * 600)));
      const hash = new Sha256();
      for (let i = 0; i < data.length; ) {
        const step = 1 + Math.floor(Math.random() * 130);
        hash.update(data.subarray(i, i + step));
        i += step;
      }
      expect(hash.digestHex()).toBe(reference(data));
    }
  });

  it("returns the same digest again, and refuses more input after it", () => {
    const hash = new Sha256().update(bytes("abc"));
    const first = hash.digestHex();
    expect(hash.digestHex()).toBe(first);
    expect(() => hash.update(bytes("d"))).toThrow();
  });
});

describe("utf8Encode", () => {
  it("matches TextEncoder, including characters outside the BMP", () => {
    for (const text of ["", "plain", "größe", "日本語", "emoji 😀 pair", "a\u0000b"]) {
      expect(Array.from(utf8Encode(text))).toEqual(Array.from(bytes(text)));
    }
  });

  it("turns a lone surrogate into U+FFFD like TextEncoder", () => {
    for (const text of ["\ud800", "x\udc00y", "\ud83dx"]) {
      expect(Array.from(utf8Encode(text))).toEqual(Array.from(bytes(text)));
    }
  });
});
