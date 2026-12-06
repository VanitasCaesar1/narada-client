// An in-memory store for unit tests only. It is not exported to apps.
//
// It follows IndexedDB's rules, so a test that passes here means the same on Dexie: a write commits
// everything or nothing, keys sort the IndexedDB way, a row whose index value is not a valid key is
// left out of that index, a read sees only committed rows and sees every write that was started
// before it. It is more lenient in one way: a write may await things other than the transaction.
// Databases live in a module-level registry keyed by name, so closing and reopening keeps the data.

import {
  StoreError,
  assertValidRange,
  compareKeys,
  isValidKey,
  keyAt,
  keyInRange,
} from "./types";
import type {
  GetAllOptions,
  Key,
  KeyRange,
  ReadTx,
  Row,
  Store,
  StoreSchema,
  TableDef,
  TableName,
  WriteTx,
} from "./types";
import { runSteps, validateSchema } from "./upgrade";

interface Entry {
  key: Key;
  row: Row;
}
/** Keyed by the JSON text of the primary key. Never mutated once committed. */
type TableData = Map<string, Entry>;
type TableDefs = Record<TableName, TableDef>;

interface MemoryDb {
  version: number;
  schema: StoreSchema;
  tables: Map<TableName, TableData>;
  connections: Set<MemoryStore>;
  /** Completes when the last started write is done. */
  tail: Promise<void>;
}

const databases = new Map<string, MemoryDb>();

const identity = (key: Key): string => JSON.stringify(key);

function lastTables(schema: StoreSchema): TableDefs {
  return schema.history[schema.history.length - 1]?.tables ?? {};
}

class MemoryTx implements WriteTx {
  active = true;
  private readonly data: Map<TableName, TableData>;
  private readonly defs: TableDefs;
  private readonly scope: ReadonlySet<TableName>;

  constructor(data: Map<TableName, TableData>, defs: TableDefs, scope: ReadonlySet<TableName>) {
    this.data = data;
    this.defs = defs;
    this.scope = scope;
  }

  private table(name: TableName): { data: TableData; def: TableDef } {
    if (!this.active) throw new Error("the transaction has finished");
    const data = this.data.get(name);
    const def = this.defs[name];
    if (!this.scope.has(name) || data === undefined || def === undefined) {
      throw new Error(`table "${name}" is not in this transaction`);
    }
    return { data, def };
  }

  private indexPath(def: TableDef, table: TableName, index: string | null): TableDef["key"] {
    if (index === null) return def.key;
    const path = def.indexes?.[index];
    if (path === undefined) throw new Error(`table "${table}" has no index "${index}"`);
    return path;
  }

  private select(table: TableName, index: string | null, range: KeyRange | undefined) {
    const { data, def } = this.table(table);
    assertValidRange(range);
    const path = this.indexPath(def, table, index);
    const found: { indexKey: Key; entry: Entry }[] = [];
    for (const entry of data.values()) {
      const indexKey = index === null ? entry.key : keyAt(entry.row, path);
      if (indexKey === undefined || !keyInRange(indexKey, range)) continue;
      found.push({ indexKey, entry });
    }
    found.sort((a, b) => compareKeys(a.indexKey, b.indexKey) || compareKeys(a.entry.key, b.entry.key));
    return found;
  }

  async get(table: TableName, key: Key): Promise<Row | undefined> {
    const { data } = this.table(table);
    if (!isValidKey(key)) throw new TypeError("invalid key");
    const entry = data.get(identity(key));
    return entry === undefined ? undefined : structuredClone(entry.row);
  }

  async getAll(table: TableName, index: string | null, range?: KeyRange, opts?: GetAllOptions): Promise<Row[]> {
    let rows = this.select(table, index, range);
    if (opts?.reverse === true) rows = rows.reverse();
    if (opts?.limit !== undefined) rows = rows.slice(0, Math.max(0, opts.limit));
    return rows.map((r) => structuredClone(r.entry.row));
  }

  async count(table: TableName, index?: string | null, range?: KeyRange): Promise<number> {
    return this.select(table, index ?? null, range).length;
  }

  async put(table: TableName, row: Row): Promise<void> {
    const { data, def } = this.table(table);
    const key = keyAt(row, def.key);
    if (key === undefined) throw new TypeError(`row for "${table}" has no valid primary key`);
    data.set(identity(key), { key, row: structuredClone(row) });
  }

  async delete(table: TableName, key: Key): Promise<void> {
    const { data } = this.table(table);
    if (!isValidKey(key)) throw new TypeError("invalid key");
    data.delete(identity(key));
  }

  async deleteRange(table: TableName, index: string | null, range: KeyRange): Promise<void> {
    const { data } = this.table(table);
    for (const { entry } of this.select(table, index, range)) data.delete(identity(entry.key));
  }

  async clear(table: TableName): Promise<void> {
    this.table(table).data.clear();
  }
}

class MemoryStore implements Store {
  closed = false;
  private readonly name: string;
  private readonly db: MemoryDb;
  private readonly listeners = new Set<() => void>();

  constructor(name: string, db: MemoryDb) {
    this.name = name;
    this.db = db;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("the store is closed");
  }

  async read<T>(tables: TableName[], fn: (tx: ReadTx) => Promise<T>): Promise<T> {
    this.assertOpen();
    // Wait for the writes started before this read, then see exactly what they committed.
    await this.db.tail;
    this.assertOpen();
    const data = new Map<TableName, TableData>();
    for (const t of tables) {
      const d = this.db.tables.get(t);
      if (d !== undefined) data.set(t, d);
    }
    const tx = new MemoryTx(data, lastTables(this.db.schema), new Set(tables));
    try {
      return await fn(tx);
    } finally {
      tx.active = false;
    }
  }

  write<T>(tables: TableName[], fn: (tx: WriteTx) => Promise<T>): Promise<T> {
    try {
      this.assertOpen();
    } catch (err) {
      return Promise.reject(err);
    }
    const db = this.db;
    const run = db.tail.then(async () => {
      this.assertOpen();
      const working = new Map<TableName, TableData>();
      for (const t of tables) {
        const d = db.tables.get(t);
        if (d !== undefined) working.set(t, new Map(d));
      }
      const tx = new MemoryTx(working, lastTables(db.schema), new Set(tables));
      try {
        const result = await fn(tx);
        for (const [t, d] of working) db.tables.set(t, d);
        return result;
      } finally {
        tx.active = false;
      }
    });
    db.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  onVersionChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Another connection opened a newer version: tell the owner, and close. */
  versionChange(): void {
    this.closed = true;
    this.db.connections.delete(this);
    for (const cb of this.listeners) cb();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.db.connections.delete(this);
  }

  async destroy(): Promise<void> {
    await this.close();
    if (databases.get(this.name) === this.db) await deleteMemoryStore(this.name);
  }
}

function storedVersion(db: MemoryDb): number {
  const value = db.tables.get("meta")?.get(identity("schema_version"))?.row["value"];
  return typeof value === "number" ? value : db.version;
}

function emptyTables(defs: TableDefs): Map<TableName, TableData> {
  return new Map(Object.keys(defs).map((t) => [t, new Map() as TableData]));
}

/** Makes `data` hold exactly the tables of `defs`: new tables empty, dropped tables gone. */
function reshape(data: Map<TableName, TableData>, defs: TableDefs): void {
  for (const t of [...data.keys()]) {
    if (defs[t] === undefined) data.delete(t);
  }
  for (const t of Object.keys(defs)) {
    if (!data.has(t)) data.set(t, new Map());
  }
}

async function upgrade(db: MemoryDb, schema: StoreSchema): Promise<void> {
  const from = db.version;
  const data = new Map(db.tables);
  let previous = from;
  for (const def of schema.history) {
    if (def.version <= from) continue;
    reshape(data, def.tables);
    // Copy each table that a step may write, so a failed upgrade leaves the database untouched.
    for (const [t, d] of data) data.set(t, new Map(d));
    const tx = new MemoryTx(data, def.tables, new Set(Object.keys(def.tables)));
    try {
      await runSteps(tx, schema, previous, def.version);
    } finally {
      tx.active = false;
    }
    previous = def.version;
  }
  for (const other of [...db.connections]) other.versionChange();
  db.tables = data;
  db.version = schema.version;
  db.schema = schema;
}

/** Opens (and creates or upgrades) the in-memory database `name`. */
export async function openMemoryStore(name: string, schema: StoreSchema): Promise<Store> {
  validateSchema(schema);
  let db = databases.get(name);
  if (db === undefined) {
    db = {
      version: schema.version,
      schema,
      tables: emptyTables(lastTables(schema)),
      connections: new Set(),
      tail: Promise.resolve(),
    };
    databases.set(name, db);
  } else {
    const stored = storedVersion(db);
    if (stored > schema.version) {
      throw new StoreError(
        "store_too_new",
        `the stored data has store version ${stored}, newer than this SDK's version ${schema.version}`,
      );
    }
    if (stored < schema.version) await upgrade(db, schema);
  }
  const store = new MemoryStore(name, db);
  db.connections.add(store);
  // Like the other adapters, record the version in meta on every open.
  const meta = db.tables.get("meta");
  if (meta !== undefined && meta.get(identity("schema_version"))?.row["value"] !== schema.version) {
    await store.write(["meta"], (tx) => tx.put("meta", { name: "schema_version", value: schema.version }));
  }
  return store;
}

/** The stored version and the outbox row count without opening for upgrade; null when none exists. */
export async function probeMemoryStore(name: string): Promise<{ version: number; outboxCount: number } | null> {
  const db = databases.get(name);
  if (db === undefined) return null;
  return { version: storedVersion(db), outboxCount: db.tables.get("outbox")?.size ?? 0 };
}

/** Deletes the database, closing every connection to it. */
export async function deleteMemoryStore(name: string): Promise<void> {
  const db = databases.get(name);
  if (db === undefined) return;
  for (const c of [...db.connections]) c.closed = true;
  db.connections.clear();
  databases.delete(name);
}
