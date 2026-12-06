// A small pure-JS incremental MD5 (lowercase hex). Web Crypto has no MD5, and the React Native
// adapter also uses it for chunked file hashing. MD5 is only a checksum here (the server's upload
// verification), never a security measure.

import { BlockHash, wordsToHex } from "./hash";

const SHIFTS: readonly number[] = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

// floor(abs(sin(i + 1)) * 2^32), as in RFC 1321.
const SINES: Uint32Array = (() => {
  const table = new Uint32Array(64);
  for (let i = 0; i < 64; i++) table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000);
  return table;
})();

function rotl(x: number, n: number): number {
  return (x << n) | (x >>> (32 - n));
}

/** Incremental MD5: `new Md5().update(bytes).update(more).digestHex()`. */
export class Md5 extends BlockHash {
  private readonly state: Uint32Array = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476]);
  private readonly m: Uint32Array = new Uint32Array(16);

  constructor() {
    super(true);
  }

  protected compress(block: Uint8Array, offset: number): void {
    const m = this.m;
    const s = this.state;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      m[i] = (block[j]! | (block[j + 1]! << 8) | (block[j + 2]! << 16) | (block[j + 3]! << 24)) >>> 0;
    }
    let a = s[0]!;
    let b = s[1]!;
    let c = s[2]!;
    let d = s[3]!;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (f + a + SINES[i]! + m[g]!) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(sum, SHIFTS[i]!)) >>> 0;
    }
    s[0] = s[0]! + a;
    s[1] = s[1]! + b;
    s[2] = s[2]! + c;
    s[3] = s[3]! + d;
  }

  protected output(): string {
    return wordsToHex(this.state, true);
  }
}
