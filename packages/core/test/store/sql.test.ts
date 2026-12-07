import Database from "better-sqlite3";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { storeSuite } from "@narada/adapter-tests";
import { vitestHost } from "@narada/adapter-tests/vitest";
import { encodeKey } from "../../src/store/encoding";
import { openMemoryStore } from "../../src/store/memory";
import { STORE_SCHEMA } from "../../src/store/schema";
import { sqlStoreAdapter } from "../../src/store/sql";
import type { SqlDriver } from "../../src/store/sql";
import type { KeyRange, Row, Store, StoreSchema, VersionDef } from "../../src/store/types";
import { nearbyKey, randomKey, seeded } from "./keys";
import { betterSqliteDriver } from "./sql-driver";

const directory = mkdtempSync(join(tmpdir(), "narada-sql-"));
afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

const adapter = sqlStoreAdapter(betterSqliteDriver(directory));

let counter = 0;
const uniqueName = (): string => `sql-${(counter += 1)}-${Math.random().toString(36).slice(2, 8)}`;

/** Reads the file with a second connection, as another process would. */
function inspect<T>(name: string, fn: (db: Database.Database) => T): T {
  const db = new Database(join(directory, name), { readonly: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const columnsOf = (name: string, table: string): string[] =>
  inspect(name, (db) => (db.pragma(`table_info("${table}")`) as { name: string }[]).map((c) => c.name));
const sqlIndexesOf = (name: string, table: string): string[] =>
  inspect(name, (db) =>
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%' ORDER BY name").all(table) as { name: string }[]).map((r) => r.name),
  );
const userVersionOf = (name: string): number => inspect(name, (db) => db.pragma("user_version", { simple: true }) as number);

describe("SQL store conformance (better-sqlite3)", () => {
  storeSuite(vitestHost(), adapter.openStore, { probe: adapter.probeStore });
});

// ── Layout ────────────────────────────────────────────────────────────────────────────────────

describe("the SQL layout", () => {
  it("makes a table per table with key, row and index columns, and an index per index", async () => {
    const name = uniqueName();
    const store = await adapter.openStore(name, STORE_SCHEMA);
    await store.close();
    expect(userVersionOf(name)).toBe(1);
    expect(columnsOf(name, "outbox")).toEqual(["k", "row", "i_by_status", "i_by_room", "i_by_target"]);
    expect(columnsOf(name, "meta")).toEqual(["k", "row"]);
    expect(columnsOf(name, "messages")).toEqual(["k", "row", "i_by_id", "i_by_client_message_id"]);
    expect(sqlIndexesOf(name, "outbox")).toEqual(["outbox__by_room", "outbox__by_status", "outbox__by_target"]);
    expect(sqlIndexesOf(name, "rooms")).toEqual(["rooms__by_activity"]);
    await adapter.deleteStore(name);
  });

  it("stores encoded keys, JSON rows and NULL for a missing index value", async () => {
    const name = uniqueName();
    const store = await adapter.openStore(name, STORE_SCHEMA);
    await store.write(["outbox", "messages", "meta"], async (tx) => {
      await tx.put("outbox", { op_id: "op1", room_id: "room1", status: "queued", next_attempt_at: 5, created_at: 1, target_key: "message4" });
      await tx.put("outbox", { op_id: "op2", room_id: "room1", status: "queued", next_attempt_at: 6, created_at: 2 });
      await tx.put("messages", { room_id: "room1", sequence: 7, id: "message7", sender_id: "user1", client_message_id: "client1" });
      await tx.put("meta", { name: "sync_cursor", value: "cursor1" });
    });
    await store.close();
    inspect(name, (db) => {
      const outbox = db.prepare('SELECT "k", "row", "i_by_status", "i_by_target" FROM outbox ORDER BY "k"').all() as Record<string, unknown>[];
      expect(outbox[0]).toEqual({
        k: encodeKey("op1"),
        row: JSON.stringify({ op_id: "op1", room_id: "room1", status: "queued", next_attempt_at: 5, created_at: 1, target_key: "message4" }),
        i_by_status: encodeKey(["queued", 5]),
        i_by_target: encodeKey("message4"),
      });
      expect(outbox[1]?.["i_by_target"]).toBeNull();
      const message = db.prepare('SELECT "k", "i_by_id", "i_by_client_message_id" FROM messages').get() as Record<string, unknown>;
      expect(message).toEqual({
        k: encodeKey(["room1", 7]),
        i_by_id: encodeKey("message7"),
        i_by_client_message_id: encodeKey(["room1", "user1", "client1"]),
      });
      const rows = db.prepare("SELECT row FROM meta ORDER BY k").all() as { row: string }[];
      expect(rows.map((r) => JSON.parse(r.row))).toEqual([
        { name: "schema_version", value: 1 },
        { name: "sync_cursor", value: "cursor1" },
      ]);
    });
    await adapter.deleteStore(name);
  });

  it("refuses names that cannot be SQL identifiers, before touching the file", async () => {
    const name = uniqueName();
    const bad = (tables: VersionDef["tables"]): StoreSchema => ({ version: 1, history: [{ version: 1, tables }] });
    await expect(adapter.openStore(name, bad({ 'a"b': { key: "id" } }))).rejects.toThrow(TypeError);
    await expect(adapter.openStore(name, bad({ t: { key: "id", indexes: { "a b": "x" } } }))).rejects.toThrow(/index/);
    await expect(adapter.openStore(name, bad({ sqlite_x: { key: "id" } }))).rejects.toThrow(TypeError);
    expect(existsSync(join(directory, name))).toBe(false);
  });

  it("refuses a row that JSON would change without a word", async () => {
    const store = await adapter.openStore(uniqueName(), STORE_SCHEMA);
    try {
      for (const value of [new Blob(["x"]), new Date(0), new Map(), new Uint8Array(2)]) {
        await expect(store.write(["meta"], (tx) => tx.put("meta", { name: "x", value }))).rejects.toThrow(/plain JSON/);
      }
      await store.write(["meta"], (tx) => tx.put("meta", { name: "x", value: { nested: [1, { a: null }] } }));
      expect(await store.read(["meta"], (tx) => tx.get("meta", "x"))).toEqual({ name: "x", value: { nested: [1, { a: null }] } });
    } finally {
      await store.destroy();
    }
  });

  it("refuses a row without a valid primary key and a key that is not valid", async () => {
    const store = await adapter.openStore(uniqueName(), STORE_SCHEMA);
    try {
      await expect(store.write(["meta"], (tx) => tx.put("meta", { value: 1 }))).rejects.toThrow(/primary key/);
      await expect(store.read(["meta"], (tx) => tx.get("meta", "café"))).rejects.toThrow(/invalid key/);
      await expect(store.read(["meta"], (tx) => tx.getAll("meta", null, { prefix: ["a"], lower: "b" }))).rejects.toThrow(TypeError);
    } finally {
      await store.destroy();
    }
  });
});

// ── Queue and transactions ───────────────────────────────────────────────────────────────────

/** Wraps the better-sqlite3 driver and records what the mapping asks of it. */
function spyDriver(log: string[], options: { failCommit?: boolean } = {}): () => SqlDriver {
  const make = betterSqliteDriver(directory);
  return () => {
    const inner = make();
    return {
      ...inner,
      async begin() {
        log.push("begin");
        await inner.begin();
      },
      async commit() {
        log.push("commit");
        if (options.failCommit === true) throw new Error("disk full");
        await inner.commit();
      },
      async rollback() {
        log.push("rollback");
        await inner.rollback();
      },
      async close() {
        log.push("close");
        await inner.close();
      },
    };
  };
}

describe("queue and transactions", () => {
  it("a write is begin, statements, commit; a failing write is begin and rollback; a read has no transaction", async () => {
    const log: string[] = [];
    const spy = sqlStoreAdapter(spyDriver(log));
    const store = await spy.openStore(uniqueName(), STORE_SCHEMA);
    log.length = 0;
    await store.write(["meta"], (tx) => tx.put("meta", { name: "a", value: 1 }));
    expect(log).toEqual(["begin", "commit"]);
    log.length = 0;
    await expect(
      store.write(["meta"], async (tx) => {
        await tx.put("meta", { name: "b", value: 2 });
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(log).toEqual(["begin", "rollback"]);
    log.length = 0;
    await store.read(["meta"], (tx) => tx.count("meta"));
    expect(log).toEqual([]);
    await store.destroy();
  });

  it("a failed commit is rolled back and the error comes back", async () => {
    const log: string[] = [];
    const spy = sqlStoreAdapter(spyDriver(log, { failCommit: true }));
    const name = uniqueName();
    // The open itself commits once, so it fails too; open with a working driver first.
    const store = await adapter.openStore(name, STORE_SCHEMA);
    await store.close();
    await expect(spy.openStore(name, STORE_SCHEMA)).rejects.toThrow("disk full");
    expect(log).toEqual(["begin", "commit", "rollback", "close"]);
    await adapter.deleteStore(name);
  });

  it("a read waits for the write queued before it and sees all of it", async () => {
    const store = await adapter.openStore(uniqueName(), STORE_SCHEMA);
    try {
      const writing = store.write(["meta"], async (tx) => {
        await tx.put("meta", { name: "a", value: 1 });
        await tx.put("meta", { name: "b", value: 2 });
      });
      const reading = store.read(["meta"], (tx) => tx.count("meta"));
      await writing;
      expect(await reading).toBe(3); // a, b and schema_version
    } finally {
      await store.destroy();
    }
  });

  it("a transaction cannot be used after its callback ends", async () => {
    const store = await adapter.openStore(uniqueName(), STORE_SCHEMA);
    try {
      let leaked: { count(table: string): Promise<number> } | undefined;
      await store.read(["meta"], async (tx) => {
        leaked = tx;
      });
      await expect(leaked?.count("meta")).rejects.toThrow(/finished/);
    } finally {
      await store.destroy();
    }
  });

  it("close lets queued work finish, then refuses more", async () => {
    const name = uniqueName();
    const store = await adapter.openStore(name, STORE_SCHEMA);
    const queued = store.write(["meta"], (tx) => tx.put("meta", { name: "late", value: 1 }));
    const closing = store.close();
    await expect(store.read(["meta"], (tx) => tx.count("meta"))).rejects.toThrow(/closed/);
    await queued;
    await closing;
    await store.close(); // twice is fine
    await adapter.deleteStore(name);
  });

  it("deleteStore closes the open stores of that name and removes the file", async () => {
    const name = uniqueName();
    const store = await adapter.openStore(name, STORE_SCHEMA);
    await store.write(["meta"], (tx) => tx.put("meta", { name: "a", value: 1 }));
    await adapter.deleteStore(name);
    expect(existsSync(join(directory, name))).toBe(false);
    await expect(store.read(["meta"], (tx) => tx.count("meta"))).rejects.toThrow(/closed/);
    expect(await adapter.probeStore(name)).toBeNull();
    await adapter.deleteStore(name); // nothing there: fine
  });
});

// ── Probe ─────────────────────────────────────────────────────────────────────────────────────

describe("probeStore", () => {
  it("says there is no store for a file that was created but never initialized", async () => {
    const name = uniqueName();
    new Database(join(directory, name)).close();
    expect(existsSync(join(directory, name))).toBe(true);
    expect(await adapter.probeStore(name)).toBeNull();
    // The probe left the file as it found it, and a store can still be created over it.
    const store = await adapter.openStore(name, STORE_SCHEMA);
    expect(await adapter.probeStore(name)).toEqual({ version: 1, outboxCount: 0 });
    await store.destroy();
  });

  it("closes its connection, so a store can be deleted right after", async () => {
    const name = uniqueName();
    const store = await adapter.openStore(name, STORE_SCHEMA);
    await store.close();
    await adapter.probeStore(name);
    await adapter.deleteStore(name);
    expect(existsSync(join(directory, name))).toBe(false);
  });
});

// ── Upgrades ──────────────────────────────────────────────────────────────────────────────────

const V1: VersionDef = {
  version: 1,
  tables: {
    meta: { key: "name" },
    outbox: { key: "op_id", indexes: { by_status: ["status", "next_attempt_at"] } },
    items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "tag" } },
    old_things: { key: "id" },
  },
};
const history = (...later: VersionDef[]): StoreSchema => ({
  version: later.length === 0 ? 1 : (later[later.length - 1] as VersionDef).version,
  history: [V1, ...later],
});

async function seeded1(name: string): Promise<void> {
  const store = await adapter.openStore(name, history());
  await store.write(["items", "old_things"], async (tx) => {
    await tx.put("items", { id: "item1", group: "g1", n: 1, tag: "a", extra: { v: 5 } });
    await tx.put("items", { id: "item2", group: "g1", n: 2, tag: "b" });
    await tx.put("items", { id: "item3", tag: "a" });
    await tx.put("old_things", { id: "thing1" });
  });
  await store.close();
}

describe("upgrading the SQL layout", () => {
  it("adds a column with a backfill, drops a table, creates a table, and records the version", async () => {
    const name = uniqueName();
    await seeded1(name);
    const v2: VersionDef = {
      version: 2,
      tables: {
        meta: { key: "name" },
        outbox: V1.tables["outbox"] as VersionDef["tables"][string],
        items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "tag", by_extra: "extra.v" } },
        fresh: { key: "id", indexes: { by_x: "x" } },
      },
    };
    const store = await adapter.openStore(name, history(v2));
    try {
      expect(userVersionOf(name)).toBe(2);
      expect(columnsOf(name, "items")).toEqual(["k", "row", "i_by_group", "i_by_tag", "i_by_extra"]);
      expect(sqlIndexesOf(name, "items")).toEqual(["items__by_extra", "items__by_group", "items__by_tag"]);
      expect(columnsOf(name, "fresh")).toEqual(["k", "row", "i_by_x"]);
      expect(inspect(name, (db) => db.prepare("SELECT name FROM sqlite_master WHERE name = 'old_things'").all())).toEqual([]);
      await store.read(["items", "meta"], async (tx) => {
        expect((await tx.getAll("items", "by_extra")).map((r) => r["id"])).toEqual(["item1"]);
        expect((await tx.getAll("items", "by_group")).map((r) => r["id"])).toEqual(["item1", "item2"]);
        expect(await tx.count("items")).toBe(3);
        expect((await tx.get("meta", "schema_version"))?.["value"]).toBe(2);
      });
    } finally {
      await store.destroy();
    }
  });

  it("drops an index and its column, and adds it again later with its rows in it", async () => {
    const name = uniqueName();
    await seeded1(name);
    const without: VersionDef = {
      version: 2,
      tables: { ...V1.tables, items: { key: "id", indexes: { by_group: ["group", "n"] } } },
    };
    const again: VersionDef = { version: 3, tables: V1.tables };
    const second = await adapter.openStore(name, history(without));
    expect(columnsOf(name, "items")).toEqual(["k", "row", "i_by_group"]);
    expect(sqlIndexesOf(name, "items")).toEqual(["items__by_group"]);
    // A row written while the index is gone is not in the index when it comes back.
    await second.write(["items"], (tx) => tx.put("items", { id: "item4", tag: "c" }));
    await second.close();
    const third = await adapter.openStore(name, history(without, again));
    try {
      expect(columnsOf(name, "items")).toEqual(["k", "row", "i_by_group", "i_by_tag"]);
      expect((await third.read(["items"], (tx) => tx.getAll("items", "by_tag"))).map((r) => r["id"])).toEqual(["item1", "item3", "item2", "item4"]);
    } finally {
      await third.destroy();
    }
  });

  it("rebuilds an index whose key path changed", async () => {
    const name = uniqueName();
    await seeded1(name);
    const moved: VersionDef = {
      version: 2,
      tables: { ...V1.tables, items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "extra.v" } } },
    };
    const store = await adapter.openStore(name, history(moved));
    try {
      expect((await store.read(["items"], (tx) => tx.getAll("items", "by_tag"))).map((r) => r["id"])).toEqual(["item1"]);
      expect(await store.read(["items"], (tx) => tx.count("items", "by_tag", { lower: 5, upper: 5 }))).toBe(1);
    } finally {
      await store.destroy();
    }
  });

  it("backfills more rows than one page holds", async () => {
    const name = uniqueName();
    const first = await adapter.openStore(name, history());
    await first.write(["items"], async (tx) => {
      for (let i = 0; i < 1200; i++) await tx.put("items", { id: `item${String(i).padStart(4, "0")}`, n: i });
    });
    await first.close();
    const v2: VersionDef = { version: 2, tables: { ...V1.tables, items: { key: "id", indexes: { by_n: "n" } } } };
    const store = await adapter.openStore(name, history(v2));
    try {
      expect(await store.read(["items"], (tx) => tx.count("items", "by_n"))).toBe(1200);
      const last = await store.read(["items"], (tx) => tx.getAll("items", "by_n", undefined, { limit: 1, reverse: true }));
      expect(last[0]?.["n"]).toBe(1199);
    } finally {
      await store.destroy();
    }
  });

  it("runs the steps of several versions in order, over the structure of each", async () => {
    const name = uniqueName();
    await seeded1(name);
    const v2: VersionDef = {
      version: 2,
      tables: { ...V1.tables, items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "tag", by_mark: "mark" } } },
      steps: {},
    };
    const v3: VersionDef = { version: 3, tables: v2.tables, steps: { outbox: (row) => ({ ...row, three: 3 }) as typeof row } };
    const first = await adapter.openStore(name, history());
    await first.write(["outbox"], (tx) => tx.put("outbox", { op_id: "op1", status: "queued", next_attempt_at: 1 }));
    await first.close();
    const store = await adapter.openStore(name, history(v2, v3));
    try {
      expect(await store.read(["outbox"], (tx) => tx.get("outbox", "op1"))).toEqual({ op_id: "op1", status: "queued", next_attempt_at: 1, three: 3 });
      expect(userVersionOf(name)).toBe(3);
    } finally {
      await store.destroy();
    }
  });

  it("a failed upgrade changes nothing, structure included", async () => {
    const name = uniqueName();
    await seeded1(name);
    const bad: VersionDef = {
      version: 2,
      tables: { ...V1.tables, items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "tag", by_extra: "extra.v" } }, fresh: { key: "id" } },
      steps: {
        outbox: () => {
          throw new Error("bad transform");
        },
      },
    };
    const outboxFirst = await adapter.openStore(name, history());
    await outboxFirst.write(["outbox"], (tx) => tx.put("outbox", { op_id: "op1", status: "queued", next_attempt_at: 1 }));
    await outboxFirst.close();
    await expect(adapter.openStore(name, history(bad))).rejects.toThrow("bad transform");
    expect(userVersionOf(name)).toBe(1);
    expect(columnsOf(name, "items")).toEqual(["k", "row", "i_by_group", "i_by_tag"]);
    expect(columnsOf(name, "fresh")).toEqual([]);
    expect(columnsOf(name, "old_things")).toEqual(["k", "row"]);
    // The connection of the failed open was closed: the file can be deleted and nothing is locked.
    const again = await adapter.openStore(name, history());
    expect(await again.read(["items"], (tx) => tx.count("items"))).toBe(3);
    await again.destroy();
  });

  it("refuses a version that changes a stored table's primary key", async () => {
    const name = uniqueName();
    await seeded1(name);
    const rekey: VersionDef = { version: 2, tables: { ...V1.tables, items: { key: "n" } } };
    await expect(adapter.openStore(name, history(rekey))).rejects.toThrow(/primary key/);
    expect(userVersionOf(name)).toBe(1);
    await adapter.deleteStore(name);
  });

  it("a stored version higher than the code's is store_too_new, and the file is untouched", async () => {
    const name = uniqueName();
    const newer = await adapter.openStore(name, history({ version: 2, tables: V1.tables }));
    await newer.close();
    await expect(adapter.openStore(name, history())).rejects.toMatchObject({ code: "store_too_new" });
    expect(userVersionOf(name)).toBe(2);
    expect(await adapter.probeStore(name)).toEqual({ version: 2, outboxCount: 0 });
    await adapter.deleteStore(name);
  });
});

// ── The same answers as the memory store ─────────────────────────────────────────────────────

describe("differential test against the memory store", () => {
  const schema: StoreSchema = {
    version: 1,
    history: [{ version: 1, tables: { rows: { key: "id", indexes: { by_a: "a", by_pair: ["g", "n"] } } } }],
  };

  async function fill(store: Store, rows: Row[]): Promise<void> {
    await store.write(["rows"], async (tx) => {
      for (const row of rows) await tx.put("rows", row);
    });
  }

  it("agrees on random ranges, limits and orders over random keys (index of any key, compound index, primary key)", async () => {
    const rand = seeded(20241207);
    const rows: Row[] = [];
    for (let i = 0; i < 160; i++) {
      const row: Row = { id: `row${String(i).padStart(3, "0")}`, a: randomKey(rand), g: `g${Math.floor(rand() * 4)}`, n: Math.floor(rand() * 6) };
      if (rand() < 0.1) delete row["a"];
      if (rand() < 0.1) row["n"] = null;
      rows.push(row);
    }
    const sql = await adapter.openStore(uniqueName(), schema);
    const memory = await openMemoryStore(uniqueName(), schema);
    try {
      await fill(sql, rows);
      await fill(memory, rows);

      const anyKey = (): Row[keyof Row] => (rand() < 0.7 ? nearbyKey(rand, (rows[Math.floor(rand() * rows.length)]?.["a"] ?? "x") as never) : randomKey(rand));
      const ranges: (() => KeyRange | undefined)[] = [
        () => undefined,
        () => ({ lower: anyKey() as never, lowerOpen: rand() < 0.5 }),
        () => ({ upper: anyKey() as never, upperOpen: rand() < 0.5 }),
        () => ({ lower: anyKey() as never, upper: anyKey() as never, lowerOpen: rand() < 0.5, upperOpen: rand() < 0.5 }),
        () => {
          const key = rows[Math.floor(rand() * rows.length)]?.["a"];
          const parts = Array.isArray(key) ? key : key === undefined ? [] : [key];
          return { prefix: parts.slice(0, Math.floor(rand() * (parts.length + 1))) as never };
        },
        () => ({ prefix: [`g${Math.floor(rand() * 4)}`] }),
        () => ({ prefix: [`g${Math.floor(rand() * 4)}`, Math.floor(rand() * 6)] }),
      ];
      const run = async (store: Store, index: string | null, range: KeyRange | undefined, opts: { limit?: number; reverse?: boolean }) => {
        const found = await store.read(["rows"], async (tx) => ({
          ids: (await tx.getAll("rows", index, range, opts)).map((r) => r["id"]),
          count: await tx.count("rows", index, range),
        }));
        return found;
      };
      let nonEmpty = 0;
      for (let i = 0; i < 500; i++) {
        const index = [null, "by_a", "by_pair"][Math.floor(rand() * 3)] as string | null;
        const make = ranges[Math.floor(rand() * ranges.length)] as () => KeyRange | undefined;
        const range = make();
        const opts = { ...(rand() < 0.4 ? { limit: Math.floor(rand() * 8) } : {}), ...(rand() < 0.5 ? { reverse: true } : {}) };
        let expected: unknown;
        try {
          expected = await run(memory, index, range, opts);
        } catch {
          // A range both stores refuse (an invalid key): the SQL store must refuse it too.
          await expect(run(sql, index, range, opts)).rejects.toThrow();
          continue;
        }
        expect(await run(sql, index, range, opts), JSON.stringify({ index, range, opts })).toEqual(expected);
        if ((expected as { count: number }).count > 0) nonEmpty += 1;
      }
      expect(nonEmpty).toBeGreaterThan(150); // the queries find something, so the comparison means something

      // deleteRange agrees as well.
      for (let i = 0; i < 40; i++) {
        const range = (ranges[1 + Math.floor(rand() * (ranges.length - 1))] as () => KeyRange | undefined)();
        if (range === undefined) continue;
        const index = [null, "by_a", "by_pair"][Math.floor(rand() * 3)] as string | null;
        const outcomes = await Promise.all(
          [memory, sql].map((store) =>
            store.write(["rows"], (tx) => tx.deleteRange("rows", index, range)).then(
              () => "ok",
              () => "refused",
            ),
          ),
        );
        expect(outcomes[1]).toBe(outcomes[0]);
        const remaining = await Promise.all([memory, sql].map((store) => store.read(["rows"], (tx) => tx.getAll("rows", null))));
        // JSON turns a -0 in a row (not in a key) into 0, which the memory store keeps.
        expect(JSON.stringify(remaining[1])).toEqual(JSON.stringify(remaining[0]));
        await fill(memory, rows);
        await fill(sql, rows);
      }
    } finally {
      await sql.destroy();
      await memory.destroy();
    }
  });
});
