// Upgrade steps and the rollback rule (see the design, "Store schema", "Upgrades").

import type { RuntimeAdapter } from "../adapter";
import { CACHE_META_KEYS, CACHE_TABLES } from "./schema";
import { StoreError } from "./types";
import type { OutboxEntry, Row, Store, StoreSchema, WriteTx } from "./types";

/**
 * Runs the steps of every version in the history after `from`, up to and including `to`, in order,
 * through `tx`. Rows that no step names are kept.
 *
 * Dexie calls it from each `version(v).upgrade()` with the previous and the new version; a SQL
 * adapter calls it once inside its migration transaction with the stored version and the code's.
 * It takes the schema because the steps live in the history.
 */
export async function runSteps(tx: WriteTx, schema: StoreSchema, from: number, to: number): Promise<void> {
  for (const def of schema.history) {
    if (def.version <= from || def.version > to || def.steps === undefined) continue;
    const { clearCache, outbox } = def.steps;
    if (clearCache === true) {
      for (const table of CACHE_TABLES) {
        if (def.tables[table] !== undefined) await tx.clear(table);
      }
      if (def.tables["meta"] !== undefined) {
        for (const name of CACHE_META_KEYS) await tx.delete("meta", name);
      }
    }
    if (outbox !== undefined && def.tables["outbox"] !== undefined) {
      for (const row of await tx.getAll("outbox", null)) {
        await tx.put("outbox", outbox(row as unknown as OutboxEntry) as unknown as Row);
      }
    }
  }
}

/** Throws a TypeError when a schema is malformed. Every adapter calls it first. */
export function validateSchema(schema: StoreSchema): void {
  const { history } = schema;
  const last = history[history.length - 1];
  if (last === undefined) throw new TypeError("a store schema needs at least one version");
  if (schema.version !== last.version) throw new TypeError("schema.version must be the last history version");
  let previous = 0;
  for (const def of history) {
    if (!Number.isInteger(def.version) || def.version <= previous) {
      throw new TypeError("schema history versions must be positive integers in ascending order");
    }
    previous = def.version;
    for (const [table, tableDef] of Object.entries(def.tables)) {
      assertKeyPath(tableDef.key, `${table} key`);
      for (const [index, path] of Object.entries(tableDef.indexes ?? {})) {
        assertKeyPath(path, `${table} index ${index}`);
      }
    }
  }
}

function assertKeyPath(path: string | string[], what: string): void {
  const parts = typeof path === "string" ? [path] : path;
  if (typeof path !== "string" && path.length < 2) throw new TypeError(`${what}: a compound key path needs two parts`);
  if (parts.some((p) => p === "")) throw new TypeError(`${what}: empty key path`);
}

/** The table map at `version`, or at the last version before it. */
export function tablesAt(schema: StoreSchema, version: number): StoreSchema["history"][number]["tables"] {
  let found = schema.history[0]?.tables ?? {};
  for (const def of schema.history) {
    if (def.version <= version) found = def.tables;
  }
  return found;
}

function isTooNew(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "store_too_new";
}

function tooNew(stored: number, code: number): StoreError {
  return new StoreError(
    "store_too_new",
    `the stored data has store version ${stored}, newer than this SDK's version ${code}`,
  );
}

/**
 * Opens the store, applying the rollback rule. When the stored version is higher than the code's
 * the store is not opened for upgrade: with an empty outbox the database is deleted and recreated
 * (only the cache is lost), otherwise this throws `store_too_new`, so queued writes are never
 * dropped silently. The same happens when the engine itself refuses to open a newer store.
 */
export async function openStoreWithRollback(
  adapter: Pick<RuntimeAdapter, "openStore" | "probeStore" | "deleteStore">,
  name: string,
  schema: StoreSchema,
): Promise<Store> {
  const stored = await adapter.probeStore(name);
  if (stored !== null && stored.version > schema.version) {
    if (stored.outboxCount > 0) throw tooNew(stored.version, schema.version);
    await adapter.deleteStore(name);
  }
  try {
    return await adapter.openStore(name, schema);
  } catch (err) {
    if (!isTooNew(err)) throw err;
    // The engine noticed a newer store that the probe did not (a race, or a probe that cannot
    // read it). Apply the same rule once.
    const again = await adapter.probeStore(name);
    if (again === null || again.outboxCount > 0) throw err;
    await adapter.deleteStore(name);
    return adapter.openStore(name, schema);
  }
}
