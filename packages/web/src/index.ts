// The web runtime adapter. Group 10 adds `webAdapter` (tabs, files, upload) on top of the store.
export { deleteStore, openDexieStore, probeStore } from "./store";
export type { DexieStore } from "./store";
export { BrowserWebSocket, createWebSocketLike } from "./socket";
