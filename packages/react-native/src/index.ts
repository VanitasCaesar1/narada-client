// The React Native runtime adapter, for an Expo dev build: expo-sqlite for the store, React Native's
// WebSocket, `AppState`, kept files under the app's documents directory, `expo-file-system` uploads,
// `expo-crypto` for random ids and `expo-image` for the media cache.
import { randomUUID } from "expo-crypto";
import { Image } from "expo-image";
import { Platform } from "react-native";
import type { RuntimeAdapter } from "@narada/core/adapter";
import { reactNativeAppState } from "./app-state";
import { expoUpload, reactNativeFiles } from "./files";
import { ReactNativeWebSocket } from "./socket";
import { expoSqliteStore } from "./store";

export { reactNativeAppState } from "./app-state";
export type { AppStateSource } from "./app-state";
export { OUTBOX_DIRECTORY, expoUpload, reactNativeFiles } from "./files";
export type { ReactNativeFiles } from "./files";
export { ReactNativeWebSocket, createWebSocketLike } from "./socket";
export { expoSqliteDriver } from "./sqlite-driver";
export type { ExpoSqliteDriverOptions } from "./sqlite-driver";
export { expoSqliteStore } from "./store";

export interface ReactNativeAdapterOptions {
  /** The adapter's name (default "react-native"). */
  name?: string;
  /**
   * A SQLCipher passphrase for the store. Needs expo-sqlite built with SQLCipher (`useSQLCipher` in
   * its config plugin); the store refuses to open without it rather than keep the data in plain text.
   * Changing it for an existing store fails to open it: the data stays under the old key.
   */
  encryptionKey?: string;
}

/** The socket stays open this long after the app goes to the background (see Connection, "App state"). */
const BACKGROUND_SOCKET_CLOSE_MS = 30_000;

/** The adapter for iOS and Android. Use one adapter per client: the kept files follow the client's storage key. */
export function reactNativeAdapter(options: ReactNativeAdapterOptions = {}): RuntimeAdapter {
  const platform = Platform.OS;
  if (platform !== "ios" && platform !== "android") {
    throw new Error(`@narada/react-native runs on iOS and Android, not on "${platform}"`);
  }
  const store = expoSqliteStore(options.encryptionKey === undefined ? {} : { encryptionKey: options.encryptionKey });
  const files = reactNativeFiles();
  return {
    name: options.name ?? "react-native",
    platform,
    // Looked up when called, so that an app can replace `fetch` (a polyfill, a test) after this runs.
    fetch: (input, init) => globalThis.fetch(input, init),
    WebSocket: ReactNativeWebSocket,
    openStore(name, schema) {
      // The store's name is the storage key; the kept files live under it, so logout deletes only them.
      files.bind(name);
      return store.openStore(name, schema);
    },
    probeStore: store.probeStore,
    async deleteStore(name) {
      // The files first: a crash between the two leaves a store whose files are gone (the sends fail
      // with `attachment_missing`), not files that no store will ever delete.
      await files.removeAll(name);
      await store.deleteStore(name);
    },
    randomUUID,
    appState: reactNativeAppState(),
    files,
    upload: expoUpload(),
    async clearMediaCache() {
      await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);
    },
    backgroundSocketCloseMs: BACKGROUND_SOCKET_CLOSE_MS,
  };
}
