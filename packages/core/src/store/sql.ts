// The SQL mapping behind the store of every SQLite adapter (expo-sqlite, the NitroUI module, and the
// better-sqlite3 driver the tests use). See the design, "Store", "Store schema" and "Upgrades".
//
// Each table is a SQLite table with
//   "k"       the encoded primary key (TEXT PRIMARY KEY, COLLATE BINARY, see ./encoding.ts)
//   "row"     the row as JSON
//   "i_<name>" one TEXT column per index, holding the encoded index value, or NULL when the row has
//             no valid value there (so the row is left out of that index: range queries exclude NULL)
// and one SQLite index per declared index on ("i_<name>", "k"), which gives "rows that tie on an
// index value come in primary key order" for free.
//
// The version is `PRAGMA user_version`. A `write` is `BEGIN IMMEDIATE ... COMMIT`. A store is one
// connection and one async queue: every `read` and `write` waits its turn, so a reader never runs
// inside an open write and never sees uncommitted rows.

import type { RuntimeAdapter } from "../adapter";
import { encodeIndexValue, encodeKey } from "./encoding";
import { StoreError, assertValidRange, isValidKey, keyAt } from "./types";
import type { GetAllOptions, Key, KeyPath, KeyRange, ReadTx, Row, Store, StoreSchema, TableDef, TableName, WriteTx } from "./types";
import { runSteps, tablesAt, validateSchema } from "./upgrade";

/** What a statement parameter can be: the three kinds every SQLite binding can bind. */
export type SqlValue = string | number | null;

/**
 * One SQLite connection. The driver does no queuing and no transaction logic; `./sql.ts` does both.
 * `exists` and `remove` work by name and need no open connection.
 */
export interface SqlDriver {
  /** Runs a statement that returns no rows; resolves with the number of rows it changed. */
  exec(sql: string, params: SqlValue[]): Promise<number>;
  /** Runs a statement and resolves with its rows, each an object keyed by column name. */
  query(sql: string, params: SqlValue[]): Promise<Row[]>;
  /** `BEGIN IMMEDIATE`. */
  begin(): Promise<void>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  /** Opens (and creates) the database file `name` with the key and options the driver was made with. */
  open(name: string): Promise<void>;
  close(): Promise<void>;
  /** Whether the database file `name` exists, without creating it. */
  exists(name: string): Promise<boolean>;
  /** Deletes the database file `name` and its journal files. The connection must be closed. */
  remove(name: string): Promise<void>;
}

/** The three `RuntimeAdapter` members that a SQL engine provides. */
export type SqlStoreAdapter = Pick<RuntimeAdapter, "openStore" | "probeStore" | "deleteStore">;

// ── Naming ────────────────────────────────────────────────────────────────────────────────────

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NOOP = (): void => undefined;

function assertIdentifier(name: string, what: string): void {
  if (!IDENTIFIER.test(name) || name.toLowerCase().startsWith("sqlite_")) {
    throw new TypeError(`${what} "${name}" cannot be a SQL table or index name`);
  }
}

const quote = (identifier: string): string => `"${identifier}"`;
const indexColumn = (index: string): string => `i_${index}`;
const sqlIndexName = (table: string, index: string): string => `${table}__${index}`;

const KEY_COLUMN = "k";
const ROW_COLUMN = "row";

function keyPathText(path: KeyPath): string {
  return JSON.stringify(path);
}

// ── Table descriptions ───────────────────────────────────────────────────────────────────────

interface TableInfo {
  name: TableName;
  def: TableDef;
  /** The declared indexes, in declaration order. */
  indexes: [name: string, path: KeyPath][];
  putSql: string;
}

function describe(name: TableName, def: TableDef): TableInfo {
  assertIdentifier(name, "table");
  const indexes = Object.entries(def.indexes ?? {});
  for (const [index] of indexes) assertIdentifier(index, `index of table "${name}"`);
  const columns = [KEY_COLUMN, ROW_COLUMN, ...indexes.map(([index]) => indexColumn(index))];
  return {
    name,
    def,
    indexes,
    putSql: `INSERT OR REPLACE INTO ${quote(name)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
  };
}

function describeAll(tables: Record<TableName, TableDef>): Map<TableName, TableInfo> {
  return new Map(Object.entries(tables).map(([name, def]) => [name, describe(name, def)]));
}

/** `JSON.stringify` that refuses what JSON would silently change: a Blob, a Date, a Map, a typed array. */
function rowToJson(row: Row): string {
  return JSON.stringify(row, function (this: Record<string, unknown>, key: string, value: unknown) {
    // `value` has been through `toJSON` already (a Date is a string by now): look at what the row holds.
    const held = this[key];
    if (typeof held === "object" && held !== null && !Array.isArray(held)) {
      const prototype: unknown = Object.getPrototypeOf(held);
      if (prototype !== Object.prototype && prototype !== null) {
        throw new TypeError("a row holds a value that a SQL store cannot keep: only plain JSON values are stored");
      }
    }
    return value;
  });
}

// ── Ranges ────────────────────────────────────────────────────────────────────────────────────

/** Sorts after an encoded array whose last part ends there and before the same text continued. */
const AFTER_PARTS = "\u0002";

/**
 * The WHERE conditions (joined with AND) for `range` on `column`. An index column also excludes NULL,
 * which is what leaves a row without a valid index value out of the index.
 */
function rangeConditions(column: string, isIndex: boolean, range: KeyRange | undefined): { where: string[]; params: SqlValue[] } {
  assertValidRange(range);
  const col = quote(column);
  const where: string[] = isIndex ? [`${col} IS NOT NULL`] : [];
  const params: SqlValue[] = [];
  if (range === undefined) return { where, params };
  if (range.prefix !== undefined) {
    if (range.prefix.length === 0) return { where, params }; // every key starts with nothing
    // An encoded array "5" + parts, followed by the separator or the end: the keys that start with the
    // prefix are exactly [E, E + U+0002), because the next character is U+0001 or the end.
    const parts = encodeKey(range.prefix);
    if (range.prefix.length === 1) {
      // A scalar key counts as an array of one part (see keyInRange).
      where.push(`(${col} = ? OR (${col} >= ? AND ${col} < ?))`);
      params.push(encodeKey(range.prefix[0] as Key), parts, parts + AFTER_PARTS);
    } else {
      where.push(`${col} >= ? AND ${col} < ?`);
      params.push(parts, parts + AFTER_PARTS);
    }
    return { where, params };
  }
  if (range.lower !== undefined) {
    where.push(`${col} ${range.lowerOpen === true ? ">" : ">="} ?`);
    params.push(encodeKey(range.lower));
  }
  if (range.upper !== undefined) {
    where.push(`${col} ${range.upperOpen === true ? "<" : "<="} ?`);
    params.push(encodeKey(range.upper));
  }
  return { where, params };
}

// ── Transactions ──────────────────────────────────────────────────────────────────────────────

class SqlTx implements WriteTx {
  active = true;
  private readonly driver: SqlDriver;
  private readonly tables: ReadonlyMap<TableName, TableInfo>;
  private readonly scope: ReadonlySet<TableName>;

  constructor(driver: SqlDriver, tables: ReadonlyMap<TableName, TableInfo>, scope: ReadonlySet<TableName>) {
    this.driver = driver;
    this.tables = tables;
    this.scope = scope;
  }

  private table(name: TableName): TableInfo {
    if (!this.active) throw new Error("the transaction has finished");
    const info = this.tables.get(name);
    if (info === undefined || !this.scope.has(name)) throw new Error(`table "${name}" is not in this transaction`);
    return info;
  }

  /** The column to filter and order by: the primary key, or the index column. */
  private column(info: TableInfo, index: string | null): string {
    if (index === null) return KEY_COLUMN;
    if (!info.indexes.some(([name]) => name === index)) throw new Error(`table "${info.name}" has no index "${index}"`);
    return indexColumn(index);
  }

  private async rows(table: TableName, index: string | null, range: KeyRange | undefined, opts: GetAllOptions | undefined): Promise<Row[]> {
    const info = this.table(table);
    const column = this.column(info, index);
    const { where, params } = rangeConditions(column, index !== null, range);
    if (opts?.limit !== undefined && Math.max(0, opts.limit) === 0) return [];
    const direction = opts?.reverse === true ? " DESC" : "";
    const order = column === KEY_COLUMN ? quote(KEY_COLUMN) + direction : `${quote(column)}${direction}, ${quote(KEY_COLUMN)}${direction}`;
    let sql = `SELECT ${quote(ROW_COLUMN)} FROM ${quote(table)}`;
    if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
    sql += ` ORDER BY ${order}`;
    if (opts?.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(Math.floor(opts.limit));
    }
    const found = await this.driver.query(sql, params);
    return found.map((r) => JSON.parse(r[ROW_COLUMN] as string) as Row);
  }

  async get(table: TableName, key: Key): Promise<Row | undefined> {
    const info = this.table(table);
    if (!isValidKey(key)) throw new TypeError("invalid key");
    const found = await this.driver.query(`SELECT ${quote(ROW_COLUMN)} FROM ${quote(info.name)} WHERE ${quote(KEY_COLUMN)} = ?`, [encodeKey(key)]);
    const first = found[0];
    return first === undefined ? undefined : (JSON.parse(first[ROW_COLUMN] as string) as Row);
  }

  getAll(table: TableName, index: string | null, range?: KeyRange, opts?: GetAllOptions): Promise<Row[]> {
    return this.rows(table, index, range, opts);
  }

  async count(table: TableName, index?: string | null, range?: KeyRange): Promise<number> {
    const info = this.table(table);
    const column = this.column(info, index ?? null);
    const { where, params } = rangeConditions(column, index !== null && index !== undefined, range);
    let sql = `SELECT count(*) AS n FROM ${quote(table)}`;
    if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
    const found = await this.driver.query(sql, params);
    return Number(found[0]?.["n"] ?? 0);
  }

  async put(table: TableName, row: Row): Promise<void> {
    const info = this.table(table);
    const key = keyAt(row, info.def.key);
    if (key === undefined) throw new TypeError(`row for "${table}" has no valid primary key`);
    const json = rowToJson(row);
    await this.driver.exec(info.putSql, [
      encodeKey(key),
      json,
      ...info.indexes.map(([, path]) => encodeIndexValue(keyAt(row, path))),
    ]);
  }

  async delete(table: TableName, key: Key): Promise<void> {
    const info = this.table(table);
    if (!isValidKey(key)) throw new TypeError("invalid key");
    await this.driver.exec(`DELETE FROM ${quote(info.name)} WHERE ${quote(KEY_COLUMN)} = ?`, [encodeKey(key)]);
  }

  async deleteRange(table: TableName, index: string | null, range: KeyRange): Promise<void> {
    const info = this.table(table);
    const column = this.column(info, index);
    const { where, params } = rangeConditions(column, index !== null, range);
    let sql = `DELETE FROM ${quote(table)}`;
    if (where.length > 0) sql += ` WHERE ${where.join(" AND ")}`;
    await this.driver.exec(sql, params);
  }

  async clear(table: TableName): Promise<void> {
    const info = this.table(table);
    await this.driver.exec(`DELETE FROM ${quote(info.name)}`, []);
  }
}

// ── The store ─────────────────────────────────────────────────────────────────────────────────

class SqlStore implements Store {
  private readonly driver: SqlDriver;
  private readonly name: string;
  private readonly tables: ReadonlyMap<TableName, TableInfo>;
  private readonly connections: Set<SqlStore>;
  private readonly remove: (name: string) => Promise<void>;
  private tail: Promise<void> = Promise.resolve();
  private closing: Promise<void> | undefined;

  constructor(
    driver: SqlDriver,
    name: string,
    tables: ReadonlyMap<TableName, TableInfo>,
    connections: Set<SqlStore>,
    remove: (name: string) => Promise<void>,
  ) {
    this.driver = driver;
    this.name = name;
    this.tables = tables;
    this.connections = connections;
    this.remove = remove;
  }

  /** Runs `job` after every job queued before it. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    if (this.closing !== undefined) return Promise.reject(new Error("the store is closed"));
    const run = this.tail.then(job);
    this.tail = run.then(NOOP, NOOP);
    return run;
  }

  read<T>(tables: TableName[], fn: (tx: ReadTx) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      const tx = new SqlTx(this.driver, this.tables, new Set(tables));
      try {
        return await fn(tx);
      } finally {
        tx.active = false;
      }
    });
  }

  write<T>(tables: TableName[], fn: (tx: WriteTx) => Promise<T>): Promise<T> {
    return this.enqueue(async () => {
      await this.driver.begin();
      const tx = new SqlTx(this.driver, this.tables, new Set(tables));
      let result: T;
      try {
        result = await fn(tx);
      } catch (err) {
        tx.active = false;
        await this.driver.rollback().catch(NOOP);
        throw err;
      }
      tx.active = false;
      try {
        await this.driver.commit();
      } catch (err) {
        await this.driver.rollback().catch(NOOP);
        throw err;
      }
      return result;
    });
  }

  /** Refuses new work, lets the work already queued finish, then closes the connection. */
  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.tail;
      this.connections.delete(this);
      await this.driver.close();
    })();
    return this.closing;
  }

  async destroy(): Promise<void> {
    await this.close();
    await this.remove(this.name);
  }
}

// ── Opening, creating and upgrading ──────────────────────────────────────────────────────────

function tooNew(stored: number, code: number): StoreError {
  return new StoreError("store_too_new", `the stored data has store version ${stored}, newer than this SDK's version ${code}`);
}

async function readVersion(driver: SqlDriver): Promise<number> {
  const rows = await driver.query("PRAGMA user_version", []);
  return Number(rows[0]?.["user_version"] ?? 0);
}

function createTableSql(info: TableInfo): string[] {
  const columns = [
    `${quote(KEY_COLUMN)} TEXT NOT NULL PRIMARY KEY COLLATE BINARY`,
    `${quote(ROW_COLUMN)} TEXT NOT NULL`,
    ...info.indexes.map(([index]) => `${quote(indexColumn(index))} TEXT COLLATE BINARY`),
  ];
  return [
    `CREATE TABLE ${quote(info.name)} (${columns.join(", ")})`,
    ...info.indexes.map(([index]) => createIndexSql(info.name, index)),
  ];
}

function createIndexSql(table: string, index: string): string {
  return `CREATE INDEX ${quote(sqlIndexName(table, index))} ON ${quote(table)} (${quote(indexColumn(index))} COLLATE BINARY, ${quote(KEY_COLUMN)} COLLATE BINARY)`;
}

/** Fills the columns of freshly added indexes from the rows' JSON, a page of rows at a time. */
async function backfill(driver: SqlDriver, info: TableInfo, added: [string, KeyPath][]): Promise<void> {
  const set = added.map(([index]) => `${quote(indexColumn(index))} = ?`).join(", ");
  const update = `UPDATE ${quote(info.name)} SET ${set} WHERE ${quote(KEY_COLUMN)} = ?`;
  let after = ""; // every encoded key is longer than this
  for (;;) {
    const page = await driver.query(
      `SELECT ${quote(KEY_COLUMN)}, ${quote(ROW_COLUMN)} FROM ${quote(info.name)} WHERE ${quote(KEY_COLUMN)} > ? ORDER BY ${quote(KEY_COLUMN)} LIMIT 500`,
      [after],
    );
    for (const stored of page) {
      const key = stored[KEY_COLUMN] as string;
      const row = JSON.parse(stored[ROW_COLUMN] as string) as Row;
      const values = added.map(([, path]) => encodeIndexValue(keyAt(row, path)));
      if (values.some((v) => v !== null)) await driver.exec(update, [...values, key]);
      after = key;
    }
    if (page.length < 500) return;
  }
}

/** Changes the tables of `from` into those of `to`: tables created and dropped, indexes added and dropped. */
async function restructure(driver: SqlDriver, from: Record<TableName, TableDef>, to: Record<TableName, TableDef>, version: number): Promise<void> {
  const before = describeAll(from);
  const after = describeAll(to);
  for (const name of before.keys()) {
    if (!after.has(name)) await driver.exec(`DROP TABLE ${quote(name)}`, []);
  }
  for (const [name, info] of after) {
    const old = before.get(name);
    if (old === undefined) {
      for (const sql of createTableSql(info)) await driver.exec(sql, []);
      continue;
    }
    if (keyPathText(old.def.key) !== keyPathText(info.def.key)) {
      throw new TypeError(`the primary key of table "${name}" changes in version ${version}; a stored table cannot change its key`);
    }
    const oldIndexes = new Map(old.indexes.map(([index, path]) => [index, keyPathText(path)]));
    const newIndexes = new Map(info.indexes.map(([index, path]) => [index, keyPathText(path)]));
    for (const [index, path] of oldIndexes) {
      if (newIndexes.get(index) === path) continue;
      await driver.exec(`DROP INDEX ${quote(sqlIndexName(name, index))}`, []);
      await driver.exec(`ALTER TABLE ${quote(name)} DROP COLUMN ${quote(indexColumn(index))}`, []);
    }
    const added = info.indexes.filter(([index, path]) => oldIndexes.get(index) !== keyPathText(path));
    for (const [index] of added) {
      await driver.exec(`ALTER TABLE ${quote(name)} ADD COLUMN ${quote(indexColumn(index))} TEXT COLLATE BINARY`, []);
    }
    if (added.length > 0) await backfill(driver, info, added);
    for (const [index] of added) await driver.exec(createIndexSql(name, index), []);
  }
}

/**
 * Brings a freshly opened connection to `schema`: creates the tables of a new database, or runs the
 * steps of every later version in order, all in one transaction. A failure rolls everything back, so
 * the database stays at its old version.
 */
async function initialize(driver: SqlDriver, schema: StoreSchema): Promise<void> {
  const latest = tablesAt(schema, schema.version);
  await driver.begin();
  try {
    const stored = await readVersion(driver);
    if (stored > schema.version) throw tooNew(stored, schema.version);
    if (stored === 0) {
      for (const info of describeAll(latest).values()) {
        for (const sql of createTableSql(info)) await driver.exec(sql, []);
      }
    } else if (stored < schema.version) {
      let previousTables = tablesAt(schema, stored);
      let previousVersion = stored;
      for (const def of schema.history) {
        if (def.version <= stored) continue;
        await restructure(driver, previousTables, def.tables, def.version);
        const tables = describeAll(def.tables);
        const tx = new SqlTx(driver, tables, new Set(tables.keys()));
        try {
          await runSteps(tx, schema, previousVersion, def.version);
        } finally {
          tx.active = false;
        }
        previousTables = def.tables;
        previousVersion = def.version;
      }
    }
    if (stored !== schema.version) await driver.exec(`PRAGMA user_version = ${Math.floor(schema.version)}`, []);
    // Like the other adapters, record the version in meta on every open.
    if (latest["meta"] !== undefined) {
      const meta = describe("meta", latest["meta"]);
      const tx = new SqlTx(driver, new Map([["meta", meta]]), new Set(["meta"]));
      try {
        const row = await tx.get("meta", "schema_version");
        if (row?.["value"] !== schema.version) await tx.put("meta", { name: "schema_version", value: schema.version });
      } finally {
        tx.active = false;
      }
    }
    await driver.commit();
  } catch (err) {
    await driver.rollback().catch(NOOP);
    throw err;
  }
}

/**
 * The store functions of a SQL engine. `createDriver` returns a fresh, unopened connection each time
 * it is called: every open store has its own, so a store is one connection and one queue.
 */
export function sqlStoreAdapter(createDriver: () => SqlDriver): SqlStoreAdapter {
  const open = new Map<string, Set<SqlStore>>();

  async function deleteStore(name: string): Promise<void> {
    // Close this process's connections first: a deleted file under an open connection is a crash waiting.
    for (const store of [...(open.get(name) ?? [])]) await store.close();
    open.delete(name);
    await createDriver().remove(name);
  }

  return {
    async openStore(name: string, schema: StoreSchema): Promise<Store> {
      validateSchema(schema);
      // Refuse a bad table or index name before touching the file.
      for (const def of schema.history) describeAll(def.tables);
      const driver = createDriver();
      await driver.open(name);
      try {
        await initialize(driver, schema);
      } catch (err) {
        await driver.close().catch(NOOP);
        throw err;
      }
      const connections = open.get(name) ?? new Set<SqlStore>();
      open.set(name, connections);
      const store = new SqlStore(driver, name, describeAll(tablesAt(schema, schema.version)), connections, (n) => createDriver().remove(n));
      connections.add(store);
      return store;
    },

    async probeStore(name: string): Promise<{ version: number; outboxCount: number } | null> {
      const driver = createDriver();
      if (!(await driver.exists(name))) return null;
      await driver.open(name);
      try {
        const version = await readVersion(driver);
        // A file that was created but never initialized (an interrupted first open) holds no store.
        if (version === 0) return null;
        const rows = await driver.query("SELECT count(*) AS n FROM outbox", []);
        return { version, outboxCount: Number(rows[0]?.["n"] ?? 0) };
      } finally {
        await driver.close();
      }
    },

    deleteStore,
  };
}
