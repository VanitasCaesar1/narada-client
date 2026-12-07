import Dexie from "dexie";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dumpRows, loadRows, storeSuite } from "@narada/adapter-tests";
import type { RowDump } from "@narada/adapter-tests";
import { vitestHost } from "@narada/adapter-tests/vitest";
import { STORE_SCHEMA, openStoreWithRollback } from "@narada/core/adapter";
import type { OutboxEntry, StoreSchema, VersionDef } from "@narada/core/adapter";
import fixture from "../../core/test/fixtures/store-v1.json";
import { PERSIST_WAIT_MS, deleteStore, openDexieStore, probeStore } from "../src/store";

describe("dexie store conformance", () => {
  storeSuite(vitestHost(), (name, schema) => openDexieStore(name, schema), {
    probe: probeStore,
    indexedDb: true,
    blobs: true,
  });
});

let counter = 0;
const uniqueName = (): string => `web-${Date.now().toString(36)}-${(counter += 1)}`;

const adapter = { openStore: openDexieStore, probeStore, deleteStore };

/** A later version of the production schema, with an outbox transform. */
function withV2(steps: VersionDef["steps"]): StoreSchema {
  const v1 = STORE_SCHEMA.history[0] as VersionDef;
  return { version: 2, history: [v1, { version: 2, tables: v1.tables, steps }] };
}

const originalStorage = globalThis.localStorage;

afterEach(() => {
  vi.unstubAllGlobals();
  Object.defineProperty(globalThis, "localStorage", { value: originalStorage, configurable: true, writable: true });
  localStorage.clear();
});

describe("upgrade from a stored fixture", () => {
  it("rewrites outbox rows and keeps unknown fields, rooms and the persistent group", async () => {
    const name = uniqueName();
    const first = await openDexieStore(name, STORE_SCHEMA);
    await loadRows(first, fixture as unknown as RowDump);
    await first.close();

    const upgraded = await openDexieStore(
      name,
      withV2({
        clearCache: true,
        outbox: (row) => ({ ...row, payload: { ...(row.payload as object), v: 2 } }) as OutboxEntry,
      }),
    );
    try {
      const dump = await dumpRows(upgraded, ["meta", "rooms", "tombstones", "messages", "hidden_messages", "outbox", "outbox_files"]);
      expect(dump["rooms"]).toEqual([]);
      expect(dump["tombstones"]).toEqual([]);
      expect(dump["messages"]).toEqual([]);
      expect(dump["meta"]?.map((r) => r["name"]).sort()).toEqual(["device_id", "installation_id", "schema_version", "user_id"]);
      expect(dump["meta"]?.find((r) => r["name"] === "schema_version")?.["value"]).toBe(2);
      expect(dump["hidden_messages"]).toEqual(fixture.hidden_messages);
      expect(dump["outbox_files"]).toEqual(fixture.outbox_files);
      const outbox = dump["outbox"] as Record<string, unknown>[];
      expect(outbox.map((r) => r["op_id"])).toEqual(["op-1", "op-2"]);
      expect(outbox[0]).toEqual({ ...fixture.outbox[0], payload: { text: "queued while offline", type: "text", v: 2 } });
      expect(outbox[1]?.["error"]).toEqual(fixture.outbox[1]?.error);
      // The outbox indexes still work after the rewrite.
      const queued = await upgraded.read(["outbox"], (tx) => tx.getAll("outbox", "by_status", { prefix: ["queued"] }));
      expect(queued.map((r) => r["op_id"])).toEqual(["op-1"]);
      const byTarget = await upgraded.read(["outbox"], (tx) => tx.getAll("outbox", "by_target", { lower: "op:op-1", upper: "op:op-1" }));
      expect(byTarget.map((r) => r["op_id"])).toEqual(["op-2"]);
    } finally {
      await upgraded.destroy();
    }
  });

  it("keeps the old store when a transform throws", async () => {
    const name = uniqueName();
    const first = await openDexieStore(name, STORE_SCHEMA);
    await loadRows(first, fixture as unknown as RowDump);
    await first.close();
    await expect(
      openDexieStore(
        name,
        withV2({
          outbox: () => {
            throw new Error("bad transform");
          },
        }),
      ),
    ).rejects.toThrow("bad transform");
    expect(await probeStore(name)).toEqual({ version: 1, outboxCount: 2 });
    const again = await openDexieStore(name, STORE_SCHEMA);
    try {
      expect((await dumpRows(again, ["outbox"]))["outbox"]).toEqual(fixture.outbox);
    } finally {
      await again.destroy();
    }
  });
});

describe("rollback: older code meets a newer store", () => {
  const rows = (outbox: number): RowDump => ({
    rooms: [{ room_id: "room1", server: {}, local: { archived_key: 0, activity_key: "" } }],
    outbox: Array.from({ length: outbox }, (_, i) => ({
      op_id: `op-${i}`,
      room_id: "room1",
      status: "queued",
      next_attempt_at: i,
      created_at: i,
    })),
  });

  async function newerStore(name: string, outbox: number): Promise<void> {
    const store = await openDexieStore(name, withV2({}));
    await loadRows(store, rows(outbox));
    await store.close();
  }

  it("deletes and recreates the database when the outbox is empty", async () => {
    const name = uniqueName();
    await newerStore(name, 0);
    expect(await probeStore(name)).toEqual({ version: 2, outboxCount: 0 });
    const store = await openStoreWithRollback(adapter, name, STORE_SCHEMA);
    try {
      expect((await dumpRows(store, ["rooms"]))["rooms"]).toEqual([]);
      expect(await probeStore(name)).toEqual({ version: 1, outboxCount: 0 });
    } finally {
      await store.destroy();
    }
  });

  it("fails with store_too_new when the outbox holds rows, and changes nothing", async () => {
    const name = uniqueName();
    await newerStore(name, 2);
    await expect(openStoreWithRollback(adapter, name, STORE_SCHEMA)).rejects.toMatchObject({ code: "store_too_new" });
    expect(await probeStore(name)).toEqual({ version: 2, outboxCount: 2 });
    const store = await openDexieStore(name, withV2({}));
    try {
      expect((await dumpRows(store, ["rooms"]))["rooms"]).toHaveLength(1);
    } finally {
      await store.destroy();
    }
  });

  it("openDexieStore alone refuses a newer store with store_too_new", async () => {
    const name = uniqueName();
    await newerStore(name, 0);
    await expect(openDexieStore(name, STORE_SCHEMA)).rejects.toMatchObject({ code: "store_too_new" });
    await deleteStore(name);
  });

  it("records the schema version in meta on every open", async () => {
    const name = uniqueName();
    const store = await openDexieStore(name, STORE_SCHEMA);
    try {
      const meta = await store.read(["meta"], (tx) => tx.get("meta", "schema_version"));
      expect(meta).toEqual({ name: "schema_version", value: 1 });
    } finally {
      await store.destroy();
    }
  });
});

describe("probeStore", () => {
  it("creates nothing and reads the outbox count without an upgrade", async () => {
    const name = uniqueName();
    expect(await probeStore(name)).toBeNull();
    expect((await indexedDB.databases()).some((d) => d.name === name)).toBe(false);

    const store = await openDexieStore(name, STORE_SCHEMA);
    await loadRows(store, fixture as unknown as RowDump);
    await store.close();
    const before = (await indexedDB.databases()).find((d) => d.name === name)?.version;
    expect(await probeStore(name)).toEqual({ version: 1, outboxCount: 2 });
    expect((await indexedDB.databases()).find((d) => d.name === name)?.version).toBe(before);
    await deleteStore(name);
  });
});

describe("deleteStore and the pending wipe", () => {
  it("deletes the database and leaves no flag", async () => {
    const name = uniqueName();
    const store = await openDexieStore(name, STORE_SCHEMA);
    await store.close();
    await deleteStore(name);
    expect(await Dexie.exists(name)).toBe(false);
    expect(localStorage.getItem(name)).toBeNull();
  });

  /** A connection that ignores versionchange, like a tab that is stuck. */
  function hold(name: string): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  it("leaves the pending-wipe flag when another connection blocks the delete, then finishes it", async () => {
    const name = uniqueName();
    const store = await openDexieStore(name, STORE_SCHEMA);
    await store.close();
    const stuck = await hold(name);

    await deleteStore(name); // resolves although the delete is queued
    expect(localStorage.getItem(name)).toBe("wipe");

    stuck.close(); // the blocker lets go: the browser completes the delete, and the flag goes
    await vi.waitFor(async () => {
      expect(await Dexie.exists(name)).toBe(false);
      expect(localStorage.getItem(name)).toBeNull();
    });
  });

  it("finishes a pending wipe on the next open", async () => {
    const name = uniqueName();
    const first = await openDexieStore(name, STORE_SCHEMA);
    await loadRows(first, fixture as unknown as RowDump);
    await first.close();
    localStorage.setItem(name, "wipe"); // left by a logout whose delete was blocked

    expect(await probeStore(name)).toBeNull(); // the data is condemned
    const store = await openDexieStore(name, STORE_SCHEMA);
    try {
      const dump = await dumpRows(store, ["rooms", "outbox", "meta"]);
      expect(dump["rooms"]).toEqual([]);
      expect(dump["outbox"]).toEqual([]);
      expect(dump["meta"]?.map((r) => r["name"])).toEqual(["schema_version"]);
      expect(localStorage.getItem(name)).toBeNull();
    } finally {
      await store.destroy();
    }
  });

  it("refuses to open with store_blocked while a stuck tab still blocks the wipe", { timeout: 10_000 }, async () => {
    const name = uniqueName();
    const first = await openDexieStore(name, STORE_SCHEMA);
    await first.close();
    const stuck = await hold(name);
    localStorage.setItem(name, "wipe");
    await expect(openDexieStore(name, STORE_SCHEMA)).rejects.toMatchObject({ code: "store_blocked" });
    expect(localStorage.getItem(name)).toBe("wipe");
    stuck.close();
    await vi.waitFor(async () => expect(await Dexie.exists(name)).toBe(false));
    localStorage.clear();
  });

  it("works without localStorage", async () => {
    vi.stubGlobal("localStorage", undefined);
    const name = uniqueName();
    const store = await openDexieStore(name, STORE_SCHEMA);
    await store.close();
    await deleteStore(name);
    expect(await Dexie.exists(name)).toBe(false);
  });

  it("works when reading localStorage throws", async () => {
    const name = uniqueName();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() {
        throw new Error("SecurityError");
      },
    });
    try {
      const store = await openDexieStore(name, STORE_SCHEMA);
      await store.destroy();
      expect(await probeStore(name)).toBeNull();
    } finally {
      Object.defineProperty(globalThis, "localStorage", { value: originalStorage, configurable: true, writable: true });
    }
  });
});

describe("persistence request", () => {
  it("reports what navigator.storage.persist answers", async () => {
    vi.stubGlobal("navigator", { storage: { persist: async () => true } });
    const store = await openDexieStore(uniqueName(), STORE_SCHEMA);
    try {
      expect(await (store as { persisted(): Promise<boolean | null | undefined> }).persisted()).toBe(true);
    } finally {
      await store.destroy();
    }
  });

  it("does not wait for a browser that asks the user (Firefox): undefined until it answers", async () => {
    let answer: (value: boolean) => void = () => undefined;
    vi.stubGlobal("navigator", { storage: { persist: () => new Promise<boolean>((resolve) => (answer = resolve)) } });
    const store = await openDexieStore(uniqueName(), STORE_SCHEMA);
    try {
      const ask = (): Promise<boolean | null | undefined> => (store as { persisted(): Promise<boolean | null | undefined> }).persisted();
      const began = Date.now();
      expect(await ask()).toBeUndefined();
      expect(Date.now() - began).toBeLessThan(PERSIST_WAIT_MS + 1500);
      // Having waited once, it does not wait again.
      const again = Date.now();
      expect(await ask()).toBeUndefined();
      expect(Date.now() - again).toBeLessThan(100);
      answer(false); // the user decides
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await ask()).toBe(false);
    } finally {
      await store.destroy();
    }
  });

  it("reports null when persistence is not available", async () => {
    vi.stubGlobal("navigator", {});
    const store = await openDexieStore(uniqueName(), STORE_SCHEMA);
    try {
      expect(await (store as { persisted(): Promise<boolean | null | undefined> }).persisted()).toBeNull();
    } finally {
      await store.destroy();
    }
  });
});

describe("a callback that awaits its own async helpers", () => {
  // Dexie keeps a transaction open across native `await`s only for an async scope function. The
  // outbox reads in helpers that call helpers (claimNext → prepare → getMeta) and then writes.
  const read = async (tx: { get(table: "meta", key: string): Promise<unknown> }): Promise<unknown> => tx.get("meta", "user_id");
  const readTwice = async (tx: Parameters<typeof read>[0]): Promise<number> => {
    await read(tx);
    await read(tx);
    return 2;
  };

  it("keeps a write open across nested async helpers", async () => {
    const store = await openDexieStore(uniqueName(), STORE_SCHEMA);
    const done = await store.write(["meta", "outbox"], async (tx) => {
      const nested = async (): Promise<number> => readTwice(tx);
      await nested();
      await tx.put("meta", { name: "user_id", value: "user1" });
      return "written";
    });
    expect(done).toBe("written");
    expect(await store.read(["meta"], (tx) => tx.get("meta", "user_id"))).toEqual({ name: "user_id", value: "user1" });
    await store.close();
  });

  it("keeps a read open across nested async helpers", async () => {
    const store = await openDexieStore(uniqueName(), STORE_SCHEMA);
    const nested = async (tx: Parameters<typeof read>[0]): Promise<number> => readTwice(tx);
    expect(await store.read(["meta"], async (tx) => (await nested(tx)) + (await nested(tx)))).toBe(4);
    await store.close();
  });
});
