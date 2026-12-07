import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FileMissingError } from "@narada/core/adapter";
import type { PickedFile } from "@narada/core/adapter";
import { HASH_CHUNK_BYTES, OUTBOX_DIRECTORY, expoUpload, reactNativeFiles } from "../src/files";
import * as fs from "./mocks/expo-file-system";
import * as legacy from "./mocks/expo-file-system-legacy";

const STORE = "narada1-0123456789abcdef0123456789abcdef";
const OTHER_STORE = "narada1-fedcba9876543210fedcba9876543210";
const outbox = (store: string): string => join(fs.documentsPath, OUTBOX_DIRECTORY, store);

let counter = 0;
/** A file the user picked: in the cache directory, outside the documents directory. */
function picked(name: string, bytes: Uint8Array | string): PickedFile {
  counter += 1;
  const directory = join(fs.root, "cache", String(counter));
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "picked-file");
  writeFileSync(path, bytes);
  return { name, type: "image/jpeg", size: Buffer.byteLength(bytes), uri: `file://${path}` };
}

const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const md5 = (bytes: Uint8Array): string => createHash("md5").update(bytes).digest("hex");

beforeEach(() => {
  fs.reset();
  legacy.uploads.length = 0;
});

function opened() {
  const files = reactNativeFiles({ pause: async () => undefined });
  files.bind(STORE);
  return files;
}

describe("keep", () => {
  it("copies the picked file into narada-outbox/<storage key>/ under the documents directory and returns its relative path", async () => {
    const files = opened();
    const file = picked("holiday.jpg", "image bytes");
    const kept = await files.keep(file, "op1");
    expect(kept).toBe(`${OUTBOX_DIRECTORY}/${STORE}/op1-1.jpg`);
    expect(readFileSync(join(fs.documentsPath, kept as string), "utf8")).toBe("image bytes");
    // The picked file is not touched.
    expect(readFileSync((file.uri as string).slice("file://".length), "utf8")).toBe("image bytes");
  });

  it("names the copies of one send apart, and keeps nothing of the picked name but a plain extension", async () => {
    const files = opened();
    const first = await files.keep(picked("a.png", "1"), "op1");
    const second = await files.keep(picked("a.png", "2"), "op1");
    const third = await files.keep(picked("../../etc/passwd", "3"), "op1");
    const fourth = await files.keep(picked("noextension", "4"), "op1");
    const fifth = await files.keep(picked("archive.tar.gz?x=1", "5"), "op1");
    expect(first).not.toBe(second);
    expect(readdirSync(outbox(STORE)).sort()).toEqual(["op1-1.png", "op1-2.png", "op1-3", "op1-4", "op1-5"].sort());
    expect([third, fourth, fifth]).toEqual([
      `${OUTBOX_DIRECTORY}/${STORE}/op1-3`,
      `${OUTBOX_DIRECTORY}/${STORE}/op1-4`,
      `${OUTBOX_DIRECTORY}/${STORE}/op1-5`,
    ]);
  });

  it("never lets an operation id or a storage key climb out of the directory", async () => {
    const files = reactNativeFiles({ pause: async () => undefined });
    files.bind("../../outside");
    const kept = (await files.keep(picked("a.jpg", "x"), "../op/1")) as string;
    expect(kept.startsWith(`${OUTBOX_DIRECTORY}/______outside/`)).toBe(true);
    expect(existsSync(join(fs.documentsPath, kept))).toBe(true);
    expect(kept.split("/")).toHaveLength(3);
  });

  it("needs a bound store, a uri, and a file that is there", async () => {
    const unbound = reactNativeFiles();
    await expect(unbound.keep(picked("a.jpg", "x"), "op1")).rejects.toThrow(/store is not open/);
    const files = opened();
    await expect(files.keep({ name: "a.jpg", type: "image/jpeg", size: 1 }, "op1")).rejects.toThrow(TypeError);
    await expect(files.keep({ name: "a.jpg", type: "image/jpeg", size: 1, uri: "" }, "op1")).rejects.toThrow(TypeError);
    await expect(files.keep({ name: "a.jpg", type: "image/jpeg", size: 1, uri: `file://${fs.root}/nowhere` }, "op1")).rejects.toBeInstanceOf(FileMissingError);
  });

  it("reports a device without room as ENOSPC, which the core turns into storage_full", async () => {
    const files = opened();
    for (const message of [
      "Failed to copy: No space left on device (ENOSPC)",
      "NSCocoaErrorDomain Code=640 \"The file couldn’t be saved because there isn’t enough space.\"",
      "java.io.IOException: write failed: ENOSPC (No space left on device)",
    ]) {
      fs.control.failNextCopy = new Error(message);
      const error = (await files.keep(picked("a.jpg", "x"), "op1").catch((e: unknown) => e)) as Error & { code?: string };
      expect(error.code, message).toBe("ENOSPC");
      expect(error.cause).toBeInstanceOf(Error);
    }
  });

  it("passes any other copy failure on unchanged, and leaves no file behind", async () => {
    const files = opened();
    const failure = new Error("permission denied");
    fs.control.failNextCopy = failure;
    await expect(files.keep(picked("a.jpg", "x"), "op1")).rejects.toBe(failure);
    expect(existsSync(outbox(STORE)) ? readdirSync(outbox(STORE)) : []).toEqual([]);
  });
});

describe("open", () => {
  it("returns the file:// URI of the copy for the upload", async () => {
    const files = opened();
    const kept = await files.keep(picked("a.jpg", "x"), "op1");
    expect(await files.open(kept)).toBe(`file://${join(fs.documentsPath, kept as string)}`);
  });

  it("rejects with FileMissingError when the copy is gone, and for a path that is not one of ours", async () => {
    const files = opened();
    const kept = (await files.keep(picked("a.jpg", "x"), "op1")) as string;
    await files.remove(kept);
    await expect(files.open(kept)).rejects.toBeInstanceOf(FileMissingError);
    for (const bad of [`${OUTBOX_DIRECTORY}/${STORE}/../../x`, "other/store/file", `${OUTBOX_DIRECTORY}/file`, `${OUTBOX_DIRECTORY}//x`, "", 7, null, { path: "x" }]) {
      await expect(files.open(bad), JSON.stringify(bad)).rejects.toBeInstanceOf(FileMissingError);
    }
  });
});

describe("hash", () => {
  it("returns the SHA-256 and the MD5 of the file", async () => {
    const files = opened();
    const bytes = randomBytes(HASH_CHUNK_BYTES * 2 + 12_345);
    const kept = await files.keep(picked("big.jpg", bytes), "op1");
    expect(await files.hash(kept)).toEqual({ sha256: sha256(bytes), md5: md5(bytes) });
  });

  it("reads 256 KB at a time, yields after each chunk, and closes the file", async () => {
    const pause = vi.fn(async () => undefined);
    const files = reactNativeFiles({ pause });
    files.bind(STORE);
    const bytes = randomBytes(HASH_CHUNK_BYTES * 2 + 1);
    const kept = await files.keep(picked("big.jpg", bytes), "op1");
    await files.hash(kept);
    // Two full chunks, one byte, then the empty read that ends the file.
    expect(fs.control.reads).toEqual([HASH_CHUNK_BYTES, HASH_CHUNK_BYTES, HASH_CHUNK_BYTES, HASH_CHUNK_BYTES]);
    expect(HASH_CHUNK_BYTES).toBe(256 * 1024);
    expect(pause).toHaveBeenCalledTimes(3);
    expect(fs.control.openHandles).toBe(0);
  });

  it("by default yields to the event loop with a timer after each chunk", async () => {
    const files = reactNativeFiles();
    files.bind(STORE);
    const kept = await files.keep(picked("big.jpg", randomBytes(HASH_CHUNK_BYTES + 1)), "op1");
    const timers = vi.spyOn(globalThis, "setTimeout");
    await files.hash(kept);
    expect(timers.mock.calls.filter(([, ms]) => ms === 0).length).toBeGreaterThanOrEqual(2);
    timers.mockRestore();
  });

  it("hashes an empty file and a file of exactly one chunk", async () => {
    const files = opened();
    const empty = await files.keep(picked("empty.jpg", ""), "op1");
    expect(await files.hash(empty)).toEqual({ sha256: sha256(new Uint8Array()), md5: md5(new Uint8Array()) });
    const exact = randomBytes(HASH_CHUNK_BYTES);
    const one = await files.keep(picked("exact.jpg", exact), "op2");
    expect(await files.hash(one)).toEqual({ sha256: sha256(exact), md5: md5(exact) });
  });

  it("closes the file when a read or the yield fails, and passes the failure on", async () => {
    const boom = new Error("read failed");
    const files = reactNativeFiles({
      pause: async () => {
        throw boom;
      },
    });
    files.bind(STORE);
    const kept = await files.keep(picked("a.jpg", "abc"), "op1");
    await expect(files.hash(kept)).rejects.toBe(boom);
    expect(fs.control.openHandles).toBe(0);
  });

  it("rejects with FileMissingError when the copy is gone", async () => {
    const files = opened();
    const kept = await files.keep(picked("a.jpg", "x"), "op1");
    await files.remove(kept);
    await expect(files.hash(kept)).rejects.toBeInstanceOf(FileMissingError);
    await expect(files.hash("not a path")).rejects.toBeInstanceOf(FileMissingError);
  });
});

describe("remove and removeAll", () => {
  it("deletes the copy, twice is fine, and a value that is not a path of ours is ignored", async () => {
    const files = opened();
    const kept = (await files.keep(picked("a.jpg", "x"), "op1")) as string;
    await files.remove(kept);
    expect(existsSync(join(fs.documentsPath, kept))).toBe(false);
    await files.remove(kept);
    await files.remove("../../etc/passwd");
    await files.remove(undefined);
  });

  it("removeAll deletes the directory of one store and leaves another's", async () => {
    const files = opened();
    await files.keep(picked("a.jpg", "x"), "op1");
    files.bind(OTHER_STORE);
    const other = (await files.keep(picked("b.jpg", "y"), "op2")) as string;
    await files.removeAll(STORE);
    expect(existsSync(outbox(STORE))).toBe(false);
    expect(readFileSync(join(fs.documentsPath, other), "utf8")).toBe("y");
    await files.removeAll(STORE); // nothing there: fine
    await files.removeAll(OTHER_STORE);
    expect(existsSync(outbox(OTHER_STORE))).toBe(false);
  });
});

describe("expoUpload", () => {
  const target = {
    url: "https://files.example.com/put/1",
    headers: { "content-type": "image/png", "Content-Length": "3", "content-md5": "abc=", host: "files.example.com" },
  };
  const body = "file:///documents/narada-outbox/store/op1-1.png";
  const last = (): legacy.UploadRecord => legacy.uploads.at(-1) as legacy.UploadRecord;
  const ok = { status: 200, body: "", headers: {} };

  it("PUTs the file as binary content with the signed headers the platform does not set itself, and resolves with the status", async () => {
    const done = expoUpload()(target, body, () => undefined, new AbortController().signal);
    expect(last().url).toBe(target.url);
    expect(last().fileUri).toBe(body);
    expect(last().options).toEqual({
      httpMethod: "PUT",
      uploadType: legacy.FileSystemUploadType.BINARY_CONTENT,
      headers: { "content-type": "image/png", "content-md5": "abc=" },
    });
    last().resolve(ok);
    await expect(done).resolves.toEqual({ status: 200 });
  });

  it("resolves with an error status too: the core decides what it means", async () => {
    const done = expoUpload()(target, body, () => undefined, new AbortController().signal);
    last().resolve({ status: 403, body: "denied", headers: {} });
    await expect(done).resolves.toEqual({ status: 403 });
  });

  it("reports progress as sent and total bytes", async () => {
    const seen: [number, number][] = [];
    const done = expoUpload()(target, body, (sent, total) => void seen.push([sent, total]), new AbortController().signal);
    last().progress({ totalBytesSent: 10, totalBytesExpectedToSend: 40 });
    last().progress({ totalBytesSent: 40, totalBytesExpectedToSend: 40 });
    last().resolve(ok);
    await done;
    expect(seen).toEqual([
      [10, 40],
      [40, 40],
    ]);
  });

  it("rejects when the transfer fails", async () => {
    const failure = new Error("network lost");
    const done = expoUpload()(target, body, () => undefined, new AbortController().signal);
    last().reject(failure);
    await expect(done).rejects.toBe(failure);
  });

  it("cancels the task and rejects with an AbortError when the signal aborts", async () => {
    const controller = new AbortController();
    const done = expoUpload()(target, body, () => undefined, controller.signal);
    controller.abort();
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
    expect(last().cancelled).toBe(true);
  });

  it("an abort that arrives as a failure of the task is still an AbortError", async () => {
    const controller = new AbortController();
    const done = expoUpload()(target, body, () => undefined, controller.signal);
    controller.abort();
    last().reject(new Error("the task was cancelled"));
    await expect(done).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not start when the signal has already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(expoUpload()(target, body, () => undefined, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(legacy.uploads).toHaveLength(0);
  });

  it("stops listening to the signal once the upload is over", async () => {
    const controller = new AbortController();
    const done = expoUpload()(target, body, () => undefined, controller.signal);
    last().resolve(ok);
    await done;
    controller.abort();
    expect(last().cancelled).toBe(false);
  });

  it("a task that ends with nothing and no abort is an error", async () => {
    const done = expoUpload()(target, body, () => undefined, new AbortController().signal);
    last().resolve(undefined);
    await expect(done).rejects.toThrow(/without a response/);
  });

  it("refuses a body that is not a file URI", async () => {
    await expect(expoUpload()(target, new Blob(["x"]), () => undefined, new AbortController().signal)).rejects.toThrow(TypeError);
  });
});
