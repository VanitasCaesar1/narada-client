import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Md5 } from "../src/md5";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const reference = (data: Uint8Array): string => createHash("md5").update(data).digest("hex");

function pattern(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let x = seed;
  for (let i = 0; i < length; i++) {
    x = (Math.imul(x, 1103515245) + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

describe("Md5", () => {
  it("matches the RFC 1321 vectors", () => {
    const md5 = (text: string): string => new Md5().update(bytes(text)).digestHex();
    expect(md5("")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(md5("a")).toBe("0cc175b9c0f1b6a831c399e269772661");
    expect(md5("abc")).toBe("900150983cd24fb0d6963f7d28e17f72");
    expect(md5("message digest")).toBe("f96b697d7cb7938d525a2f31aaf161d0");
    expect(md5("12345678901234567890123456789012345678901234567890123456789012345678901234567890")).toBe(
      "57edf4a22be3c955ac49da2e2107b67a",
    );
  });

  it("hashes one million 'a' in chunks of any size", () => {
    const expected = "7707d6ae4e027c70eea2a935c2296f21";
    const all = new Uint8Array(1_000_000).fill(0x61);
    expect(new Md5().update(all).digestHex()).toBe(expected);
    const hash = new Md5();
    for (let i = 0; i < all.length; i += 997) hash.update(all.subarray(i, i + 997));
    expect(hash.digestHex()).toBe(expected);
  });

  it("agrees with node:crypto around the block and padding boundaries", () => {
    for (const length of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 1000]) {
      const data = pattern(length, length + 3);
      expect(new Md5().update(data).digestHex(), `length ${length}`).toBe(reference(data));
    }
  });

  it("gives the same digest however the input is split", () => {
    for (const length of [55, 56, 63, 64, 65, 200]) {
      const data = pattern(length, 9);
      for (let cut = 0; cut <= length; cut++) {
        const hash = new Md5().update(data.subarray(0, cut)).update(data.subarray(cut));
        expect(hash.digestHex(), `length ${length}, cut ${cut}`).toBe(reference(data));
      }
    }
  });

  it("agrees with node:crypto on random inputs split at random places", () => {
    for (let round = 0; round < 200; round++) {
      const data = new Uint8Array(randomBytes(Math.floor(Math.random() * 600)));
      const hash = new Md5();
      for (let i = 0; i < data.length; ) {
        const step = 1 + Math.floor(Math.random() * 130);
        hash.update(data.subarray(i, i + step));
        i += step;
      }
      expect(hash.digestHex()).toBe(reference(data));
    }
  });

  it("returns the same digest again, and refuses more input after it", () => {
    const hash = new Md5().update(bytes("abc"));
    expect(hash.digestHex()).toBe(hash.digestHex());
    expect(() => hash.update(bytes("d"))).toThrow();
  });
});
