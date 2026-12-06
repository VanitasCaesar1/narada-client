// `adapter.upload` for the web: a PUT of the kept Blob to the presigned URL with XMLHttpRequest (fetch
// has no upload progress). Resolves with the HTTP status whatever it is; the core decides what a 403
// or a 5xx means. Rejects when the transfer itself fails, and when `signal` aborts.

import type { RuntimeAdapter } from "@narada/core/adapter";

/** The part of `XMLHttpRequest` this module uses. */
export interface XhrLike {
  readonly status: number;
  readonly upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number; total: number }) => void) | null };
  onload: (() => void) | null;
  onerror: (() => void) | null;
  onabort: (() => void) | null;
  ontimeout: (() => void) | null;
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body: unknown): void;
  abort(): void;
}

/**
 * Headers a browser sets itself and refuses to take from a script. The server signs `content-length`
 * into the presigned PUT; the browser sends the Blob's size, which is the same number.
 */
const FORBIDDEN_HEADERS: ReadonlySet<string> = new Set(["content-length", "host", "connection", "transfer-encoding"]);

function abortError(): Error {
  return Object.assign(new Error("the upload was cancelled"), { name: "AbortError" });
}

export function xhrUpload(makeXhr: () => XhrLike = () => new (globalThis as unknown as { XMLHttpRequest: new () => XhrLike }).XMLHttpRequest()): RuntimeAdapter["upload"] {
  return (target, body, onProgress, signal) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(abortError());
        return;
      }
      const xhr = makeXhr();
      const onAbort = (): void => {
        xhr.abort();
      };
      const end = (settle: () => void): void => {
        signal.removeEventListener("abort", onAbort);
        settle();
      };
      xhr.open("PUT", target.url);
      for (const [name, value] of Object.entries(target.headers)) {
        if (!FORBIDDEN_HEADERS.has(name.toLowerCase())) xhr.setRequestHeader(name, value);
      }
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable) onProgress(ev.loaded, ev.total);
      };
      xhr.onload = () => {
        end(() => resolve({ status: xhr.status }));
      };
      xhr.onerror = () => {
        end(() => reject(new Error("the upload failed")));
      };
      xhr.ontimeout = () => {
        end(() => reject(new Error("the upload timed out")));
      };
      xhr.onabort = () => {
        end(() => reject(abortError()));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      xhr.send(body);
    });
}
