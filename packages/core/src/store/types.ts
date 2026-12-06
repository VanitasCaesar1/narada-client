// The store interface every runtime adapter implements, and the rules for keys.
// See the design, "Store" and "Store schema".

export type TableName = string;

/** A stored row: a plain object. Blobs are allowed where the adapter can store them (the web). */
export type Row = Record<string, unknown>;

/** A string (ASCII) or a finite number. -0 is stored as 0. */
export type KeyPart = string | number;
/** A key part, or a flat array of key parts. */
export type Key = KeyPart | KeyPart[];
/** A dotted path into the row ("local.archived_key"); an array is a compound key. */
export type KeyPath = string | string[];

/**
 * A range of keys. Give either `prefix`, or any of `lower`, `upper`, `lowerOpen`, `upperOpen`,
 * not both. A `prefix` matches every key whose first parts equal it, so `["room1"]` matches
 * `["room1", 4]`, and `["room1", 4]` matches only `["room1", 4]` and longer keys that start with it.
 */
export interface KeyRange {
  lower?: Key;
  upper?: Key;
  lowerOpen?: boolean;
  upperOpen?: boolean;
  prefix?: KeyPart[];
}

export interface GetAllOptions {
  /** At most this many rows. 0 returns none. */
  limit?: number;
  /** Highest key first. The limit applies after the order. */
  reverse?: boolean;
}

export interface TableDef {
  key: KeyPath;
  /** Index name to key path. A row whose value at the path is not a valid key is not in that index. */
  indexes?: Record<string, KeyPath>;
}

export interface VersionDef {
  version: number;
  /** The full table map at this version. */
  tables: Record<TableName, TableDef>;
  /** Run when upgrading to this version. */
  steps?: UpgradeSteps;
}

/** `version` is the last entry's version. */
export interface StoreSchema {
  version: number;
  history: VersionDef[];
}

export interface UpgradeSteps {
  /** Empty the cache group (see the schema's CACHE_TABLES and CACHE_META_KEYS). */
  clearCache?: boolean;
  /** Rewrite every stored outbox row. Keep unknown fields. */
  outbox?: (row: OutboxEntry) => OutboxEntry;
}

/** The entry model of the design's Outbox section. The outbox code (Group 9) owns the payload types. */
export type OutboxEntry = {
  op_id: string;
  room_id: string;
  kind:
    | "send"
    | "edit"
    | "delete"
    | "reaction"
    | "read"
    | "hide_message"
    | "room_mute"
    | "room_archive"
    | "room_hide";
  target?: { message_id?: string; send_op_id?: string };
  target_key?: string;
  depends_on: string[];
  payload: unknown;
  status: "queued" | "sending" | "done" | "failed";
  phase?: "uploading";
  result?: { message_id?: string; revision?: number; sequence?: number };
  attempts: number;
  server_failures: number;
  next_attempt_at: number;
  error?: { code: string; action: string; details: unknown };
  created_at: number;
};

export interface ReadTx {
  get(table: TableName, key: Key): Promise<Row | undefined>;
  /**
   * Rows in key order. `index` is an index name, or null for the primary key; rows that tie on an
   * index value come in primary key order.
   */
  getAll(table: TableName, index: string | null, range?: KeyRange, opts?: GetAllOptions): Promise<Row[]>;
  /** The rows in the range of the index (null: primary key), or all of them. */
  count(table: TableName, index?: string | null, range?: KeyRange): Promise<number>;
}

export interface WriteTx extends ReadTx {
  put(table: TableName, row: Row): Promise<void>;
  delete(table: TableName, key: Key): Promise<void>;
  deleteRange(table: TableName, index: string | null, range: KeyRange): Promise<void>;
  clear(table: TableName): Promise<void>;
}

/**
 * A small transactional record store.
 *
 * - A `write` commits everything or nothing; if `fn` throws, nothing is written.
 * - `fn` must not await anything but the transaction (IndexedDB commits as soon as no request is
 *   pending). Fetch first, then write.
 * - A `read` sees only committed rows.
 */
export interface Store {
  read<T>(tables: TableName[], fn: (tx: ReadTx) => Promise<T>): Promise<T>;
  write<T>(tables: TableName[], fn: (tx: WriteTx) => Promise<T>): Promise<T>;
  /** Calls `cb` when another connection opens a newer store version; the store is closed by then. */
  onVersionChange?(cb: () => void): () => void;
  close(): Promise<void>;
  /** Closes the store and deletes its data. */
  destroy(): Promise<void>;
}

export type StoreErrorCode =
  /** The stored schema version is higher than the code's (and the outbox is not empty, on rollback). */
  | "store_too_new"
  /** Another connection keeps the database from being deleted. */
  | "store_blocked";

/** Raised by the store adapters. The client turns it into a `NaradaError` with the same code. */
export class StoreError extends Error {
  readonly code: StoreErrorCode;

  constructor(code: StoreErrorCode, message: string) {
    super(message);
    this.name = "StoreError";
    this.code = code;
  }
}

// ── Keys ──────────────────────────────────────────────────────────────────────────────────────

/** A string part is ASCII without U+0000 and U+0001 (the SQL encoding uses U+0001 as a separator). */
export function isValidKeyPart(part: unknown): part is KeyPart {
  if (typeof part === "number") return Number.isFinite(part);
  if (typeof part !== "string") return false;
  for (let i = 0; i < part.length; i++) {
    const c = part.charCodeAt(i);
    if (c < 2 || c > 127) return false;
  }
  return true;
}

export function isValidKey(key: unknown): key is Key {
  if (Array.isArray(key)) return key.every(isValidKeyPart);
  return isValidKeyPart(key);
}

/** Turns -0 into 0 (also inside arrays). */
export function normalizeKey(key: Key): Key {
  if (Array.isArray(key)) return key.map(normalizeKeyPart);
  return normalizeKeyPart(key);
}

function normalizeKeyPart(part: KeyPart): KeyPart {
  return part === 0 ? 0 : part;
}

function rank(key: Key): number {
  if (Array.isArray(key)) return 2;
  return typeof key === "number" ? 0 : 1;
}

/**
 * IndexedDB key order: numbers, then strings, then arrays. Strings compare by code unit (which is
 * byte order for ASCII). Arrays compare part by part, and a shorter array sorts before a longer one
 * that starts with it.
 */
export function compareKeys(a: Key, b: Key): -1 | 0 | 1 {
  const ra = rank(a);
  const rb = rank(b);
  if (ra !== rb) return ra < rb ? -1 : 1;
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) {
      const c = compareKeys(a[i] as KeyPart, b[i] as KeyPart);
      if (c !== 0) return c;
    }
    return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
  }
  const x = a as KeyPart;
  const y = b as KeyPart;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Whether `key` is inside `range`. A scalar key counts as an array of one part for a `prefix`. */
export function keyInRange(key: Key, range: KeyRange | undefined): boolean {
  if (range === undefined) return true;
  if (range.prefix !== undefined) {
    const parts = Array.isArray(key) ? key : [key];
    const prefix = range.prefix;
    if (parts.length < prefix.length) return false;
    for (let i = 0; i < prefix.length; i++) {
      if (compareKeys(parts[i] as KeyPart, prefix[i] as KeyPart) !== 0) return false;
    }
    return true;
  }
  if (range.lower !== undefined) {
    const c = compareKeys(key, range.lower);
    if (c < 0 || (c === 0 && range.lowerOpen === true)) return false;
  }
  if (range.upper !== undefined) {
    const c = compareKeys(key, range.upper);
    if (c > 0 || (c === 0 && range.upperOpen === true)) return false;
  }
  return true;
}

/** Throws when a range mixes `prefix` with bounds, or holds an invalid key. */
export function assertValidRange(range: KeyRange | undefined): void {
  if (range === undefined) return;
  if (range.prefix !== undefined) {
    if (range.lower !== undefined || range.upper !== undefined) {
      throw new TypeError("a KeyRange has either a prefix or bounds, not both");
    }
    if (!range.prefix.every(isValidKeyPart)) throw new TypeError("invalid key range prefix");
    return;
  }
  if (range.lower !== undefined && !isValidKey(range.lower)) throw new TypeError("invalid key range lower bound");
  if (range.upper !== undefined && !isValidKey(range.upper)) throw new TypeError("invalid key range upper bound");
}

/** The value of a dotted path in a row, or undefined. */
export function getPath(row: unknown, path: string): unknown {
  let value: unknown = row;
  for (const part of path.split(".")) {
    if (typeof value !== "object" || value === null) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

/**
 * The key of a row at a key path, or undefined when a value is missing or invalid. A compound
 * path with one bad part gives undefined: the row is left out of that index.
 */
export function keyAt(row: unknown, path: KeyPath): Key | undefined {
  if (typeof path === "string") {
    const value = getPath(row, path);
    return isValidKey(value) ? normalizeKey(value) : undefined;
  }
  const parts: KeyPart[] = [];
  for (const p of path) {
    const value = getPath(row, p);
    if (!isValidKeyPart(value)) return undefined;
    parts.push(value === 0 ? 0 : value);
  }
  return parts;
}
