// A small pure-JS incremental SHA-256 (lowercase hex). Hermes (React Native's JavaScript engine) and
// NitroUI have no `crypto.subtle`, so the core brings its own. `md5.ts` shares the block buffering.

/**
 * Buffers input into 64-byte blocks and pads the end. SHA-256 and MD5 differ only in the
 * compression function, the byte order of the length and the output.
 */
export abstract class BlockHash {
  private readonly buffer: Uint8Array = new Uint8Array(64);
  private filled: number = 0;
  private total: number = 0;
  private hex: string | undefined;
  private readonly lengthLittleEndian: boolean;

  constructor(lengthLittleEndian: boolean) {
    this.lengthLittleEndian = lengthLittleEndian;
  }

  /** Processes the 64 bytes of `block` starting at `offset`. */
  protected abstract compress(block: Uint8Array, offset: number): void;
  /** The digest as lowercase hex, once the padding has been processed. */
  protected abstract output(): string;

  update(data: Uint8Array): this {
    if (this.hex !== undefined) throw new Error("the hash is already finished");
    this.total += data.length;
    let i = 0;
    if (this.filled > 0) {
      const take = Math.min(64 - this.filled, data.length);
      this.buffer.set(data.subarray(0, take), this.filled);
      this.filled += take;
      i = take;
      if (this.filled < 64) return this;
      this.compress(this.buffer, 0);
      this.filled = 0;
    }
    for (; i + 64 <= data.length; i += 64) this.compress(data, i);
    if (i < data.length) {
      this.buffer.set(data.subarray(i), 0);
      this.filled = data.length - i;
    }
    return this;
  }

  /** Finishes the hash. Calling it again returns the same digest; `update` then throws. */
  digestHex(): string {
    if (this.hex === undefined) {
      const total = this.total;
      const padding = (this.filled < 56 ? 56 : 120) - this.filled;
      const tail = new Uint8Array(padding + 8);
      tail[0] = 0x80;
      // The length in bits, as two 32-bit halves (a byte count stays below 2^53).
      const high = Math.floor(total / 0x20000000);
      const low = ((total % 0x20000000) * 8) >>> 0;
      const view = new DataView(tail.buffer);
      if (this.lengthLittleEndian) {
        view.setUint32(padding, low, true);
        view.setUint32(padding + 4, high, true);
      } else {
        view.setUint32(padding, high, false);
        view.setUint32(padding + 4, low, false);
      }
      this.update(tail);
      this.hex = this.output();
    }
    return this.hex;
  }
}

/** Lowercase hex of 32-bit words, each written big-endian (SHA) or little-endian (MD5). */
export function wordsToHex(words: Uint32Array, littleEndian: boolean): string {
  let out = "";
  for (const word of words) {
    for (let i = 0; i < 4; i++) {
      const shift = littleEndian ? i * 8 : 24 - i * 8;
      out += ((word >>> shift) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return out;
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Incremental SHA-256: `new Sha256().update(bytes).update(more).digestHex()`. */
export class Sha256 extends BlockHash {
  private readonly state: Uint32Array = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  private readonly w: Uint32Array = new Uint32Array(64);

  constructor() {
    super(false);
  }

  protected compress(block: Uint8Array, offset: number): void {
    const w = this.w;
    const h = this.state;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] = ((block[j]! << 24) | (block[j + 1]! << 16) | (block[j + 2]! << 8) | block[j + 3]!) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15]!;
      const y = w[i - 2]!;
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + s1 + ch + K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = h[0]! + a;
    h[1] = h[1]! + b;
    h[2] = h[2]! + c;
    h[3] = h[3]! + d;
    h[4] = h[4]! + e;
    h[5] = h[5]! + f;
    h[6] = h[6]! + g;
    h[7] = h[7]! + hh;
  }

  protected output(): string {
    return wordsToHex(this.state, false);
  }
}

/** UTF-8 bytes of a string. A lone surrogate becomes U+FFFD, as `TextEncoder` does. */
export function utf8Encode(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (next - 0xdc00);
        i++;
      } else {
        c = 0xfffd;
      }
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      c = 0xfffd;
    }
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c < 0x10000) {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return Uint8Array.from(bytes);
}

/** The SHA-256 of the UTF-8 bytes of `text`, as lowercase hex. */
export function sha256Hex(text: string): string {
  return new Sha256().update(utf8Encode(text)).digestHex();
}
