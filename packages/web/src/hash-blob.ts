// Hashes a Blob in chunks with the core's incremental SHA-256 and MD5, so that neither the memory nor
// one stretch of work grows with the file. The worker (hash.worker.ts) and the main-thread fallback
// (files.ts) both use it.

import { Md5, Sha256 } from "@narada/core/adapter";

/** The worker reads 1 MiB at a time. */
export const WORKER_CHUNK_BYTES = 1024 * 1024;
/** On the main thread a chunk is smaller, so that one stretch of work stays short, and the thread yields after each. */
export const MAIN_CHUNK_BYTES = 256 * 1024;

export interface Hashes {
  sha256: string;
  md5: string;
}

/** Reads `blob` in chunks of `chunk` bytes; `pause` runs after each chunk (the main thread yields there). */
export async function hashBlob(blob: Blob, chunk: number, pause?: () => Promise<void>): Promise<Hashes> {
  const sha = new Sha256();
  const md5 = new Md5();
  for (let at = 0; at < blob.size; at += chunk) {
    const bytes = new Uint8Array(await blob.slice(at, at + chunk).arrayBuffer());
    sha.update(bytes);
    md5.update(bytes);
    await pause?.();
  }
  return { sha256: sha.digestHex(), md5: md5.digestHex() };
}
