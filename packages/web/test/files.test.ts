import { describe, expect, it } from "vitest";
import { FileMissingError, FILE_MISSING, Md5, Sha256, STORE_SCHEMA } from "@narada/core/adapter";
import type { PickedFile } from "@narada/core/adapter";
import { webFiles } from "../src/files";
import type { WorkerLike } from "../src/files";
import { MAIN_CHUNK_BYTES, WORKER_CHUNK_BYTES, hashBlob } from "../src/hash-blob";
import { deleteStore, openDexieStore } from "../src/store";
import { webAdapter } from "../src/index";

const hex = (algo: { update(b: Uint8Array): void; digestHex(): string }, text: string): string => {
  algo.update(new TextEncoder().encode(text));
  return algo.digestHex();
};
const sha = (text: string): string => hex(new Sha256(), text);
const md5 = (text: string): string => hex(new Md5(), text);

const picked = (blob: Blob, name = "a.txt"): PickedFile => ({ blob, name, type: blob.type, size: blob.size }) as unknown as PickedFile;

/** A blob that records the slices read from it. */
function spyBlob(size: number): { blob: Blob; slices: [number, number][] } {
  const real = new Blob([new Uint8Array(size).fill(7)]);
  const slices: [number, number][] = [];
  const blob = Object.create(real, {
    size: { value: real.size },
    slice: {
      value: (start: number, end: number) => {
        slices.push([start, end]);
        return real.slice(start, end);
      },
    },
  }) as Blob;
  return { blob, slices };
}

describe("hashBlob", () => {
  it("hashes the whole content, over any chunking", async () => {
    const blob = new Blob(["hello ", "world"]);
    const want = { sha256: sha("hello world"), md5: md5("hello world") };
    expect(await hashBlob(blob, 4)).toEqual(want);
    expect(await hashBlob(blob, 1024)).toEqual(want);
  });

  it("hashes an empty blob", async () => {
    expect(await hashBlob(new Blob([]), 16)).toEqual({ sha256: sha(""), md5: md5("") });
  });

  it("reads in chunks of the given size and pauses after each", async () => {
    const { blob, slices } = spyBlob(10);
    let pauses = 0;
    await hashBlob(blob, 4, () => {
      pauses += 1;
      return Promise.resolve();
    });
    expect(slices).toEqual([[0, 4], [4, 8], [8, 12]]);
    expect(pauses).toBe(3);
  });

  it("the worker reads 1 MiB at a time and the main thread 256 KiB", () => {
    expect(WORKER_CHUNK_BYTES).toBe(1024 * 1024);
    expect(MAIN_CHUNK_BYTES).toBe(256 * 1024);
  });
});

describe("webFiles", () => {
  it("keeps the picked Blob itself, and opens it for the upload", async () => {
    const files = webFiles(() => {
      throw new Error("no worker");
    });
    const blob = new Blob(["abc"]);
    const kept = await files.keep(picked(blob), "op1");
    expect(kept).toBe(blob);
    expect(await files.open(kept)).toBe(blob);
    await expect(files.remove(kept)).resolves.toBeUndefined();
  });

  it("refuses a picked file that is not a Blob", async () => {
    const files = webFiles();
    await expect(files.keep(picked({} as Blob), "op1")).rejects.toThrow(TypeError);
  });

  it("a kept value that is not a Blob is a missing file, to open and to hash", async () => {
    const files = webFiles();
    for (const run of [() => files.open({}), () => files.hash({})]) {
      const err = await run().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(FileMissingError);
      expect((err as FileMissingError).code).toBe(FILE_MISSING);
    }
  });

  it("hashes in the worker and ends it", async () => {
    const worker = new FakeWorker((w) => w.reply({ hashes: { sha256: "s", md5: "m" } }));
    const files = webFiles(() => worker);
    expect(await files.hash(new Blob(["x"]))).toEqual({ sha256: "s", md5: "m" });
    expect(worker.terminated).toBe(true);
    expect(worker.received).toHaveLength(1);
  });

  it("falls back to the main thread when the worker cannot be created", async () => {
    const files = webFiles(() => {
      throw new Error("blocked by a content security policy");
    });
    expect(await files.hash(new Blob(["hello"]))).toEqual({ sha256: sha("hello"), md5: md5("hello") });
  });

  it("falls back to the main thread when the worker fails to load", async () => {
    const worker = new FakeWorker((w) => w.fail());
    const files = webFiles(() => worker);
    expect(await files.hash(new Blob(["hello"]))).toEqual({ sha256: sha("hello"), md5: md5("hello") });
    expect(worker.terminated).toBe(true);
  });

  it("a read error the worker reports is the answer, not a reason to hash again on the main thread", async () => {
    const worker = new FakeWorker((w) => w.reply({ error: { name: "NotReadableError", message: "disk" } }));
    const { blob, slices } = spyBlob(10);
    const err = await webFiles(() => worker).hash(blob).catch((e: unknown) => e);
    expect((err as Error).name).toBe("NotReadableError");
    expect(slices).toEqual([]);
  });

  it("a NotFoundError from the worker is a missing file", async () => {
    const worker = new FakeWorker((w) => w.reply({ error: { name: "NotFoundError", message: "gone" } }));
    await expect(webFiles(() => worker).hash(new Blob(["x"]))).rejects.toBeInstanceOf(FileMissingError);
  });

  it("a NotFoundError on the main thread is a missing file", async () => {
    const gone = Object.create(new Blob(["x"]), {
      size: { value: 1 },
      slice: { value: () => ({ arrayBuffer: () => Promise.reject(Object.assign(new Error("gone"), { name: "NotFoundError" })) }) },
    }) as Blob;
    const files = webFiles(() => {
      throw new Error("no worker");
    });
    // Object.create does not make an `instanceof Blob`... it does: the prototype chain holds Blob.prototype.
    await expect(files.hash(gone)).rejects.toBeInstanceOf(FileMissingError);
  });

  it("another main-thread read error passes through as it is", async () => {
    const bad = Object.create(new Blob(["x"]), {
      size: { value: 1 },
      slice: { value: () => ({ arrayBuffer: () => Promise.reject(Object.assign(new Error("denied"), { name: "NotReadableError" })) }) },
    }) as Blob;
    const files = webFiles(() => {
      throw new Error("no worker");
    });
    const err = await files.hash(bad).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(FileMissingError);
    expect((err as Error).name).toBe("NotReadableError");
  });

  it("the main-thread fallback yields to the browser between chunks", async () => {
    const instant = Object.create(new Blob([]), {
      size: { value: MAIN_CHUNK_BYTES * 2 },
      slice: { value: (a: number, b: number) => ({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(b - a)) }) },
    }) as Blob;
    const order: string[] = [];
    setTimeout(() => order.push("timer"), 0);
    await webFiles(() => {
      throw new Error("no worker");
    })
      .hash(instant)
      .then(() => order.push("hashed"));
    expect(order).toEqual(["timer", "hashed"]);
  });

  it("the main-thread fallback reads 256 KiB at a time", async () => {
    const { blob, slices } = spyBlob(MAIN_CHUNK_BYTES * 2 + 1);
    await webFiles(() => {
      throw new Error("no worker");
    }).hash(blob);
    expect(slices).toEqual([
      [0, MAIN_CHUNK_BYTES],
      [MAIN_CHUNK_BYTES, MAIN_CHUNK_BYTES * 2],
      [MAIN_CHUNK_BYTES * 2, MAIN_CHUNK_BYTES * 3],
    ]);
  });
});

class FakeWorker implements WorkerLike {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  terminated = false;
  readonly received: { blob: Blob }[] = [];
  private readonly behave: (w: FakeWorker, data: { blob: Blob }) => void;

  constructor(behave: (w: FakeWorker, data: { blob: Blob }) => void) {
    this.behave = behave;
  }

  postMessage(data: { blob: Blob }): void {
    this.received.push(data);
    queueMicrotask(() => {
      this.behave(this, data);
    });
  }

  reply(data: unknown): void {
    this.onmessage?.({ data });
  }

  fail(): void {
    this.onerror?.({ message: "failed to load" });
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe("the store holds the kept files", () => {
  it("deleteStore removes the Blobs of outbox_files with the rest", async () => {
    const name = `web-files-${Date.now().toString(36)}`;
    const store = await openDexieStore(name, STORE_SCHEMA);
    await store.write(["outbox_files"], (tx) => tx.put("outbox_files", { file_id: "file1", op_id: "op1", blob: new Blob(["secret"]) }));
    store.close();
    await deleteStore(name);
    const again = await openDexieStore(name, STORE_SCHEMA);
    expect(await again.read(["outbox_files"], (tx) => tx.count("outbox_files"))).toBe(0);
    again.close();
    await deleteStore(name);
  });
});

describe("webAdapter", () => {
  it("is a web adapter with tabs, files and upload", () => {
    const adapter = webAdapter();
    expect(adapter.platform).toBe("web");
    expect(adapter.name).toBe("web");
    expect(webAdapter({ name: "mine" }).name).toBe("mine");
    expect(typeof adapter.upload).toBe("function");
    expect(typeof adapter.files.hash).toBe("function");
    expect(typeof adapter.tabs?.runAsLeader).toBe("function");
  });

  it("looks fetch up when it is called", async () => {
    const adapter = webAdapter();
    const original = globalThis.fetch;
    try {
      globalThis.fetch = (() => Promise.resolve(new Response("replaced"))) as typeof fetch;
      expect(await (await adapter.fetch("http://example.com/")).text()).toBe("replaced");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("makes a version 4 uuid, also without crypto.randomUUID", () => {
    const adapter = webAdapter();
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(adapter.randomUUID()).toMatch(uuid);
    const crypto = globalThis.crypto;
    const original = crypto.randomUUID;
    try {
      Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
      const made = new Set(Array.from({ length: 20 }, () => adapter.randomUUID()));
      expect(made.size).toBe(20);
      for (const id of made) expect(id).toMatch(uuid);
    } finally {
      Object.defineProperty(crypto, "randomUUID", { value: original, configurable: true, writable: true });
    }
  });
});
