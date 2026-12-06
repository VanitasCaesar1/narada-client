import { describe, expect, it } from "vitest";
import { webAppState } from "../src/app-state";
import type { VisibilitySource } from "../src/app-state";
import { xhrUpload } from "../src/upload";
import type { XhrLike } from "../src/upload";

class FakeXhr implements XhrLike {
  status = 0;
  readonly upload: XhrLike["upload"] = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  opened: [string, string] | undefined;
  readonly headers: Record<string, string> = {};
  sent: unknown[] = [];
  aborted = 0;

  open(method: string, url: string): void {
    this.opened = [method, url];
  }
  setRequestHeader(name: string, value: string): void {
    this.headers[name] = value;
  }
  send(body: unknown): void {
    this.sent.push(body);
  }
  abort(): void {
    this.aborted += 1;
    queueMicrotask(() => this.onabort?.());
  }
  finish(status: number): void {
    this.status = status;
    this.onload?.();
  }
}

const target = {
  url: "https://files.example.com/put/1",
  method: "PUT" as const,
  headers: { "content-type": "image/png", "content-length": "3", "content-md5": "abc=" },
  expiresAt: 0,
};
const upload = (xhr: FakeXhr, signal = new AbortController().signal, onProgress: (loaded: number, total: number) => void = () => undefined) =>
  xhrUpload(() => xhr)(target as never, new Blob(["abc"]), onProgress, signal);

describe("xhrUpload", () => {
  it("PUTs the body to the URL and resolves with the status", async () => {
    const xhr = new FakeXhr();
    const body = new Blob(["abc"]);
    const done = xhrUpload(() => xhr)(target as never, body, () => undefined, new AbortController().signal);
    expect(xhr.opened).toEqual(["PUT", target.url]);
    expect(xhr.sent).toEqual([body]);
    xhr.finish(200);
    await expect(done).resolves.toEqual({ status: 200 });
  });

  it("resolves with an error status too: the core decides what it means", async () => {
    const xhr = new FakeXhr();
    const done = upload(xhr);
    xhr.finish(403);
    await expect(done).resolves.toEqual({ status: 403 });
  });

  it("sets the signed headers, except those the browser refuses to take", async () => {
    const xhr = new FakeXhr();
    const done = upload(xhr);
    xhr.finish(200);
    await done;
    expect(xhr.headers).toEqual({ "content-type": "image/png", "content-md5": "abc=" });
  });

  it("skips forbidden headers whatever their case", async () => {
    const xhr = new FakeXhr();
    const done = xhrUpload(() => xhr)({ ...target, headers: { "Content-Length": "3", Host: "x", Connection: "close", "Transfer-Encoding": "chunked", "x-amz": "1" } } as never, new Blob([]), () => undefined, new AbortController().signal);
    xhr.finish(200);
    await done;
    expect(xhr.headers).toEqual({ "x-amz": "1" });
  });

  it("reports progress when the length is known", async () => {
    const xhr = new FakeXhr();
    const seen: [number, number][] = [];
    const done = upload(xhr, undefined, (loaded, total) => void seen.push([loaded, total]));
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 3 });
    xhr.upload.onprogress?.({ lengthComputable: false, loaded: 2, total: 0 });
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 3 });
    xhr.finish(200);
    await done;
    expect(seen).toEqual([[1, 3], [3, 3]]);
  });

  it("rejects when the transfer fails or times out", async () => {
    const failed = new FakeXhr();
    const a = upload(failed);
    failed.onerror?.();
    await expect(a).rejects.toThrow("failed");
    const slow = new FakeXhr();
    const b = upload(slow);
    slow.ontimeout?.();
    await expect(b).rejects.toThrow("timed out");
  });

  it("aborting the signal aborts the request and rejects with an AbortError", async () => {
    const xhr = new FakeXhr();
    const controller = new AbortController();
    const done = upload(xhr, controller.signal);
    controller.abort();
    const err = await done.catch((e: unknown) => e);
    expect(xhr.aborted).toBe(1);
    expect((err as Error).name).toBe("AbortError");
  });

  it("a signal that is aborted already sends nothing", async () => {
    const xhr = new FakeXhr();
    const controller = new AbortController();
    controller.abort();
    const err = await upload(xhr, controller.signal).catch((e: unknown) => e);
    expect((err as Error).name).toBe("AbortError");
    expect(xhr.sent).toEqual([]);
  });

  it("stops listening to the signal when the request is over", async () => {
    const xhr = new FakeXhr();
    const controller = new AbortController();
    const done = upload(xhr, controller.signal);
    xhr.finish(200);
    await done;
    controller.abort();
    expect(xhr.aborted).toBe(0);
  });
});

describe("webAppState", () => {
  function fakeDocument(): VisibilitySource & { visibilityState: string; fire(): void; count(): number } {
    const listeners = new Set<() => void>();
    return {
      visibilityState: "visible",
      addEventListener: (_t, l) => void listeners.add(l),
      removeEventListener: (_t, l) => void listeners.delete(l),
      fire: () => listeners.forEach((l) => l()),
      count: () => listeners.size,
    };
  }

  it("is background while the page is hidden, and tells subscribers when that changes", () => {
    const doc = fakeDocument();
    const state = webAppState(doc);
    expect(state.get()).toBe("active");
    let calls = 0;
    const off = state.subscribe(() => (calls += 1));
    doc.visibilityState = "hidden";
    doc.fire();
    expect(state.get()).toBe("background");
    expect(calls).toBe(1);
    off();
    expect(doc.count()).toBe(0);
  });

  it("is always active without a document", () => {
    const state = webAppState(undefined as never);
    expect(state.get()).toBe("active");
    expect(() => state.subscribe(() => undefined)()).not.toThrow();
  });
});
