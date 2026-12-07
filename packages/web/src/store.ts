// The web store: Dexie over IndexedDB (see the design, "Store" and "Store schema").
//
// The database is named by the storage key. Each VersionDef becomes `version(v).stores()` and, when
// it has steps, `.upgrade()`, which runs the shared `runSteps` through a WriteTx over Dexie's
// upgrade transaction.

import { StoreError, runSteps, validateSchema } from "@narada/core/adapter";
import type {
  GetAllOptions,
  Key,
  KeyPath,
  KeyRange,
  ReadTx,
  Row,
  Store,
  StoreSchema,
  TableDef,
  TableName,
  VersionDef,
  WriteTx,
} from "@narada/core/adapter";
import Dexie from "dexie";
import type { Collection, Table } from "dexie";

/** The Dexie store. `persisted()` is what `navigator.storage.persist()` answered, for `inspect()`. */
export interface DexieStore extends Store {
  /**
   * True or false as the browser answered; null when persistence is not available; undefined when
   * the browser has not answered yet. Never waits for long: Firefox answers `persist()` only after
   * the user has decided on a permission prompt, which may be never.
   */
  persisted(): Promise<boolean | null | undefined>;
}

/** How long the first `persisted()` waits for the browser's answer to `persist()`. */
export const PERSIST_WAIT_MS = 250;

type TableDefs = Record<TableName, TableDef>;

// ── Mapping ───────────────────────────────────────────────────────────────────────────────────

/** Dexie names an index by its key path: "path" or "[a+b]". */
function dexieSpec(path: KeyPath): string {
  return typeof path === "string" ? path : `[${path.join("+")}]`;
}

function tableSpec(def: TableDef): string {
  return [dexieSpec(def.key), ...Object.values(def.indexes ?? {}).map(dexieSpec)].join(",");
}

function indexSpec(def: TableDef, table: TableName, index: string | null): string {
  if (index === null) return ":id";
  const path = def.indexes?.[index];
  if (path === undefined) throw new Error(`table "${table}" has no index "${index}"`);
  return dexieSpec(path);
}

/** A key array whose last part is an empty array sorts after every flat array that has the prefix. */
function prefixUpper(prefix: readonly (string | number)[]): Key {
  return [...prefix, []] as unknown as Key;
}

function between(table: Table, index: string, range: KeyRange | undefined): Collection {
  const where = table.where(index);
  if (range === undefined) return where.between(Dexie.minKey, Dexie.maxKey, true, true);
  if (range.prefix !== undefined) {
    return where.between(range.prefix, prefixUpper(range.prefix), true, true);
  }
  return where.between(
    range.lower ?? Dexie.minKey,
    range.upper ?? Dexie.maxKey,
    range.lowerOpen !== true,
    range.upperOpen !== true,
  );
}

/** The rows of a table in a range of an index (null: the primary key), or all rows. */
function select(table: Table, def: TableDef, name: TableName, index: string | null, range: KeyRange | undefined): Collection {
  if (index === null && range === undefined) return table.toCollection();
  return between(table, indexSpec(def, name, index), range);
}

class DexieTx implements WriteTx {
  private readonly getTable: (name: TableName) => Table;
  private readonly defs: TableDefs;
  private readonly scope: ReadonlySet<TableName>;

  constructor(getTable: (name: TableName) => Table, defs: TableDefs, scope: ReadonlySet<TableName>) {
    this.getTable = getTable;
    this.defs = defs;
    this.scope = scope;
  }

  private table(name: TableName): { table: Table; def: TableDef } {
    const def = this.defs[name];
    if (!this.scope.has(name) || def === undefined) throw new Error(`table "${name}" is not in this transaction`);
    return { table: this.getTable(name), def };
  }

  // The scope functions in `read` and `write` below are `async` on purpose: Dexie keeps a transaction
  // open across the caller's native `await`s (and its helpers' own awaits) only for a scope function
  // it can tell is async; a plain arrow ends the transaction with PrematureCommitError.
  //
  // Each method returns Dexie's own promise where it can and awaits nothing itself. Dexie keeps a
  // transaction alive across a caller's `await` of its promises, but every extra async layer in
  // between is another hop that fake-indexeddb (and a slow browser) can commit the transaction in.

  get(name: TableName, key: Key): Promise<Row | undefined> {
    return guard(() => this.table(name).table.get(key) as Promise<Row | undefined>);
  }

  getAll(name: TableName, index: string | null, range?: KeyRange, opts?: GetAllOptions): Promise<Row[]> {
    return guard(() => {
      const { table, def } = this.table(name);
      assertRange(range);
      if (opts?.limit !== undefined && opts.limit <= 0) return Promise.resolve([]);
      let rows = select(table, def, name, index, range);
      if (opts?.reverse === true) rows = rows.reverse();
      if (opts?.limit !== undefined) rows = rows.limit(opts.limit);
      return rows.toArray() as Promise<Row[]>;
    });
  }

  count(name: TableName, index?: string | null, range?: KeyRange): Promise<number> {
    return guard(() => {
      const { table, def } = this.table(name);
      assertRange(range);
      if ((index ?? null) === null && range === undefined) return table.count();
      return select(table, def, name, index ?? null, range).count();
    });
  }

  put(name: TableName, row: Row): Promise<void> {
    return guard(() => this.table(name).table.put(row).then(() => undefined));
  }

  delete(name: TableName, key: Key): Promise<void> {
    return guard(() => this.table(name).table.delete(key));
  }

  deleteRange(name: TableName, index: string | null, range: KeyRange): Promise<void> {
    return guard(() => {
      const { table, def } = this.table(name);
      assertRange(range);
      return select(table, def, name, index, range)
        .delete()
        .then(() => undefined);
    });
  }

  clear(name: TableName): Promise<void> {
    return guard(() => this.table(name).table.clear());
  }
}

/** Turns a synchronous throw (a bad table or range) into a rejection. */
function guard<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
}

function assertRange(range: KeyRange | undefined): void {
  if (range?.prefix !== undefined && (range.lower !== undefined || range.upper !== undefined)) {
    throw new TypeError("a KeyRange has either a prefix or bounds, not both");
  }
}

// ── Pending wipe ──────────────────────────────────────────────────────────────────────────────
// When logout cannot delete the database because another tab keeps it open, it leaves a flag in
// localStorage under the storage key, and the next open finishes the job.

const WIPE_FLAG = "wipe";
const BLOCKED_WAIT_MS = 2000;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined; // access can throw (blocked site data); it may also be absent
  }
}

function hasWipeFlag(name: string): boolean {
  try {
    return storage()?.getItem(name) === WIPE_FLAG;
  } catch {
    return false;
  }
}

function setWipeFlag(name: string): void {
  try {
    storage()?.setItem(name, WIPE_FLAG);
  } catch {
    // Nothing more can be done: the delete request itself stays queued in the browser.
  }
}

function clearWipeFlag(name: string): void {
  try {
    storage()?.removeItem(name);
  } catch {
    // ignore
  }
}

interface DeleteOutcome {
  /** "blocked": another connection holds the database; the delete request stays queued. */
  result: "deleted" | "blocked";
  /** Settles when the browser finishes the delete (after a block, once the blockers close). */
  done: Promise<void>;
}

/** `Dexie.delete(name)`, told apart by whether it was blocked. */
function deleteDatabase(name: string): Promise<DeleteOutcome> {
  const db = new Dexie(name);
  return new Promise((resolve, reject) => {
    const done = db.delete();
    db.on("blocked", () => resolve({ result: "blocked", done: done.then(() => undefined) }));
    done.then(
      () => resolve({ result: "deleted", done: Promise.resolve() }),
      reject,
    );
  });
}

async function finishPendingWipe(name: string): Promise<void> {
  if (!hasWipeFlag(name)) return;
  const outcome = await deleteDatabase(name);
  if (outcome.result === "blocked") {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      outcome.done.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), BLOCKED_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!finished) {
      throw new StoreError("store_blocked", "the local data of a signed-out user cannot be deleted yet: another tab keeps it open");
    }
  }
  clearWipeFlag(name);
}

/**
 * Deletes the database. If another connection blocks the deletion, it leaves the pending-wipe flag
 * in localStorage under the storage key, and the next `openDexieStore` finishes the wipe.
 */
export async function deleteStore(name: string): Promise<void> {
  const outcome = await deleteDatabase(name);
  if (outcome.result === "deleted") {
    clearWipeFlag(name);
    return;
  }
  setWipeFlag(name);
  outcome.done.then(
    () => clearWipeFlag(name),
    () => undefined,
  );
}

// ── Probe ─────────────────────────────────────────────────────────────────────────────────────

/**
 * The stored version and the outbox row count, read without opening for upgrade (Dexie's dynamic
 * mode opens the installed schema as it is). Null when no database exists, or when its wipe is
 * pending.
 */
export async function probeStore(name: string): Promise<{ version: number; outboxCount: number } | null> {
  if (hasWipeFlag(name) || !(await Dexie.exists(name))) return null;
  const db = new Dexie(name);
  try {
    await db.open();
    const names = new Set(db.tables.map((t) => t.name));
    let version = db.verno;
    if (names.has("meta")) {
      const row = (await db.table("meta").get("schema_version")) as Row | undefined;
      if (typeof row?.["value"] === "number") version = row["value"];
    }
    const outboxCount = names.has("outbox") ? await db.table("outbox").count() : 0;
    return { version, outboxCount };
  } finally {
    db.close();
  }
}

// ── Open ──────────────────────────────────────────────────────────────────────────────────────

function tooNew(stored: number | undefined, code: number): StoreError {
  const found = stored === undefined ? "a newer store version" : `store version ${stored}`;
  return new StoreError("store_too_new", `the stored data has ${found}, newer than this SDK's version ${code}`);
}

function declareVersions(db: Dexie, schema: StoreSchema): void {
  let previous: VersionDef | undefined;
  for (const def of schema.history) {
    const stores: Record<string, string | null> = {};
    for (const [table, tableDef] of Object.entries(def.tables)) stores[table] = tableSpec(tableDef);
    for (const table of Object.keys(previous?.tables ?? {})) {
      if (def.tables[table] === undefined) stores[table] = null;
    }
    const version = db.version(def.version).stores(stores);
    if (def.steps !== undefined) {
      const from = previous?.version ?? 0;
      version.upgrade((trans) =>
        runSteps(new DexieTx((t) => trans.table(t), def.tables, new Set(Object.keys(def.tables))), schema, from, def.version),
      );
    }
    previous = def;
  }
}

async function requestPersistence(): Promise<boolean | null> {
  try {
    const manager = globalThis.navigator?.storage;
    if (typeof manager?.persist === "function") return await manager.persist();
  } catch {
    // not available, or refused
  }
  return null;
}

/** Opens the database named `name`, creating it or running the upgrade steps as needed. */
export async function openDexieStore(name: string, schema: StoreSchema): Promise<DexieStore> {
  validateSchema(schema);
  await finishPendingWipe(name);

  const db = new Dexie(name);
  declareVersions(db, schema);
  const defs = schema.history[schema.history.length - 1]?.tables ?? {};

  try {
    await db.open();
    if (defs["meta"] !== undefined) {
      // Dexie 4 can open a database whose stored version is higher, so compare explicitly. The
      // version is also written on every open.
      const row = (await db.table("meta").get("schema_version")) as Row | undefined;
      const stored = typeof row?.["value"] === "number" ? row["value"] : undefined;
      if (stored !== undefined && stored > schema.version) throw tooNew(stored, schema.version);
      if (stored !== schema.version) await db.table("meta").put({ name: "schema_version", value: schema.version });
    }
  } catch (error) {
    db.close();
    if (error instanceof StoreError) throw error;
    if (error instanceof Error && error.name === "VersionError") throw tooNew(undefined, schema.version);
    throw error;
  }

  // The request is made now and never awaited: the answer is shown by `persisted()` when it is there.
  let answer: boolean | null | undefined;
  let answered = false;
  const asking = requestPersistence().then((value) => {
    answer = value;
    answered = true;
  });
  let gaveUp = false;
  const persisted = async (): Promise<boolean | null | undefined> => {
    if (!answered && !gaveUp) {
      // A browser that asks the user (Firefox) leaves `persist()` pending for as long as the prompt is open.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PERSIST_WAIT_MS);
      });
      await Promise.race([asking, waited]);
      clearTimeout(timer);
      if (!answered) gaveUp = true;
    }
    return answered ? answer : undefined;
  };
  const listeners = new Set<() => void>();
  let closed = false;

  // Dexie's own handler closes the connection so the other tab's upgrade can proceed. Make that
  // final, and tell the owner.
  db.on("versionchange", () => {
    closed = true;
    db.close();
    for (const cb of listeners) cb();
  });

  const assertOpen = (): void => {
    if (closed) throw new Error("the store is closed");
  };

  return {
    async read<T>(tables: TableName[], fn: (tx: ReadTx) => Promise<T>): Promise<T> {
      assertOpen();
      // ignoreTransaction: a read started from inside a write callback must not join that write.
      return Dexie.ignoreTransaction(() =>
        db.transaction("r", tables, async () => fn(new DexieTx((t) => db.table(t), defs, new Set(tables)))),
      );
    },
    async write<T>(tables: TableName[], fn: (tx: WriteTx) => Promise<T>): Promise<T> {
      assertOpen();
      return Dexie.ignoreTransaction(() =>
        db.transaction("rw", tables, async () => fn(new DexieTx((t) => db.table(t), defs, new Set(tables)))),
      );
    },
    onVersionChange(cb: () => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    async close(): Promise<void> {
      closed = true;
      db.close();
    },
    async destroy(): Promise<void> {
      closed = true;
      db.close();
      await deleteStore(name);
    },
    persisted,
  };
}
