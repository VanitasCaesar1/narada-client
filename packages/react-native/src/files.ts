// `FileAccess` and `upload` for React Native (see the design, "Runtime adapter interface", "Other
// adapter fields" and "Outbox": "Attachments").
//
// `keep` copies the picked file into the app's documents directory, which neither iOS nor Android
// purges, under `narada-outbox/<storage key>/`, and returns its path relative to that directory. The
// path is relative on purpose: iOS can move an app's data container (a restore, an OS update), so an
// absolute `file://` URI stored in the outbox would not survive. Everything else resolves the path
// against `Paths.document` when it is used. A directory per storage key lets `deleteStore` (logout)
// delete exactly one user's files. `remove` deletes the copy when its send is over.
//
// `hash` takes MD5 from `expo-file-system/legacy` (`getInfoAsync(uri, { md5: true })`, computed
// natively) and computes SHA-256 in JavaScript with the core's incremental hash, 256 KB at a time
// with a yield after each chunk, so one stretch of work stays short whatever the file's size.
//
// `upload` PUTs the file with `createUploadTask` from `expo-file-system/legacy`.

import { Directory, File, FileMode, Paths } from "expo-file-system";
import { FileSystemUploadType, createUploadTask, getInfoAsync } from "expo-file-system/legacy";
import { FileMissingError, Sha256 } from "@narada/core/adapter";
import type { FileAccess, KeptFile, PickedFile, RuntimeAdapter, UploadBody } from "@narada/core/adapter";

/** The directory under `Paths.document` that holds every kept file. */
export const OUTBOX_DIRECTORY = "narada-outbox";
/** SHA-256 reads this much at a time. */
export const HASH_CHUNK_BYTES = 256 * 1024;

const NOOP = (): void => undefined;
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The storage key of a store names a directory: keys are `narada1-` and hex, but never let a name climb out. */
function safeSegment(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]/g, "_");
}

export interface ReactNativeFiles extends FileAccess {
  /** Gives the storage key; files are kept under `narada-outbox/<key>/`. `openStore` calls it. */
  bind(storeName: string): void;
  /** Deletes every file kept for the store `storeName`. */
  removeAll(storeName: string): Promise<void>;
}

export interface ReactNativeFilesOptions {
  /** Runs after each hashed chunk (default: a `setTimeout` of 0, which lets a frame draw). */
  pause?: () => Promise<void>;
}

/** A failed copy for lack of space is the one failure the core reports as `storage_full`: it looks for `ENOSPC`. */
function asCopyError(err: unknown): unknown {
  const text = err instanceof Error ? `${err.message} ${(err as { code?: unknown }).code ?? ""}` : String(err);
  // Android: "No space left on device (ENOSPC)". iOS: NSCocoaErrorDomain 640, "there isn't enough space".
  if (/ENOSPC|no space left|not enough space|isn.t enough space|Code=640|out of space|disk full/i.test(text)) {
    return Object.assign(new Error("the device has no room to keep the file", { cause: err }), { code: "ENOSPC" });
  }
  return err;
}

export function reactNativeFiles(options: ReactNativeFilesOptions = {}): ReactNativeFiles {
  const pause = options.pause ?? yieldToEventLoop;
  let store: string | undefined;
  let counter = 0;

  const directoryOf = (name: string): Directory => new Directory(Paths.document, OUTBOX_DIRECTORY, safeSegment(name));

  /** The file a kept path points to; throws for a path this adapter did not make. */
  function resolve(kept: KeptFile): File {
    if (typeof kept === "string") {
      const parts = kept.split("/");
      if (parts.length === 3 && parts[0] === OUTBOX_DIRECTORY && parts.every((p) => p !== "" && p !== "." && p !== "..")) {
        return new File(Paths.document, ...parts);
      }
    }
    throw new FileMissingError("the kept file is not a path in the outbox directory");
  }

  function existing(kept: KeptFile): File {
    const file = resolve(kept);
    if (!file.exists) throw new FileMissingError();
    return file;
  }

  return {
    bind(storeName: string): void {
      store = storeName;
    },

    async removeAll(storeName: string): Promise<void> {
      const directory = directoryOf(storeName);
      if (directory.exists) directory.delete();
    },

    async keep(file: PickedFile, opId: string): Promise<KeptFile> {
      if (typeof file.uri !== "string" || file.uri === "") throw new TypeError("a picked file needs a uri on React Native");
      if (store === undefined) throw new Error("the store is not open, so there is no place to keep the file");
      const source = new File(file.uri);
      if (!source.exists) throw new FileMissingError("the picked file cannot be read");
      const directory = directoryOf(store);
      directory.create({ intermediates: true, idempotent: true });
      // The extension keeps the type visible to anything that sniffs it; the name is otherwise ours.
      const extension = /\.[A-Za-z0-9]{1,8}$/.exec(file.name)?.[0] ?? "";
      counter += 1;
      const name = `${safeSegment(opId)}-${counter}${extension}`;
      const copy = new File(directory, name);
      try {
        await source.copy(copy);
        if (copy.size !== source.size) throw new Error("the copy of the picked file is incomplete");
      } catch (err) {
        try {
          if (copy.exists) copy.delete();
        } catch {
          // a partial copy that cannot be deleted is removed with the store
        }
        throw asCopyError(err);
      }
      return `${OUTBOX_DIRECTORY}/${safeSegment(store)}/${name}`;
    },

    async open(kept: KeptFile): Promise<UploadBody> {
      return existing(kept).uri;
    },

    async hash(kept: KeptFile): Promise<{ sha256: string; md5: string }> {
      const file = existing(kept);
      const info = await getInfoAsync(file.uri, { md5: true });
      if (!info.exists) throw new FileMissingError();
      if (typeof info.md5 !== "string") throw new Error("the file system gave no MD5 for the file");
      const sha = new Sha256();
      const handle = file.open(FileMode.ReadOnly);
      try {
        for (;;) {
          const chunk = await handle.readBytes(HASH_CHUNK_BYTES);
          if (chunk.length === 0) break;
          sha.update(chunk);
          await pause();
        }
      } finally {
        handle.close();
      }
      return { sha256: sha.digestHex(), md5: info.md5 };
    },

    async remove(kept: KeptFile): Promise<void> {
      let file: File;
      try {
        file = resolve(kept);
      } catch {
        return; // not a path of ours: nothing of ours to delete
      }
      if (file.exists) file.delete();
    },
  };
}

// ── Uploads ───────────────────────────────────────────────────────────────────────────────────

/** Headers the platform's HTTP stack sets itself from the file. The presigned URL signs the same length. */
const OWN_HEADERS: ReadonlySet<string> = new Set(["content-length", "host", "connection", "transfer-encoding"]);

function abortError(): Error {
  return Object.assign(new Error("the upload was cancelled"), { name: "AbortError" });
}

/**
 * `adapter.upload`: a PUT of the kept file (the `file://` URI that `open` returns) to the presigned URL.
 * Resolves with the HTTP status whatever it is; the core decides what a 403 or a 5xx means. Rejects
 * when the transfer fails, and with an `AbortError` when `signal` aborts.
 */
export function expoUpload(): RuntimeAdapter["upload"] {
  return (target, body, onProgress, signal) =>
    new Promise((resolve, reject) => {
      if (typeof body !== "string") {
        reject(new TypeError("an upload body on React Native is a file URI"));
        return;
      }
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(target.headers)) {
        if (!OWN_HEADERS.has(name.toLowerCase())) headers[name] = value;
      }
      const task = createUploadTask(
        target.url,
        body,
        { httpMethod: "PUT", uploadType: FileSystemUploadType.BINARY_CONTENT, headers },
        (progress) => {
          onProgress(progress.totalBytesSent, progress.totalBytesExpectedToSend);
        },
      );
      const onAbort = (): void => {
        task.cancelAsync().catch(NOOP);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const end = (settle: () => void): void => {
        signal.removeEventListener("abort", onAbort);
        settle();
      };
      task.uploadAsync().then(
        (result) => {
          // A cancelled task resolves with nothing.
          if (result === undefined || result === null) end(() => reject(signal.aborted ? abortError() : new Error("the upload ended without a response")));
          else end(() => resolve({ status: result.status }));
        },
        (err: unknown) => {
          end(() => reject(signal.aborted ? abortError() : err));
        },
      );
    });
}
