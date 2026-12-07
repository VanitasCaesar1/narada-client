// A Node stand-in for the part of `expo-file-system/legacy` the adapter uses: `getInfoAsync` with
// `md5`, and `createUploadTask`, whose uploads a test settles by hand.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

export const FileSystemUploadType = { BINARY_CONTENT: 0, MULTIPART: 1 } as const;

const pathOf = (uri: string): string => (uri.startsWith("file://") ? uri.slice("file://".length) : uri);

export async function getInfoAsync(uri: string, options: { md5?: boolean } = {}): Promise<Record<string, unknown>> {
  let stat;
  try {
    stat = statSync(pathOf(uri));
  } catch {
    return { exists: false, isDirectory: false };
  }
  return {
    exists: true,
    uri,
    size: stat.size,
    isDirectory: stat.isDirectory(),
    modificationTime: stat.mtimeMs / 1000,
    ...(options.md5 === true ? { md5: createHash("md5").update(readFileSync(pathOf(uri))).digest("hex") } : {}),
  };
}

export interface UploadRecord {
  url: string;
  fileUri: string;
  options: Record<string, unknown>;
  progress(data: { totalBytesSent: number; totalBytesExpectedToSend: number }): void;
  cancelled: boolean;
  /** Settle the upload: the HTTP result, or `undefined` for a cancelled task. */
  resolve(result: { status: number; body: string; headers: Record<string, string> } | undefined): void;
  reject(error: unknown): void;
}

export const uploads: UploadRecord[] = [];

export function createUploadTask(
  url: string,
  fileUri: string,
  options: Record<string, unknown>,
  callback?: (data: { totalBytesSent: number; totalBytesExpectedToSend: number }) => void,
): { uploadAsync(): Promise<unknown>; cancelAsync(): Promise<void> } {
  let settle!: UploadRecord["resolve"];
  let fail!: UploadRecord["reject"];
  const done = new Promise<unknown>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  const record: UploadRecord = {
    url,
    fileUri,
    options,
    progress: (data) => callback?.(data),
    cancelled: false,
    resolve: settle,
    reject: fail,
  };
  uploads.push(record);
  return {
    uploadAsync: () => done,
    async cancelAsync() {
      record.cancelled = true;
      settle(undefined); // a cancelled task resolves with nothing
    },
  };
}
