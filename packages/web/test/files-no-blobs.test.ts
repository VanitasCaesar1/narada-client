// Kept files where IndexedDB refuses Blobs (WebKit in an ephemeral context, such as Safari's private
// browsing): the fake here rejects any Blob in a put the way WebKit does, with an UnknownError.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMissingError, STORE_SCHEMA } from "@narada/core/adapter";
import type { PickedFile, Row } from "@narada/core/adapter";
import { webFiles } from "../src/files";
import type { KeptBytes } from "../src/files";
import { storesBlobs } from "../src/files";
import { deleteStore, openDexieStore } from "../src/store";

const WEBKIT_MESSAGE = "Error preparing Blob/File data to be stored in object store";

const hasBlob = (value: unknown): boolean =>
  value instanceof Blob || (typeof value === "object" && value !== null && Object.values(value).some((v) => v instanceof Blob));

let refuse: (() => void) | undefined;

/** Makes every put and add of a Blob (or of a row holding one) throw what WebKit throws. */
function refuseBlobs(): void {
  const proto = IDBObjectStore.prototype;
  const { put, add } = proto;
  const wrap = (original: typeof put): typeof put =>
    function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (hasBlob(value)) throw new DOMException(WEBKIT_MESSAGE, "UnknownError");
      return original.call(this, value, key);
    };
  proto.put = wrap(put);
  proto.add = wrap(add);
  refuse = () => {
    proto.put = put;
    proto.add = add;
  };
}

beforeEach(refuseBlobs);
afterEach(() => refuse?.());

let counter = 0;
const uniqueName = (): string => `web-files-${Date.now().toString(36)}-${(counter += 1)}`;

const picked = (blob: Blob, name = "photo.png"): PickedFile => ({ blob, name, type: blob.type, size: blob.size }) as unknown as PickedFile;

const bytesOf = async (blob: Blob): Promise<number[]> => [...new Uint8Array(await blob.arrayBuffer())];

const noWorker = (): never => {
  throw new Error("no worker");
};

/** A kept file as the core writes it: a field of an `outbox_files` row, in a transaction. */
async function roundTrip(name: string, kept: unknown): Promise<unknown> {
  const store = await openDexieStore(name, STORE_SCHEMA);
  try {
    await store.write(["outbox_files"], (tx) => tx.put("outbox_files", { file_id: "file1", op_id: "message4", name: "photo.png", type: "image/png", size: 4, kept }));
    const row = await store.read(["outbox_files"], (tx) => tx.get("outbox_files", "file1"));
    return (row as Row | undefined)?.["kept"];
  } finally {
    await store.close();
    await deleteStore(name);
  }
}

describe("a browser that refuses Blobs", () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255, 7]);
  const image = (): Blob => new Blob([png], { type: "image/png" });

  it("the simulation rejects a Blob in a row, as WebKit does", async () => {
    const err = await roundTrip(uniqueName(), image()).catch((e: unknown) => e);
    expect((err as Error).name).toBe("UnknownError");
    expect((err as Error).message).toContain(WEBKIT_MESSAGE);
  });

  it("the probe says no, and leaves no database behind", async () => {
    expect(await storesBlobs()).toBe(false);
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain("narada-blob-probe");
  });

  it("keeps the bytes and the content type, and a Blob with the same bytes and type comes back from the store", async () => {
    const files = webFiles(noWorker);
    const kept = await files.keep(picked(image()), "message4");
    expect(kept).toMatchObject({ kind: "bytes", type: "image/png" });
    expect((kept as KeptBytes).bytes).toBeInstanceOf(ArrayBuffer);

    const stored = await roundTrip(uniqueName(), kept);
    const body = await files.open(stored);
    expect(body).toBeInstanceOf(Blob);
    expect((body as Blob).type).toBe("image/png");
    expect(await bytesOf(body as Blob)).toEqual([...png]);
  });

  it("hashes the bytes that were stored", async () => {
    const files = webFiles(noWorker);
    const stored = await roundTrip(uniqueName(), await files.keep(picked(new Blob(["hello"], { type: "text/plain" })), "message4"));
    const direct = await webFiles(noWorker, () => Promise.resolve(true)).hash(new Blob(["hello"]));
    expect(await files.hash(stored)).toEqual(direct);
  });

  it("keeps a file without a content type, and an empty one", async () => {
    const files = webFiles(noWorker);
    const stored = await roundTrip(uniqueName(), await files.keep(picked(new Blob([png])), "message4"));
    expect(((await files.open(stored)) as Blob).type).toBe("");
    const none = await files.keep(picked(new Blob([])), "message4");
    expect(((await files.open(none)) as Blob).size).toBe(0);
  });

  it("asks the browser once per adapter, not once per file", async () => {
    const probe = vi.fn(() => Promise.resolve(false));
    const files = webFiles(noWorker, probe);
    await Promise.all([files.keep(picked(image()), "message4"), files.keep(picked(image()), "message4")]);
    await files.keep(picked(image()), "message5");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("a read error of the picked file is the answer of keep", async () => {
    const unreadable = Object.create(new Blob(["x"]), {
      arrayBuffer: { value: () => Promise.reject(Object.assign(new Error("denied"), { name: "NotReadableError" })) },
    }) as Blob;
    const err = await webFiles(noWorker, () => Promise.resolve(false)).keep(picked(unreadable), "message4").catch((e: unknown) => e);
    expect((err as Error).name).toBe("NotReadableError");
  });

  it("a stored value that is neither a Blob nor bytes is a missing file", async () => {
    const files = webFiles(noWorker);
    for (const bad of [{ kind: "bytes", type: "image/png" }, { kind: "bytes", bytes: [1, 2], type: "image/png" }, { kind: "path", bytes: new ArrayBuffer(1), type: "" }, null]) {
      await expect(files.open(bad)).rejects.toBeInstanceOf(FileMissingError);
      await expect(files.hash(bad)).rejects.toBeInstanceOf(FileMissingError);
    }
  });
});

describe("a browser that stores Blobs", () => {
  beforeEach(() => refuse?.());

  it("the probe says yes", async () => {
    expect(await storesBlobs()).toBe(true);
  });

  it("keeps the picked Blob itself, and it comes back from the store as a Blob with the same bytes", async () => {
    const files = webFiles(noWorker);
    const blob = new Blob(["abcd"], { type: "image/png" });
    const kept = await files.keep(picked(blob), "message4");
    expect(kept).toBe(blob);

    const stored = await roundTrip(uniqueName(), kept);
    expect(stored).toBeInstanceOf(Blob);
    expect((stored as Blob).type).toBe("image/png");
    expect(await bytesOf(await files.open(stored) as Blob)).toEqual([97, 98, 99, 100]);
  });

  it("opens a row kept as bytes, whichever way this browser keeps new files", async () => {
    const withBlobs = webFiles(noWorker, () => Promise.resolve(true));
    const asBytes = await webFiles(noWorker, () => Promise.resolve(false)).keep(picked(new Blob(["abcd"], { type: "image/png" })), "message4");
    const body = (await withBlobs.open(asBytes)) as Blob;
    expect(body.type).toBe("image/png");
    expect(await bytesOf(body)).toEqual([97, 98, 99, 100]);
  });
});
