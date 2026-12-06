// A fake `FileAccess` and a fake `adapter.upload` for the upload tests.

import { FileMissingError } from "../../src/adapter";
import type { FileAccess, KeptFile, PickedFile, RuntimeAdapter, UploadBody } from "../../src/adapter";

export interface Kept {
  id: string;
  name: string;
}

export interface FakeFiles extends FileAccess {
  /** The copies that are kept now, by id. */
  readonly stored: Map<string, PickedFile>;
  keepCalls: { name: string; opId: string }[];
  hashCalls: string[];
  removeCalls: string[];
  /** Makes the next `keep` calls fail with this error (a function is called per call; throwing means failing). */
  failKeep?: (file: PickedFile, index: number) => Error | undefined;
  failRemove?: boolean;
  /** Makes the copy unreadable, as if the app's data was cleared (`FileMissingError`). */
  lose(name: string): void;
  /** Makes reads of the copy fail with an ordinary error (a busy disk, a permission). */
  jam(name: string): void;
}

export function fakeFiles(): FakeFiles {
  const stored = new Map<string, PickedFile>();
  const lost = new Set<string>();
  const jammed = new Set<string>();
  let n = 0;
  const files: FakeFiles = {
    stored,
    keepCalls: [],
    hashCalls: [],
    removeCalls: [],
    keep(file, opId) {
      const failure = files.failKeep?.(file, files.keepCalls.length);
      files.keepCalls.push({ name: file.name, opId });
      if (failure !== undefined) return Promise.reject(failure);
      const id = `kept${++n}`;
      stored.set(id, file);
      return Promise.resolve({ id, name: file.name } satisfies Kept);
    },
    open(kept: KeptFile) {
      const { id, name } = kept as Kept;
      if (!stored.has(id) || lost.has(name)) return Promise.reject(new FileMissingError());
      if (jammed.has(name)) return Promise.reject(new Error("busy"));
      return Promise.resolve({ id } as UploadBody);
    },
    hash(kept: KeptFile) {
      const { id, name } = kept as Kept;
      files.hashCalls.push(name);
      if (!stored.has(id) || lost.has(name)) return Promise.reject(new FileMissingError());
      if (jammed.has(name)) return Promise.reject(new Error("busy"));
      return Promise.resolve({ sha256: `SHA-${name}`, md5: `MD5-${name}` });
    },
    remove(kept: KeptFile) {
      const { id, name } = kept as Kept;
      files.removeCalls.push(name);
      if (files.failRemove === true) return Promise.reject(new Error("busy"));
      stored.delete(id);
      return Promise.resolve();
    },
    lose: (name) => void lost.add(name),
    jam: (name) => void jammed.add(name),
  };
  return files;
}

export interface Put {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  progress: (sent: number, total: number) => void;
  finish: (status: number) => void;
  fail: (err: Error) => void;
}

export interface FakeUpload {
  upload: RuntimeAdapter["upload"];
  puts: Put[];
  /** When set, a PUT is answered at once with this status instead of waiting for the test. */
  auto?: (put: Omit<Put, "finish" | "fail">) => number | Error;
}

export function fakeUpload(): FakeUpload {
  const puts: Put[] = [];
  const self: FakeUpload = {
    puts,
    upload: (target, body, progress, signal) =>
      new Promise<{ status: number }>((resolve, reject) => {
        const put: Put = { url: target.url, headers: target.headers, body, signal, progress, finish: (status) => resolve({ status }), fail: reject };
        puts.push(put);
        // A real adapter stops the transfer and rejects when the signal aborts.
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        const answer = self.auto?.(put);
        if (answer instanceof Error) reject(answer);
        else if (answer !== undefined) resolve({ status: answer });
      }),
  };
  return self;
}

export const file = (name: string, over: Partial<PickedFile> = {}): PickedFile => ({ name, type: "Image/PNG; charset=binary", size: 10, uri: `file:///${name}`, ...over });
