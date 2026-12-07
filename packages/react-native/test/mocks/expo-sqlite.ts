// A Node stand-in for the part of `expo-sqlite` the adapter uses, over Node's built-in SQLite
// (`node:sqlite`) and real files under the same temporary directory as the file system stand-in.
// Its behavior follows the SDK 58 types: `runAsync` resolves `{ changes, lastInsertRowId }`,
// `getAllAsync` resolves rows as objects, `deleteDatabaseAsync` fails for a file that is not there,
// and a connection opened with `useNewConnection: false` would be shared (this stand-in always
// makes a new one, and records the option so a test can check what the adapter asked for).

import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { root } from "./expo-file-system";

export const defaultDatabaseDirectory: string = join(root, "SQLite");

export interface Opened {
  name: string;
  options: Record<string, unknown>;
}

/** What a test can arrange and observe. */
export const control: {
  opened: Opened[];
  /** Every statement of every connection, in order, with its parameters. */
  statements: string[];
  /** Whether this build has SQLCipher: it answers `PRAGMA cipher_version` and takes `PRAGMA key`. */
  sqlcipher: boolean;
  keys: string[];
  deleted: string[];
} = { opened: [], statements: [], sqlcipher: false, keys: [], deleted: [] };

export function reset(): void {
  control.opened = [];
  control.statements = [];
  control.sqlcipher = false;
  control.keys = [];
  control.deleted = [];
  rmSync(defaultDatabaseDirectory, { recursive: true, force: true });
}

type Param = string | number | null | boolean;

export class SQLiteDatabase {
  private db: DatabaseSync | undefined;
  constructor(db: DatabaseSync) {
    this.db = db;
  }
  private open(): DatabaseSync {
    if (this.db === undefined) throw new Error("the database is closed");
    return this.db;
  }
  async execAsync(source: string): Promise<void> {
    control.statements.push(source);
    const key = /^PRAGMA key = '(.*)'$/s.exec(source);
    if (key !== null) {
      if (control.sqlcipher) control.keys.push((key[1] as string).replaceAll("''", "'"));
      return;
    }
    this.open().exec(source);
  }
  async runAsync(source: string, params: Param[]): Promise<{ changes: number; lastInsertRowId: number }> {
    control.statements.push(source);
    const result = this.open().prepare(source).run(...(params as never[]));
    return { changes: Number(result.changes), lastInsertRowId: Number(result.lastInsertRowid) };
  }
  async getAllAsync<T>(source: string, params: Param[]): Promise<T[]> {
    control.statements.push(source);
    if (/^PRAGMA cipher_version$/i.test(source)) return control.sqlcipher ? ([{ cipher_version: "4.5.0 community" }] as T[]) : [];
    return this.open().prepare(source).all(...(params as never[])) as T[];
  }
  async closeAsync(): Promise<void> {
    this.db?.close();
    this.db = undefined;
  }
}

const pathOf = (name: string): string => join(defaultDatabaseDirectory, name);

export async function openDatabaseAsync(name: string, options: Record<string, unknown> = {}): Promise<SQLiteDatabase> {
  control.opened.push({ name, options });
  mkdirSync(dirname(pathOf(name)), { recursive: true });
  return new SQLiteDatabase(new DatabaseSync(pathOf(name)));
}

export async function deleteDatabaseAsync(name: string): Promise<void> {
  if (!existsSync(pathOf(name))) throw new Error(`the database "${name}" does not exist`);
  control.deleted.push(name);
  rmSync(pathOf(name), { force: true });
}
