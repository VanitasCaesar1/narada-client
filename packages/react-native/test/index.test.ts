import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { STORE_SCHEMA } from "@narada/core/adapter";
import * as adapterModule from "../src";
import { OUTBOX_DIRECTORY, reactNativeAdapter } from "../src";
import * as fs from "./mocks/expo-file-system";
import * as image from "./mocks/expo-image";
import * as rn from "./mocks/react-native";
import * as sqlite from "./mocks/expo-sqlite";

const STORE = "narada1-0123456789abcdef0123456789abcdef";

beforeEach(() => {
  fs.reset();
  sqlite.reset();
  rn.resetReactNative();
  image.calls.length = 0;
});

describe("exports", () => {
  it("the package exports the adapter and the pieces a device test run builds on", () => {
    expect(Object.keys(adapterModule).sort()).toMatchInlineSnapshot(`
      [
        "OUTBOX_DIRECTORY",
        "ReactNativeWebSocket",
        "createWebSocketLike",
        "expoSqliteDriver",
        "expoSqliteStore",
        "expoUpload",
        "reactNativeAdapter",
        "reactNativeAppState",
        "reactNativeFiles",
      ]
    `);
  });
});

describe("reactNativeAdapter", () => {
  it("fills the RuntimeAdapter for iOS and for Android", () => {
    const ios = reactNativeAdapter();
    expect(ios.name).toBe("react-native");
    expect(ios.platform).toBe("ios");
    expect(ios.backgroundSocketCloseMs).toBe(30_000);
    expect(ios.tabs).toBeUndefined();
    expect(ios.now).toBeUndefined();
    for (const member of ["fetch", "WebSocket", "openStore", "probeStore", "deleteStore", "randomUUID", "appState", "files", "upload", "clearMediaCache"] as const) {
      expect(ios[member], member).toBeDefined();
    }
    rn.Platform.OS = "android";
    expect(reactNativeAdapter({ name: "my-app" })).toMatchObject({ name: "my-app", platform: "android" });
  });

  it("refuses to run anywhere but iOS and Android", () => {
    rn.Platform.OS = "web";
    expect(() => reactNativeAdapter()).toThrow(/iOS and Android/);
  });

  it("makes random UUIDs with expo-crypto", () => {
    const { randomUUID } = reactNativeAdapter();
    const a = randomUUID();
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(randomUUID()).not.toBe(a);
  });

  it("looks fetch up when it is called, so an app can replace it", async () => {
    const adapter = reactNativeAdapter();
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("replaced")) as typeof fetch;
    try {
      expect(await (await adapter.fetch("https://chat.example.com/server")).text()).toBe("replaced");
    } finally {
      globalThis.fetch = original;
    }
  });

  it("clears the image caches, memory and disk, for logout", async () => {
    await reactNativeAdapter().clearMediaCache?.();
    expect(image.calls.sort()).toEqual(["disk", "memory"]);
  });

  it("keeps files under the storage key it opened, and deleteStore removes the files with the database", async () => {
    const adapter = reactNativeAdapter();
    const store = await adapter.openStore(STORE, STORE_SCHEMA);
    const source = join(fs.root, "cache-photo");
    writeFileSync(source, "photo");
    const kept = (await adapter.files.keep({ name: "photo.jpg", type: "image/jpeg", size: 5, uri: `file://${source}` }, "op1")) as string;
    expect(kept).toBe(`${OUTBOX_DIRECTORY}/${STORE}/op1-1.jpg`);
    expect(existsSync(join(fs.documentsPath, kept))).toBe(true);
    expect(await adapter.probeStore(STORE)).toEqual({ version: 1, outboxCount: 0 });

    await adapter.deleteStore(STORE);
    expect(existsSync(join(fs.documentsPath, kept))).toBe(false);
    expect(existsSync(join(fs.documentsPath, OUTBOX_DIRECTORY, STORE))).toBe(false);
    expect(await adapter.probeStore(STORE)).toBeNull();
    await expect(store.read(["meta"], (tx) => tx.count("meta"))).rejects.toThrow(/closed/);
  });

  it("deleteStore keeps the files of another store", async () => {
    const adapter = reactNativeAdapter();
    const other = join(fs.documentsPath, OUTBOX_DIRECTORY, "narada1-other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "op9-1.jpg"), "keep me");
    await (await adapter.openStore(STORE, STORE_SCHEMA)).close();
    await adapter.deleteStore(STORE);
    expect(existsSync(join(other, "op9-1.jpg"))).toBe(true);
  });

  it("passes the SQLCipher key to the store", async () => {
    sqlite.control.sqlcipher = true;
    const adapter = reactNativeAdapter({ encryptionKey: "pass" });
    await (await adapter.openStore(STORE, STORE_SCHEMA)).destroy();
    expect(sqlite.control.keys).toEqual(["pass"]);
  });
});
