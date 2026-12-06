// The web runtime adapter: Dexie over IndexedDB, the browser's WebSocket, fetch and
// XMLHttpRequest, tabs on Web Locks and BroadcastChannel, and kept files as Blobs.
import type { RuntimeAdapter } from "@narada/core/adapter";
import { webAppState } from "./app-state";
import { webFiles } from "./files";
import { deleteStore, openDexieStore, probeStore } from "./store";
import { BrowserWebSocket } from "./socket";
import { webTabs } from "./tabs";
import { xhrUpload } from "./upload";

export { deleteStore, openDexieStore, probeStore } from "./store";
export type { DexieStore } from "./store";
export { BrowserWebSocket, createWebSocketLike } from "./socket";

export interface WebAdapterOptions {
  /** The adapter's name (default "web"). */
  name?: string;
}

/** `crypto.randomUUID` needs a secure context; a page on plain http (a dev server on a LAN address) gets the same from `getRandomValues`. */
function randomUUID(): string {
  const crypto = globalThis.crypto;
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] as number) & 0x0f | 0x40;
  b[8] = (b[8] as number) & 0x3f | 0x80;
  const hex = Array.from(b, (n) => n.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The adapter for a browser. Use one adapter per client: the tab bus is bound to the client's storage key. */
export function webAdapter(options: WebAdapterOptions = {}): RuntimeAdapter {
  const appState = webAppState();
  return {
    name: options.name ?? "web",
    platform: "web",
    // Looked up when called, so that a page can replace `fetch` (a test, a polyfill) after this runs.
    fetch: (input, init) => globalThis.fetch(input, init),
    WebSocket: BrowserWebSocket,
    openStore: openDexieStore,
    probeStore,
    deleteStore,
    randomUUID,
    appState,
    tabs: webTabs(appState),
    files: webFiles(),
    upload: xhrUpload(),
  };
}
