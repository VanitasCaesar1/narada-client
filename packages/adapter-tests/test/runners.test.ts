import { describe, expect, it } from "vitest";
import { openMemoryStore, probeMemoryStore } from "../../core/src/store/memory";
import type { Store, StoreSchema } from "@narada/core/adapter";
import { AssertionError, assert, assertEqual, assertRejects, dumpRows, loadRows, storeSuite } from "../src/index";
import { plainRunner } from "../src/plain";

describe("assert", () => {
  it("throws AssertionError", () => {
    expect(() => assert(false, "nope")).toThrow(AssertionError);
    expect(() => assert(1)).not.toThrow();
  });

  it("assertEqual compares plain data deeply, and 0 apart from -0", () => {
    assertEqual({ a: [1, { b: "x" }] }, { a: [1, { b: "x" }] });
    expect(() => assertEqual({ a: 1 }, { a: 2 })).toThrow(AssertionError);
    expect(() => assertEqual([1], [1, 2])).toThrow(AssertionError);
    expect(() => assertEqual({ a: 1 }, { b: 1 })).toThrow(AssertionError);
    expect(() => assertEqual(0, -0)).toThrow(AssertionError);
    expect(() => assertEqual([], {})).toThrow(AssertionError);
    expect(() => assertEqual(null, undefined)).toThrow(AssertionError);
  });

  it("assertRejects returns the error, after the check", async () => {
    const error = await assertRejects(Promise.reject(new Error("x")), (e) => e instanceof Error);
    expect((error as Error).message).toBe("x");
    await expect(assertRejects(Promise.resolve(1))).rejects.toThrow(AssertionError);
    await expect(assertRejects(Promise.reject(new Error("x")), () => false)).rejects.toThrow(AssertionError);
  });
});

describe("plainRunner", () => {
  it("runs tests in order and reports failures as results", async () => {
    const { host, run } = plainRunner();
    const order: string[] = [];
    host.test("one", async () => {
      order.push("one");
    });
    host.test("two", async () => {
      order.push("two");
      throw new Error("broken");
    });
    host.test("three", async () => {
      order.push("three");
      throw "plain string";
    });
    host.test("four", async () => {
      order.push("four");
    });
    expect(await run()).toEqual([
      { name: "one", ok: true },
      { name: "two", ok: false, error: "broken" },
      { name: "three", ok: false, error: "plain string" },
      { name: "four", ok: true },
    ]);
    expect(order).toEqual(["one", "two", "three", "four"]);
  });
});

describe("storeSuite through the plain runner", () => {
  it("passes on a conforming store", async () => {
    const { host, run } = plainRunner();
    storeSuite(host, openMemoryStore, { probe: probeMemoryStore, blobs: true });
    const results = await run();
    expect(results.length).toBeGreaterThan(20);
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  it("leaves out the IndexedDB, probe and Blob cases unless asked", async () => {
    const all = plainRunner();
    storeSuite(all.host, openMemoryStore, { probe: probeMemoryStore, blobs: true, indexedDb: true });
    const bare = plainRunner();
    storeSuite(bare.host, openMemoryStore);
    const [a, b] = [await all.run(), await bare.run()];
    const extra = a.map((r) => r.name).filter((n) => !b.map((r) => r.name).includes(n));
    expect(extra.sort()).toEqual([
      "store: a Blob comes back as a Blob",
      "store: awaiting anything but the transaction fails (IndexedDB)",
      "store: probeStore reads the version and the outbox count without opening for upgrade",
    ]);
  });

  /** The memory store, made faulty in one way, to show that the suite notices. */
  function faulty(fault: (store: Store) => Store): (name: string, schema: StoreSchema) => Promise<Store> {
    return async (name, schema) => fault(await openMemoryStore(name, schema));
  }

  async function failures(open: (name: string, schema: StoreSchema) => Promise<Store>): Promise<string[]> {
    const { host, run } = plainRunner();
    storeSuite(host, open, { probe: probeMemoryStore });
    return (await run()).filter((r) => !r.ok).map((r) => r.name);
  }

  it("notices a write that swallows its callback's error", async () => {
    const names = await failures(
      faulty((store) => ({
        ...store,
        read: store.read.bind(store),
        write: (tables, fn) => store.write(tables, fn).catch(() => undefined as never),
        close: () => store.close(),
        destroy: () => store.destroy(),
      })),
    );
    expect(names).toContain("store: a write whose callback throws commits nothing");
  });

  it("notices getAll that ignores reverse", async () => {
    const names = await failures(
      faulty((store) => ({
        read: (tables, fn) => store.read(tables, (tx) => fn({ ...tx, get: tx.get.bind(tx), count: tx.count.bind(tx), getAll: (t, i, r, o) => tx.getAll(t, i, r, { ...o, reverse: false }) })),
        write: store.write.bind(store),
        close: () => store.close(),
        destroy: () => store.destroy(),
      })),
    );
    expect(names).toContain("store: index ranges, prefixes, limit and reverse");
    expect(names).toContain("store: keys of every kind sort the IndexedDB way");
  });

  it("notices a store that does not leave rows with invalid index values out of the index", async () => {
    const names = await failures(
      faulty((store) => ({
        read: store.read.bind(store),
        write: (tables, fn) =>
          store.write(tables, (tx) =>
            fn({
              ...tx,
              get: tx.get.bind(tx),
              getAll: tx.getAll.bind(tx),
              count: tx.count.bind(tx),
              delete: tx.delete.bind(tx),
              deleteRange: tx.deleteRange.bind(tx),
              clear: tx.clear.bind(tx),
              // Stores a null tag as an empty string, so the row ends up in the index.
              put: (table, row) => tx.put(table, row["tag"] === null ? { ...row, tag: "" } : row),
            }),
          ),
        close: () => store.close(),
        destroy: () => store.destroy(),
      })),
    );
    expect(names).toContain("store: a row whose index value is missing, null or invalid is left out of that index");
  });
});

describe("fixtures", () => {
  it("loadRows and dumpRows round trip a dump", async () => {
    const store = await openMemoryStore("fixtures-1", {
      version: 1,
      history: [{ version: 1, tables: { a: { key: "id" }, b: { key: "id" } } }],
    });
    const dump = { a: [{ id: "1" }, { id: "2" }], b: [{ id: "x", n: 1 }] };
    await loadRows(store, dump);
    expect(await dumpRows(store, ["a", "b"])).toEqual(dump);
    await store.destroy();
  });
});
