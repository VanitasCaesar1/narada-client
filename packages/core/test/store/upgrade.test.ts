import { describe, expect, it } from "vitest";
import { dumpRows, loadRows } from "@narada/adapter-tests";
import type { RowDump } from "@narada/adapter-tests";
import fixture from "../fixtures/store-v1.json";
import { openMemoryStore, deleteMemoryStore, probeMemoryStore } from "../../src/store/memory";
import { STORE_SCHEMA } from "../../src/store/schema";
import { StoreError } from "../../src/store/types";
import type { OutboxEntry, Store, StoreSchema, VersionDef } from "../../src/store/types";
import { openStoreWithRollback, runSteps, tablesAt, validateSchema } from "../../src/store/upgrade";

let counter = 0;
const uniqueName = (): string => `upgrade-${(counter += 1)}-${Math.random().toString(36).slice(2, 8)}`;

const v1 = STORE_SCHEMA.history[0] as VersionDef;
const history = (...later: VersionDef[]): StoreSchema => ({
  version: later.length === 0 ? 1 : (later[later.length - 1] as VersionDef).version,
  history: [v1, ...later],
});
const tag =
  (field: string) =>
  (row: OutboxEntry): OutboxEntry =>
    ({ ...row, [field]: ((row as unknown as Record<string, number>)["step"] ?? 0) + 1, step: ((row as unknown as Record<string, number>)["step"] ?? 0) + 1 }) as OutboxEntry;

describe("runSteps", () => {
  async function loaded(): Promise<Store> {
    const store = await openMemoryStore(uniqueName(), STORE_SCHEMA);
    await loadRows(store, fixture as unknown as RowDump);
    return store;
  }

  it("runs the steps of the versions after `from`, up to `to`, in order", async () => {
    const schema = history(
      { version: 2, tables: v1.tables, steps: { outbox: tag("a") } },
      { version: 3, tables: v1.tables, steps: { outbox: tag("b") } },
      { version: 4, tables: v1.tables, steps: { outbox: tag("c") } },
    );
    const store = await loaded();
    try {
      await store.write(["outbox"], (tx) => runSteps(tx, schema, 1, 3));
      const rows = (await dumpRows(store, ["outbox"]))["outbox"] as Record<string, unknown>[];
      expect(rows.map((r) => [r["a"], r["b"], r["c"], r["step"]])).toEqual([
        [1, 2, undefined, 2],
        [1, 2, undefined, 2],
      ]);
      await store.write(["outbox"], (tx) => runSteps(tx, schema, 3, 4));
      const again = (await dumpRows(store, ["outbox"]))["outbox"] as Record<string, unknown>[];
      expect(again[0]?.["c"]).toBe(3);
      await store.write(["outbox"], (tx) => runSteps(tx, schema, 4, 4)); // nothing to run
      expect(((await dumpRows(store, ["outbox"]))["outbox"] as Record<string, unknown>[])[0]?.["step"]).toBe(3);
    } finally {
      await store.destroy();
    }
  });

  it("clearCache empties the cache group and nothing else", async () => {
    const schema = history({ version: 2, tables: v1.tables, steps: { clearCache: true } });
    const store = await loaded();
    try {
      const all = ["meta", "rooms", "tombstones", "messages", "hidden_messages", "outbox", "outbox_files"];
      await store.write(all, (tx) => runSteps(tx, schema, 1, 2));
      const dump = await dumpRows(store, all);
      expect(dump["rooms"]).toEqual([]);
      expect(dump["tombstones"]).toEqual([]);
      expect(dump["messages"]).toEqual([]);
      expect(dump["meta"]?.map((r) => r["name"]).sort()).toEqual(["device_id", "installation_id", "schema_version", "user_id"]);
      expect(dump["hidden_messages"]).toEqual(fixture.hidden_messages);
      expect(dump["outbox"]).toEqual(fixture.outbox);
      expect(dump["outbox_files"]).toEqual(fixture.outbox_files);
    } finally {
      await store.destroy();
    }
  });

  it("skips a cache table that the version does not have", async () => {
    const { rooms: _rooms, ...withoutRooms } = v1.tables;
    void _rooms;
    const schema = history({ version: 2, tables: withoutRooms, steps: { clearCache: true } });
    const store = await openMemoryStore(uniqueName(), STORE_SCHEMA);
    try {
      await store.write(["messages", "tombstones", "meta"], (tx) => runSteps(tx, schema, 1, 2));
    } finally {
      await store.destroy();
    }
  });
});

describe("upgrading the memory store from a fixture", () => {
  it("keeps what no step names, and records the version", async () => {
    const name = uniqueName();
    const first = await openMemoryStore(name, STORE_SCHEMA);
    await loadRows(first, fixture as unknown as RowDump);
    await first.close();
    const second = await openMemoryStore(name, history({ version: 2, tables: v1.tables, steps: { outbox: tag("a") } }));
    try {
      const dump = await dumpRows(second, ["rooms", "messages", "outbox", "meta"]);
      expect(dump["rooms"]).toEqual(fixture.rooms);
      expect(dump["messages"]).toEqual(fixture.messages);
      expect((dump["outbox"] as Record<string, unknown>[]).map((r) => r["a"])).toEqual([1, 1]);
      expect(dump["meta"]?.find((r) => r["name"] === "schema_version")?.["value"]).toBe(2);
    } finally {
      await second.destroy();
    }
  });
});

describe("validateSchema", () => {
  it("refuses a malformed schema", () => {
    const table = { key: "id" };
    expect(() => validateSchema({ version: 1, history: [] })).toThrow(TypeError);
    expect(() => validateSchema({ version: 2, history: [{ version: 1, tables: { t: table } }] })).toThrow(/last history version/);
    expect(() =>
      validateSchema({ version: 1, history: [{ version: 1, tables: { t: table } }, { version: 1, tables: { t: table } }] }),
    ).toThrow(/ascending/);
    expect(() => validateSchema({ version: 0, history: [{ version: 0, tables: {} }] })).toThrow(/positive/);
    expect(() => validateSchema({ version: 1.5, history: [{ version: 1.5, tables: {} }] })).toThrow(/positive integers/);
    expect(() => validateSchema({ version: 1, history: [{ version: 1, tables: { t: { key: "" } } }] })).toThrow(/empty/);
    expect(() => validateSchema({ version: 1, history: [{ version: 1, tables: { t: { key: ["a"] } } }] })).toThrow(/two parts/);
    expect(() =>
      validateSchema({ version: 1, history: [{ version: 1, tables: { t: { key: "id", indexes: { i: ["a", ""] } } } }] }),
    ).toThrow(/empty/);
  });

  it("accepts a good one", () => {
    expect(() => validateSchema(history({ version: 3, tables: v1.tables }))).not.toThrow();
  });
});

describe("tablesAt", () => {
  it("gives the table map at a version", () => {
    const { rooms: _rooms, ...rest } = v1.tables;
    void _rooms;
    const schema = history({ version: 3, tables: rest });
    expect(tablesAt(schema, 1)).toBe(v1.tables);
    expect(tablesAt(schema, 2)).toBe(v1.tables);
    expect(tablesAt(schema, 3)).toBe(rest);
  });
});

describe("openStoreWithRollback", () => {
  const memory = { openStore: openMemoryStore, probeStore: probeMemoryStore, deleteStore: deleteMemoryStore };
  const newer = history({ version: 2, tables: v1.tables });

  async function newerStore(name: string, outbox: number): Promise<void> {
    const store = await openMemoryStore(name, newer);
    await loadRows(store, {
      rooms: [{ room_id: "room1", server: {}, local: { archived_key: 0, activity_key: "" } }],
      outbox: (fixture.outbox as unknown as Record<string, unknown>[]).slice(0, outbox),
    });
    await store.close();
  }

  it("opens a store that is not newer, and creates a new one", async () => {
    const name = uniqueName();
    const store = await openStoreWithRollback(memory, name, STORE_SCHEMA);
    await store.write(["rooms"], (tx) => tx.put("rooms", { room_id: "room1" }));
    await store.close();
    const again = await openStoreWithRollback(memory, name, STORE_SCHEMA);
    expect(await again.read(["rooms"], (tx) => tx.count("rooms"))).toBe(1);
    await again.destroy();
  });

  it("deletes and recreates a newer store with an empty outbox", async () => {
    const name = uniqueName();
    await newerStore(name, 0);
    const store = await openStoreWithRollback(memory, name, STORE_SCHEMA);
    try {
      expect(await store.read(["rooms"], (tx) => tx.count("rooms"))).toBe(0);
      expect(await probeMemoryStore(name)).toEqual({ version: 1, outboxCount: 0 });
    } finally {
      await store.destroy();
    }
  });

  it("fails with store_too_new when the newer store has outbox rows, and leaves it alone", async () => {
    const name = uniqueName();
    await newerStore(name, 1);
    const error = await openStoreWithRollback(memory, name, STORE_SCHEMA).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StoreError);
    expect((error as StoreError).code).toBe("store_too_new");
    expect(await probeMemoryStore(name)).toEqual({ version: 2, outboxCount: 1 });
    await deleteMemoryStore(name);
  });

  it("applies the same rule when the engine refuses a store that the probe did not flag", async () => {
    const calls: string[] = [];
    let opens = 0;
    const adapter = {
      async probeStore() {
        calls.push("probe");
        return calls.length === 1 ? null : { version: 2, outboxCount: 0 };
      },
      async openStore(): Promise<Store> {
        calls.push("open");
        opens += 1;
        if (opens === 1) throw new StoreError("store_too_new", "newer");
        return openMemoryStore(uniqueName(), STORE_SCHEMA);
      },
      async deleteStore() {
        calls.push("delete");
      },
    };
    const store = await openStoreWithRollback(adapter, "x", STORE_SCHEMA);
    await store.destroy();
    expect(calls).toEqual(["probe", "open", "probe", "delete", "open"]);
  });

  it("rethrows store_too_new from the engine when the outbox is not empty or the probe is blind", async () => {
    const failing = (probe: { version: number; outboxCount: number } | null) => ({
      probeStore: async () => probe,
      openStore: async (): Promise<Store> => {
        throw new StoreError("store_too_new", "newer");
      },
      deleteStore: async () => undefined,
    });
    await expect(openStoreWithRollback(failing(null), "x", STORE_SCHEMA)).rejects.toMatchObject({ code: "store_too_new" });
    await expect(openStoreWithRollback(failing({ version: 2, outboxCount: 3 }), "x", STORE_SCHEMA)).rejects.toMatchObject({
      code: "store_too_new",
    });
  });

  it("rethrows any other error from the engine", async () => {
    const adapter = {
      probeStore: async () => null,
      openStore: async (): Promise<Store> => {
        throw new Error("disk on fire");
      },
      deleteStore: async () => undefined,
    };
    await expect(openStoreWithRollback(adapter, "x", STORE_SCHEMA)).rejects.toThrow("disk on fire");
  });
});
