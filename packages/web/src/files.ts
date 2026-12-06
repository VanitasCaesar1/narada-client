// `FileAccess` for the web (see the design, "Runtime adapter interface" and "Outbox": "Attachments").
//
// The kept file is the picked `File` itself, as a Blob: the core stores it in `outbox_files` in the
// same transaction as the send entry (IndexedDB stores Blobs, copying their bytes), so `keep` writes
// nothing and `remove` has nothing to delete: the row is the file. A full disk surfaces as a
// `QuotaExceededError` from that transaction, which the core's actions turn into `storage_full`.
//
// `hash` runs in a Worker. When a Worker cannot be created (no Worker, a content security policy, a
// worker script that fails to load) the same chunked hashing runs on the main thread, in smaller
// chunks with a yield after each.

import { FileMissingError } from "@narada/core/adapter";
import type { FileAccess, KeptFile, PickedFile, UploadBody } from "@narada/core/adapter";
import type { WorkerReply } from "./hash.worker";
import { MAIN_CHUNK_BYTES, hashBlob } from "./hash-blob";
import type { Hashes } from "./hash-blob";

/** The part of `Worker` this module uses. */
export interface WorkerLike {
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  postMessage(data: { blob: Blob }): void;
  terminate(): void;
}

/** The bundler (Vite, webpack, esbuild) finds the worker script through this `new URL` pattern. */
function browserWorker(): WorkerLike {
  const WorkerCtor = (globalThis as { Worker?: new (url: URL, options: { type: "module" }) => WorkerLike }).Worker;
  if (WorkerCtor === undefined) throw new Error("this environment has no Worker");
  return new WorkerCtor(new URL("./hash.worker.mjs", import.meta.url), { type: "module" });
}

const yieldToBrowser = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A Blob whose backing data is gone reads as a `NotFoundError`. */
const isGone = (name: unknown): boolean => name === "NotFoundError";

function asBlob(kept: KeptFile): Blob {
  if (!(kept instanceof Blob)) throw new FileMissingError("the kept file is not a Blob");
  return kept;
}

/** Hashes in a worker; rejects when the worker cannot run (the caller then hashes on the main thread). */
function hashInWorker(makeWorker: () => WorkerLike, blob: Blob): Promise<Hashes> {
  return new Promise((resolve, reject) => {
    const worker = makeWorker();
    const done = (settle: () => void): void => {
      worker.terminate();
      settle();
    };
    worker.onmessage = (ev) => {
      const reply = ev.data as WorkerReply;
      if ("hashes" in reply) done(() => resolve(reply.hashes));
      else done(() => reject(Object.assign(new Error(reply.error.message), { name: reply.error.name, fromWorker: true })));
    };
    worker.onerror = (ev) => {
      done(() => reject(ev instanceof Error ? ev : new Error("the hashing worker failed")));
    };
    worker.postMessage({ blob });
  });
}

export function webFiles(makeWorker: () => WorkerLike = browserWorker): FileAccess {
  return {
    keep(file: PickedFile): Promise<KeptFile> {
      if (!(file.blob instanceof Blob)) return Promise.reject(new TypeError("a picked file needs a Blob on the web"));
      return Promise.resolve(file.blob);
    },
    open(kept: KeptFile): Promise<UploadBody> {
      try {
        return Promise.resolve(asBlob(kept));
      } catch (err) {
        return Promise.reject(err);
      }
    },
    async hash(kept: KeptFile): Promise<Hashes> {
      const blob = asBlob(kept);
      try {
        try {
          return await hashInWorker(makeWorker, blob);
        } catch (err) {
          // A read error of the blob is the answer; anything else means the worker did not run.
          if ((err as { fromWorker?: unknown }).fromWorker === true) throw err;
          return await hashBlob(blob, MAIN_CHUNK_BYTES, yieldToBrowser);
        }
      } catch (err) {
        if (isGone((err as { name?: unknown } | null)?.name)) throw new FileMissingError("the kept file cannot be read");
        throw err;
      }
    },
    remove: () => Promise.resolve(),
  };
}
