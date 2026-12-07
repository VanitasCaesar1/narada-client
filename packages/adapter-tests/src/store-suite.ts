// The store conformance suite: every store adapter (Dexie, the in-memory store, expo-sqlite, the
// NitroUI SQLite module) must pass it. It needs no test framework: bind SuiteHost to Vitest
// (./vitest) or to the plain runner (./plain).

import { STORE_SCHEMA } from "@narada/core/adapter";
import type { RuntimeAdapter, Row, Store, StoreSchema, VersionDef } from "@narada/core/adapter";
import { assert, assertEqual, assertRejects } from "./assert";
import type { SuiteHost } from "./host";

export interface StoreSuiteOptions {
  /** The adapter's probeStore. Without it, the probe cases are skipped. */
  probe?: RuntimeAdapter["probeStore"];
  /** An IndexedDB engine: it commits a transaction that awaits anything but its own requests. */
  indexedDb?: boolean;
  /** The engine stores Blobs (the web). */
  blobs?: boolean;
}

type Open = (name: string, schema: StoreSchema) => Promise<Store>;

const TABLES_V1: VersionDef["tables"] = {
  meta: { key: "name" },
  outbox: { key: "op_id", indexes: { by_status: ["status", "next_attempt_at"] } },
  items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "tag", by_path: "x.y" } },
  pairs: { key: ["a", "b"] },
  keys: { key: "k" },
  blobs: { key: "id" },
};

const SCHEMA_V1: StoreSchema = { version: 1, history: [{ version: 1, tables: TABLES_V1 }] };

let counter = 0;
function uniqueName(): string {
  counter += 1;
  return `suite-${Date.now().toString(36)}-${counter}-${Math.random().toString(36).slice(2, 8)}`;
}

function ids(rows: Row[]): string[] {
  return rows.map((r) => String(r["id"]));
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error) => typeof error === "object" && error !== null && (error as { code?: unknown }).code === code;
}

export function storeSuite(h: SuiteHost, open: Open, opts: StoreSuiteOptions = {}): void {
  /** Opens a store at the version-1 test schema, runs `fn`, and deletes the store. */
  async function withStore(fn: (store: Store, name: string) => Promise<void>, schema = SCHEMA_V1): Promise<void> {
    const name = uniqueName();
    const store = await open(name, schema);
    try {
      await fn(store, name);
    } finally {
      await store.destroy();
    }
  }

  async function seedItems(store: Store): Promise<void> {
    await store.write(["items"], async (tx) => {
      await tx.put("items", { id: "a", group: "g1", n: 1 });
      await tx.put("items", { id: "b", group: "g1", n: 2 });
      await tx.put("items", { id: "c", group: "g1", n: 3 });
      await tx.put("items", { id: "d", group: "g2", n: 1 });
      await tx.put("items", { id: "e", group: "g2", n: 2 });
      await tx.put("items", { id: "f", group: "g10", n: 1 });
      await tx.put("items", { id: "x" }); // no index values at all
    });
  }

  // ── Basics ──────────────────────────────────────────────────────────────────────────────────

  h.test("store: put, get, delete and clear", () =>
    withStore(async (store) => {
      await store.write(["items", "pairs"], async (tx) => {
        await tx.put("items", { id: "a", n: 1 });
        await tx.put("items", { id: "b", n: 2 });
        await tx.put("pairs", { a: "room1", b: 1, v: "x" });
      });
      await store.read(["items", "pairs"], async (tx) => {
        assertEqual(await tx.get("items", "a"), { id: "a", n: 1 });
        assertEqual(await tx.get("items", "nope"), undefined);
        assertEqual(await tx.get("pairs", ["room1", 1]), { a: "room1", b: 1, v: "x" });
        assertEqual(await tx.get("pairs", ["room1", 2]), undefined);
      });
      await store.write(["items"], async (tx) => {
        await tx.put("items", { id: "a", n: 10 }); // replaces
        await tx.delete("items", "b");
      });
      await store.read(["items"], async (tx) => {
        assertEqual(await tx.getAll("items", null), [{ id: "a", n: 10 }]);
      });
      await store.write(["items"], (tx) => tx.clear("items"));
      assertEqual(await store.read(["items"], (tx) => tx.count("items")), 0);
    }),
  );

  h.test("store: write and read return the callback's value", () =>
    withStore(async (store) => {
      assertEqual(await store.write(["items"], async () => 42), 42);
      assertEqual(await store.read(["items"], async () => "read"), "read");
    }),
  );

  h.test("store: rows are copied on the way in and on the way out", () =>
    withStore(async (store) => {
      const row: Row = { id: "a", list: [1, 2] };
      await store.write(["items"], (tx) => tx.put("items", row));
      row["list"] = [9];
      const got = await store.read(["items"], (tx) => tx.get("items", "a"));
      assertEqual(got, { id: "a", list: [1, 2] });
      (got as Row)["list"] = [7];
      assertEqual(await store.read(["items"], (tx) => tx.get("items", "a")), { id: "a", list: [1, 2] });
    }),
  );

  h.test("store: a transaction sees its own writes", () =>
    withStore(async (store) => {
      await store.write(["items"], async (tx) => {
        await tx.put("items", { id: "a", group: "g", n: 1 });
        assertEqual(await tx.get("items", "a"), { id: "a", group: "g", n: 1 });
        assertEqual(await tx.count("items", "by_group"), 1);
        await tx.delete("items", "a");
        assertEqual(await tx.count("items"), 0);
      });
    }),
  );

  h.test("store: a table or index outside the call is refused", () =>
    withStore(async (store) => {
      await assertRejects(store.write(["items"], (tx) => tx.put("keys", { k: 1 })), undefined, "table not listed");
      await assertRejects(store.read(["items"], (tx) => tx.getAll("items", "no_such_index")), undefined, "unknown index");
    }),
  );

  h.test("store: a closed store refuses work", async () => {
    const store = await open(uniqueName(), SCHEMA_V1);
    await store.destroy();
    await assertRejects(store.read(["items"], (tx) => tx.count("items")));
  });

  // ── Atomic commit and rollback ──────────────────────────────────────────────────────────────

  h.test("store: a write commits everything", () =>
    withStore(async (store) => {
      await store.write(["items", "pairs", "keys"], async (tx) => {
        await tx.put("items", { id: "a" });
        await tx.put("pairs", { a: "x", b: 1 });
        await tx.put("keys", { k: "z" });
      });
      await store.read(["items", "pairs", "keys"], async (tx) => {
        assertEqual(await tx.count("items"), 1);
        assertEqual(await tx.count("pairs"), 1);
        assertEqual(await tx.count("keys"), 1);
      });
    }),
  );

  h.test("store: a write whose callback throws commits nothing", () =>
    withStore(async (store) => {
      await store.write(["items"], (tx) => tx.put("items", { id: "old", n: 1 }));
      const boom = new Error("boom");
      const error = await assertRejects(
        store.write(["items", "pairs"], async (tx) => {
          await tx.put("items", { id: "old", n: 2 });
          await tx.put("items", { id: "new" });
          await tx.put("pairs", { a: "x", b: 1 });
          await tx.delete("items", "old");
          throw boom;
        }),
      );
      assert(error instanceof Error && error.message === "boom", "the callback's error comes back");
      await store.read(["items", "pairs"], async (tx) => {
        assertEqual(await tx.getAll("items", null), [{ id: "old", n: 1 }]);
        assertEqual(await tx.count("pairs"), 0);
      });
      // The store still works.
      await store.write(["items"], (tx) => tx.put("items", { id: "after" }));
      assertEqual(await store.read(["items"], (tx) => tx.count("items")), 2);
    }),
  );

  h.test("store: writes do not interleave", () =>
    withStore(async (store) => {
      await store.write(["meta"], (tx) => tx.put("meta", { name: "counter", value: 0 }));
      const bump = (): Promise<void> =>
        store.write(["meta"], async (tx) => {
          const row = await tx.get("meta", "counter");
          await tx.put("meta", { name: "counter", value: (row?.["value"] as number) + 1 });
        });
      await Promise.all(Array.from({ length: 20 }, bump));
      assertEqual(await store.read(["meta"], (tx) => tx.get("meta", "counter")), { name: "counter", value: 20 });
    }),
  );

  h.test("store: a reader never sees uncommitted rows", () =>
    withStore(async (store) => {
      const pair = (): Promise<[boolean, boolean]> =>
        store.read(["items"], async (tx) => [
          (await tx.get("items", "a")) !== undefined,
          (await tx.get("items", "b")) !== undefined,
        ]);

      // A write that commits: readers see both rows or neither.
      const readers: Promise<[boolean, boolean]>[] = [];
      const committed = store.write(["items"], async (tx) => {
        await tx.put("items", { id: "a" });
        readers.push(pair());
        for (let i = 0; i < 10; i++) await tx.get("items", "nope");
        readers.push(pair());
        await tx.put("items", { id: "b" });
      });
      readers.push(pair());
      await committed;
      readers.push(pair());
      for (const [a, b] of await Promise.all(readers)) assert(a === b, "a reader saw half of a write");
      assertEqual(await pair(), [true, true]);

      // A write that throws: readers see none of it.
      const during: Promise<[boolean, boolean]>[] = [];
      await assertRejects(
        store.write(["items"], async (tx) => {
          await tx.delete("items", "a");
          await tx.delete("items", "b");
          during.push(pair());
          for (let i = 0; i < 10; i++) await tx.get("items", "nope");
          throw new Error("abort");
        }),
      );
      for (const seen of await Promise.all(during)) assertEqual(seen, [true, true], "an aborted delete leaked");
      assertEqual(await pair(), [true, true]);
    }),
  );

  if (opts.indexedDb === true) {
    h.test("store: awaiting anything but the transaction fails (IndexedDB)", () =>
      withStore(async (store) => {
        await assertRejects(
          store.write(["items"], async (tx) => {
            await tx.get("items", "x");
            await new Promise<void>((resolve) => setTimeout(resolve, 20));
            await tx.put("items", { id: "late" });
          }),
          undefined,
          "the write after a timer must fail",
        );
        assertEqual(await store.read(["items"], (tx) => tx.get("items", "late")), undefined);
      }),
    );
  }

  // ── Keys and ranges ─────────────────────────────────────────────────────────────────────────

  h.test("store: keys of every kind sort the IndexedDB way", () =>
    withStore(async (store) => {
      const expected: (string | number | (string | number)[])[] = [
        -1e300, -1000, -2.5, -1, -1e-300, 0, 5e-324, 1e-300, 0.5, 1, 2, 10, 1e300,
        "", " ", "0", "10", "9", "A", "B", "a", "a b", "ab", "b", "~",
        [], [1], [1, 2], [1, "a"], ["a"], ["a", 1], ["a", 2], ["a", "b"], ["b"],
      ];
      const scrambled = [...expected.filter((_, i) => i % 3 === 1), ...expected.filter((_, i) => i % 3 !== 1).reverse()];
      await store.write(["keys"], async (tx) => {
        for (const k of scrambled) await tx.put("keys", { k });
      });
      await store.read(["keys"], async (tx) => {
        const all = await tx.getAll("keys", null);
        assertEqual(
          all.map((r) => r["k"]),
          expected,
        );
        const back = await tx.getAll("keys", null, undefined, { reverse: true });
        assertEqual(
          back.map((r) => r["k"]),
          [...expected].reverse(),
        );
        for (const k of expected) assertEqual((await tx.get("keys", k))?.["k"], k, `get ${JSON.stringify(k)}`);
      });
    }),
  );

  h.test("store: -0 and 0 are one key", () =>
    withStore(async (store) => {
      await store.write(["keys"], async (tx) => {
        await tx.put("keys", { k: -0, v: 1 });
        await tx.put("keys", { k: 0, v: 2 });
      });
      await store.read(["keys"], async (tx) => {
        assertEqual(await tx.count("keys"), 1);
        assertEqual((await tx.get("keys", 0))?.["v"], 2);
        assertEqual((await tx.get("keys", -0))?.["v"], 2);
      });
    }),
  );

  h.test("store: index ranges, prefixes, limit and reverse", () =>
    withStore(async (store) => {
      await seedItems(store);
      await store.read(["items"], async (tx) => {
        const by = async (range?: Parameters<typeof tx.getAll>[2], o?: Parameters<typeof tx.getAll>[3]): Promise<string[]> =>
          ids(await tx.getAll("items", "by_group", range, o));

        assertEqual(await by(), ["a", "b", "c", "f", "d", "e"], "index order; the row without values is left out");
        assertEqual(await by({ prefix: ["g1"] }), ["a", "b", "c"]);
        assertEqual(await by({ prefix: ["g1", 2] }), ["b"]);
        assertEqual(await by({ prefix: ["g"] }), [], "a prefix matches whole parts, not characters");
        assertEqual(await by({ prefix: ["g2"] }, { reverse: true }), ["e", "d"]);
        assertEqual(await by({ lower: ["g1", 2] }), ["b", "c", "f", "d", "e"]);
        assertEqual(await by({ lower: ["g1", 2], lowerOpen: true }), ["c", "f", "d", "e"]);
        assertEqual(await by({ upper: ["g1", 3] }), ["a", "b", "c"]);
        assertEqual(await by({ upper: ["g1", 3], upperOpen: true }), ["a", "b"]);
        assertEqual(await by({ lower: ["g1", 2], upper: ["g2", 1] }), ["b", "c", "f", "d"]);
        assertEqual(await by({ lower: ["g1", 2], upper: ["g2", 1], lowerOpen: true, upperOpen: true }), ["c", "f"]);
        assertEqual(await by({ lower: ["g9"], upper: ["g1"] }), [], "an empty range is empty");
        assertEqual(await by(undefined, { limit: 2 }), ["a", "b"]);
        assertEqual(await by(undefined, { reverse: true }), ["e", "d", "f", "c", "b", "a"]);
        assertEqual(await by(undefined, { reverse: true, limit: 2 }), ["e", "d"], "limit applies after the order");
        assertEqual(await by(undefined, { limit: 0 }), []);
        assertEqual(await by({ prefix: ["g1"] }, { limit: 5 }), ["a", "b", "c"]);

        // The primary key.
        assertEqual(ids(await tx.getAll("items", null, { lower: "b", upper: "d" })), ["b", "c", "d"]);
        assertEqual(ids(await tx.getAll("items", null, { lower: "b", lowerOpen: true, upper: "d", upperOpen: true })), ["c"]);
        assertEqual(ids(await tx.getAll("items", null, undefined, { limit: 3, reverse: true })), ["x", "f", "e"]);
      });
    }),
  );

  h.test("store: rows that tie on an index value come in primary key order", () =>
    withStore(async (store) => {
      await store.write(["items"], async (tx) => {
        for (const id of ["m", "z", "a"]) await tx.put("items", { id, tag: "t" });
        await tx.put("items", { id: "q", tag: "u" });
      });
      await store.read(["items"], async (tx) => {
        assertEqual(ids(await tx.getAll("items", "by_tag")), ["a", "m", "z", "q"]);
        assertEqual(ids(await tx.getAll("items", "by_tag", undefined, { reverse: true })), ["q", "z", "m", "a"]);
        assertEqual(ids(await tx.getAll("items", "by_tag", { lower: "t", upper: "t" })), ["a", "m", "z"]);
      });
    }),
  );

  h.test("store: prefix ranges on a compound primary key", () =>
    withStore(async (store) => {
      await store.write(["pairs"], async (tx) => {
        for (const [a, b] of [["room1", 1], ["room1", 2], ["room1", 10], ["room2", 1], ["room10", 5]] as const) {
          await tx.put("pairs", { a, b });
        }
      });
      await store.read(["pairs"], async (tx) => {
        const keys = async (range: Parameters<typeof tx.getAll>[2]): Promise<unknown[]> =>
          (await tx.getAll("pairs", null, range)).map((r) => [r["a"], r["b"]]);
        assertEqual(await keys(undefined), [["room1", 1], ["room1", 2], ["room1", 10], ["room10", 5], ["room2", 1]]);
        assertEqual(await keys({ prefix: ["room1"] }), [["room1", 1], ["room1", 2], ["room1", 10]]);
        assertEqual(await keys({ prefix: ["room1", 2] }), [["room1", 2]]);
        assertEqual(await keys({ lower: ["room1", 2], upper: ["room1", 10] }), [["room1", 2], ["room1", 10]]);
        assertEqual(await tx.count("pairs", null, { prefix: ["room1"] }), 3);
      });
    }),
  );

  h.test("store: count with and without a range", () =>
    withStore(async (store) => {
      await seedItems(store);
      await store.read(["items"], async (tx) => {
        assertEqual(await tx.count("items"), 7);
        assertEqual(await tx.count("items", null), 7);
        assertEqual(await tx.count("items", "by_group"), 6, "the row without index values is not in the index");
        assertEqual(await tx.count("items", "by_group", { prefix: ["g1"] }), 3);
        assertEqual(await tx.count("items", "by_group", { lower: ["g1", 3], upper: ["g2", 1], lowerOpen: true }), 2);
        assertEqual(await tx.count("items", null, { lower: "c" }), 5);
        assertEqual(await tx.count("items", "by_group", { prefix: ["nobody"] }), 0);
      });
    }),
  );

  h.test("store: deleteRange removes the rows in a range", () =>
    withStore(async (store) => {
      await seedItems(store);
      await store.write(["items"], async (tx) => {
        await tx.deleteRange("items", "by_group", { prefix: ["g2"] });
        assertEqual(await tx.count("items"), 5);
      });
      assertEqual(
        ids(await store.read(["items"], (tx) => tx.getAll("items", null))),
        ["a", "b", "c", "f", "x"],
      );
      await store.write(["items"], (tx) => tx.deleteRange("items", null, { lower: "b", upper: "c" }));
      assertEqual(ids(await store.read(["items"], (tx) => tx.getAll("items", null))), ["a", "f", "x"]);
    }),
  );

  // ── Missing index values ────────────────────────────────────────────────────────────────────

  h.test("store: a row whose index value is missing, null or invalid is left out of that index", () =>
    withStore(async (store) => {
      await store.write(["items"], async (tx) => {
        await tx.put("items", { id: "ok", tag: "t" });
        await tx.put("items", { id: "missing" });
        await tx.put("items", { id: "null", tag: null });
        await tx.put("items", { id: "object", tag: { a: 1 } });
        await tx.put("items", { id: "bool", tag: true });
        await tx.put("items", { id: "nan", tag: Number.NaN });
        // Compound index ["group", "n"]: one bad part leaves the row out.
        await tx.put("items", { id: "half", group: "g", n: null });
        await tx.put("items", { id: "full", group: "g", n: 1 });
        // Dotted path "x.y".
        await tx.put("items", { id: "nopath", x: null });
        await tx.put("items", { id: "path", x: { y: 5 } });
      });
      await store.read(["items"], async (tx) => {
        assertEqual(await tx.count("items"), 10, "every row is in the table");
        assertEqual(ids(await tx.getAll("items", "by_tag")), ["ok"]);
        assertEqual(await tx.count("items", "by_tag"), 1);
        assertEqual(ids(await tx.getAll("items", "by_group")), ["full"]);
        assertEqual(ids(await tx.getAll("items", "by_path")), ["path"]);
      });
      // Giving a row a valid value adds it; taking the value away removes it.
      await store.write(["items"], async (tx) => {
        await tx.put("items", { id: "missing", tag: "s" });
        await tx.put("items", { id: "ok" });
      });
      assertEqual(ids(await store.read(["items"], (tx) => tx.getAll("items", "by_tag"))), ["missing"]);
    }),
  );

  // ── Reopen, upgrade, rollback ───────────────────────────────────────────────────────────────

  h.test("store: data survives close and reopen", async () => {
    const name = uniqueName();
    const first = await open(name, SCHEMA_V1);
    try {
      await seedItems(first);
      await first.close();
      const second = await open(name, SCHEMA_V1);
      try {
        assertEqual(ids(await second.read(["items"], (tx) => tx.getAll("items", "by_group"))), ["a", "b", "c", "f", "d", "e"]);
      } finally {
        await second.destroy();
      }
    } finally {
      await first.destroy();
    }
  });

  h.test("store: destroy deletes the data", async () => {
    const name = uniqueName();
    const first = await open(name, SCHEMA_V1);
    await seedItems(first);
    await first.destroy();
    const second = await open(name, SCHEMA_V1);
    try {
      assertEqual(await second.read(["items"], (tx) => tx.count("items")), 0);
    } finally {
      await second.destroy();
    }
    if (opts.probe !== undefined) assertEqual(await opts.probe(name), null, "no store after destroy");
  });

  h.test("store: a version bump adds an index, a table and drops a table, and keeps rows", async () => {
    const name = uniqueName();
    const kept = Object.entries(TABLES_V1).filter(([table]) => table !== "blobs");
    const v2: VersionDef = {
      version: 2,
      tables: {
        ...Object.fromEntries(kept),
        items: { key: "id", indexes: { by_group: ["group", "n"], by_tag: "tag", by_path: "x.y", by_n: "n" } },
        extra: { key: "id" },
      },
    };
    const schema2: StoreSchema = { version: 2, history: [{ version: 1, tables: TABLES_V1 }, v2] };

    const old = await open(name, SCHEMA_V1);
    let heard = 0;
    old.onVersionChange?.(() => {
      heard += 1;
    });
    await seedItems(old);
    const store = await open(name, schema2);
    try {
      if (old.onVersionChange !== undefined) assertEqual(heard, 1, "the older connection hears versionchange");
      await store.read(["items", "extra"], async (tx) => {
        assertEqual(await tx.count("items"), 7, "rows are kept");
        assertEqual(ids(await tx.getAll("items", "by_n")), ["a", "d", "f", "b", "e", "c"], "the new index covers old rows");
        assertEqual(ids(await tx.getAll("items", "by_group", { prefix: ["g2"] })), ["d", "e"], "old indexes still work");
        assertEqual(await tx.count("extra"), 0);
      });
      await store.write(["extra"], (tx) => tx.put("extra", { id: "new" }));
      await assertRejects(store.read(["blobs"], (tx) => tx.count("blobs")), undefined, "a dropped table is gone");
    } finally {
      await store.destroy();
      await old.close();
    }
  });

  h.test("store: upgrade steps clear the cache and rewrite outbox rows, in version order", async () => {
    const name = uniqueName();
    const v1 = STORE_SCHEMA.history[0] as VersionDef;
    const withHistory = (...later: VersionDef[]): StoreSchema => ({
      version: later.length === 0 ? 1 : (later[later.length - 1] as VersionDef).version,
      history: [v1, ...later],
    });
    const first = await open(name, withHistory());
    await first.write(
      ["meta", "rooms", "tombstones", "messages", "hidden_messages", "outbox", "outbox_files"],
      async (tx) => {
        await tx.put("meta", { name: "sync_cursor", value: "c1" });
        await tx.put("meta", { name: "server", value: { feature_level: 5 } });
        await tx.put("meta", { name: "installation_id", value: "inst" });
        await tx.put("rooms", { room_id: "room1", server: {}, local: { archived_key: 0, activity_key: "" } });
        await tx.put("tombstones", { room_id: "room2", version: 3 });
        await tx.put("messages", { room_id: "room1", sequence: 1, id: "m1", sender_id: "u1", client_message_id: "c1" });
        await tx.put("hidden_messages", { room_id: "room1", message_id: "m9" });
        await tx.put("outbox", { op_id: "o1", room_id: "room1", status: "queued", next_attempt_at: 5, created_at: 1, extra: "keep" });
        await tx.put("outbox", { op_id: "o2", room_id: "room1", status: "failed", next_attempt_at: 9, created_at: 2 });
        await tx.put("outbox_files", { file_id: "f1", op_id: "o1" });
      },
    );
    await first.close();

    const v2: VersionDef = {
      version: 2,
      tables: v1.tables,
      steps: { clearCache: true, outbox: (row) => ({ ...row, added: 1 }) as typeof row },
    };
    const v3: VersionDef = {
      version: 3,
      tables: v1.tables,
      steps: { outbox: (row) => ({ ...row, derived: ((row as unknown as { added: number }).added ?? 0) + 1 }) as typeof row },
    };
    const second = await open(name, withHistory(v2, v3));
    try {
      await second.read(
        ["meta", "rooms", "tombstones", "messages", "hidden_messages", "outbox", "outbox_files"],
        async (tx) => {
          assertEqual(await tx.count("rooms"), 0, "rooms cleared");
          assertEqual(await tx.count("tombstones"), 0, "tombstones cleared");
          assertEqual(await tx.count("messages"), 0, "messages cleared");
          assertEqual(await tx.get("meta", "sync_cursor"), undefined, "sync cursor cleared");
          assertEqual(await tx.get("meta", "server"), undefined, "server reply cleared");
          assertEqual((await tx.get("meta", "installation_id"))?.["value"], "inst", "persistent meta kept");
          assertEqual(await tx.count("hidden_messages"), 1, "hidden messages kept");
          assertEqual(await tx.count("outbox_files"), 1, "kept files kept");
          assertEqual(
            await tx.getAll("outbox", null),
            [
              { op_id: "o1", room_id: "room1", status: "queued", next_attempt_at: 5, created_at: 1, extra: "keep", added: 1, derived: 2 },
              { op_id: "o2", room_id: "room1", status: "failed", next_attempt_at: 9, created_at: 2, added: 1, derived: 2 },
            ],
            "outbox rows rewritten by both versions, in order, keeping unknown fields",
          );
          const queued = await tx.getAll("outbox", "by_status", { prefix: ["queued"] });
          assertEqual(queued.map((r) => r["op_id"]), ["o1"], "outbox index intact");
        },
      );
    } finally {
      await second.destroy();
    }
  });

  h.test("store: a failed upgrade leaves the store at its old version", async () => {
    const name = uniqueName();
    const first = await open(name, SCHEMA_V1);
    await seedItems(first);
    await first.write(["outbox"], (tx) => tx.put("outbox", { op_id: "o1", status: "queued" }));
    await first.close();
    const failing: StoreSchema = {
      version: 2,
      history: [
        { version: 1, tables: TABLES_V1 },
        {
          version: 2,
          tables: TABLES_V1,
          steps: {
            outbox: () => {
              throw new Error("bad transform");
            },
          },
        },
      ],
    };
    await assertRejects(open(name, failing), undefined, "the upgrade fails");
    const again = await open(name, SCHEMA_V1);
    try {
      assertEqual(await again.read(["items"], (tx) => tx.count("items")), 7, "rows are still there");
      assertEqual(await again.read(["outbox"], (tx) => tx.get("outbox", "o1")), { op_id: "o1", status: "queued" });
    } finally {
      await again.destroy();
    }
  });

  h.test("store: a stored version higher than the code's gives store_too_new", async () => {
    const name = uniqueName();
    const schema2: StoreSchema = {
      version: 2,
      history: [
        { version: 1, tables: TABLES_V1 },
        { version: 2, tables: { ...TABLES_V1, extra: { key: "id" } } },
      ],
    };
    const newer = await open(name, schema2);
    try {
      await newer.write(["items"], (tx) => tx.put("items", { id: "a" }));
      await newer.close();
      await assertRejects(open(name, SCHEMA_V1), hasCode("store_too_new"), "older code refuses the newer store");
      // The refusal changed nothing.
      const again = await open(name, schema2);
      try {
        assertEqual(await again.read(["items"], (tx) => tx.count("items")), 1);
      } finally {
        await again.close();
      }
    } finally {
      const cleanup = await open(name, schema2);
      await cleanup.destroy();
    }
  });

  const probe = opts.probe;
  if (probe !== undefined) {
    h.test("store: probeStore reads the version and the outbox count without opening for upgrade", async () => {
      const name = uniqueName();
      assertEqual(await probe(name), null, "no store yet");
      assertEqual(await probe(name), null, "probing creates nothing");
      const first = await open(name, SCHEMA_V1);
      await first.write(["outbox"], async (tx) => {
        await tx.put("outbox", { op_id: "o1", status: "queued" });
        await tx.put("outbox", { op_id: "o2", status: "done" });
      });
      await first.close();
      assertEqual(await probe(name), { version: 1, outboxCount: 2 });
      // Probing a store that needs an upgrade does not upgrade it.
      const schema2: StoreSchema = {
        version: 2,
        history: [
          { version: 1, tables: TABLES_V1 },
          { version: 2, tables: { ...TABLES_V1, extra: { key: "id" } } },
        ],
      };
      assertEqual(await probe(name), { version: 1, outboxCount: 2 });
      const second = await open(name, schema2);
      await second.close();
      assertEqual(await probe(name), { version: 2, outboxCount: 2 });
      const last = await open(name, schema2);
      await last.destroy();
      assertEqual(await probe(name), null, "no store after destroy");
    });
  }

  // ── Blobs ───────────────────────────────────────────────────────────────────────────────────

  if (opts.blobs === true) {
    h.test("store: a Blob comes back as a Blob", () =>
      withStore(async (store) => {
        await store.write(["blobs"], (tx) =>
          // The cast: React Native's global typings ask for `lastModified` in the options, and a program that
          // imports `react-native` (a native app's scenario screen) type-checks this file with them.
          tx.put("blobs", { id: "f1", data: new Blob(["hello"], { type: "text/plain" } as ConstructorParameters<typeof Blob>[1]), name: "a.txt" }),
        );
        const row = await store.read(["blobs"], (tx) => tx.get("blobs", "f1"));
        const data = row?.["data"];
        assert(data instanceof Blob, "the stored value is a Blob");
        assertEqual(data.size, 5);
        assertEqual(data.type, "text/plain");
        assertEqual(await data.text(), "hello");
        assertEqual(row?.["name"], "a.txt");
      }),
    );
  }
}
