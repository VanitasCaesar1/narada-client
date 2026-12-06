// The hashing worker (a separate tsdown entry, loaded by files.ts): it gets `{ blob }`, reads it in
// 1 MiB chunks and answers `{ hashes }` or `{ error: { name, message } }`.

import { WORKER_CHUNK_BYTES, hashBlob } from "./hash-blob";
import type { Hashes } from "./hash-blob";

export type WorkerReply = { hashes: Hashes } | { error: { name: string; message: string } };

interface WorkerScope {
  onmessage: ((ev: { data: { blob: Blob } }) => void) | null;
  postMessage(reply: WorkerReply): void;
}

const scope = globalThis as unknown as WorkerScope;
scope.onmessage = (ev) => {
  hashBlob(ev.data.blob, WORKER_CHUNK_BYTES).then(
    (hashes) => {
      scope.postMessage({ hashes });
    },
    (err: unknown) => {
      const e = err as { name?: unknown; message?: unknown } | null;
      scope.postMessage({ error: { name: typeof e?.name === "string" ? e.name : "Error", message: typeof e?.message === "string" ? e.message : "hashing failed" } });
    },
  );
};
