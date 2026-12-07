import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { storeSuite } from "@narada/adapter-tests";
import { vitestHost } from "@narada/adapter-tests/vitest";
import { STORE_SCHEMA } from "@narada/core/adapter";
import { expoSqliteStore } from "../src/store";
import * as sqlite from "./mocks/expo-sqlite";

// The adapter-tests store suite on the expo-sqlite driver, with `expo-sqlite` replaced by a stand-in
// over Node's built-in SQLite. It proves the driver turns each statement into the right expo-sqlite
// call; that the real module behaves like the stand-in is what the device runs check (Group 17).
describe("store conformance on the expo-sqlite driver (Node SQLite stand-in)", () => {
  const store = expoSqliteStore();
  storeSuite(vitestHost(), store.openStore, { probe: store.probeStore });
});

const file = (name: string): string => join(sqlite.defaultDatabaseDirectory, name);

beforeEach(sqlite.reset);

describe("the expo-sqlite driver", () => {
  it("opens every connection as its own, so closing a probe never closes the store in use", async () => {
    const adapter = expoSqliteStore();
    const open = await adapter.openStore("store1", STORE_SCHEMA);
    expect(await adapter.probeStore("store1")).toEqual({ version: 1, outboxCount: 0 });
    await open.write(["meta"], (tx) => tx.put("meta", { name: "a", value: 1 })); // still open after the probe
    expect(sqlite.control.opened.length).toBeGreaterThanOrEqual(2);
    expect(sqlite.control.opened.every((o) => o.options["useNewConnection"] === true)).toBe(true);
    await open.destroy();
  });

  it("probeStore does not create a database that is not there", async () => {
    const adapter = expoSqliteStore();
    expect(await adapter.probeStore("nothing")).toBeNull();
    expect(existsSync(file("nothing"))).toBe(false);
    expect(sqlite.control.opened).toEqual([]);
  });

  it("deleteStore deletes the file, and a store that was never made is not an error", async () => {
    const adapter = expoSqliteStore();
    const open = await adapter.openStore("store1", STORE_SCHEMA);
    await open.write(["meta"], (tx) => tx.put("meta", { name: "a", value: 1 }));
    await adapter.deleteStore("store1");
    expect(sqlite.control.deleted).toEqual(["store1"]);
    expect(existsSync(file("store1"))).toBe(false);
    await adapter.deleteStore("store1");
    await adapter.deleteStore("never-made");
    expect(sqlite.control.deleted).toEqual(["store1"]); // expo's delete fails for a missing file, so it is not called
  });

  it("starts each write with BEGIN IMMEDIATE and ends it with COMMIT, or ROLLBACK", async () => {
    const adapter = expoSqliteStore();
    const open = await adapter.openStore("store1", STORE_SCHEMA);
    sqlite.control.statements.length = 0;
    await open.write(["meta"], (tx) => tx.put("meta", { name: "a", value: 1 }));
    await open.write(["meta"], () => Promise.reject(new Error("boom"))).catch(() => undefined);
    expect(sqlite.control.statements.filter((s) => /^(BEGIN|COMMIT|ROLLBACK)/.test(s))).toEqual(["BEGIN IMMEDIATE", "COMMIT", "BEGIN IMMEDIATE", "ROLLBACK"]);
    await open.destroy();
  });
});

describe("the SQLCipher key", () => {
  it("is the first statement on the connection, quoted, for the store and for the probe", async () => {
    sqlite.control.sqlcipher = true;
    const adapter = expoSqliteStore({ encryptionKey: "pass'phrase" });
    const open = await adapter.openStore("store1", STORE_SCHEMA);
    expect(sqlite.control.statements[0]).toBe("PRAGMA key = 'pass''phrase'");
    await open.close();
    sqlite.control.statements.length = 0;
    expect(await adapter.probeStore("store1")).toEqual({ version: 1, outboxCount: 0 });
    expect(sqlite.control.statements[0]).toBe("PRAGMA key = 'pass''phrase'");
    expect(sqlite.control.keys).toEqual(["pass'phrase", "pass'phrase"]);
    await adapter.deleteStore("store1");
  });

  it("refuses to open when expo-sqlite is built without SQLCipher, and writes nothing", async () => {
    const adapter = expoSqliteStore({ encryptionKey: "secret" });
    await expect(adapter.openStore("store1", STORE_SCHEMA)).rejects.toThrow(/SQLCipher/);
    expect(sqlite.control.statements.some((s) => /CREATE TABLE|INSERT/.test(s))).toBe(false);
    await expect(adapter.probeStore("store1")).rejects.toThrow(/SQLCipher/); // the probe refuses the same way
  });

  it("sends no key when none is given", async () => {
    const adapter = expoSqliteStore();
    const open = await adapter.openStore("store1", STORE_SCHEMA);
    expect(sqlite.control.statements.some((s) => /PRAGMA key/.test(s))).toBe(false);
    await open.destroy();
  });
});
