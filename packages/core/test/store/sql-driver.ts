// A SqlDriver over better-sqlite3, standing in for expo-sqlite in Node. It is synchronous underneath
// and async on top, like the real drivers, and keeps its files in one directory.

import Database from "better-sqlite3";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Row } from "../../src/store/types";
import type { SqlDriver, SqlValue } from "../../src/store/sql";

export function betterSqliteDriver(directory: string): () => SqlDriver {
  const path = (name: string): string => join(directory, name);
  return () => {
    let db: Database.Database | undefined;
    const open = (): Database.Database => {
      if (db === undefined || !db.open) throw new Error("the database is not open");
      return db;
    };
    return {
      async open(name) {
        db = new Database(path(name));
      },
      async close() {
        db?.close();
        db = undefined;
      },
      async exec(sql: string, params: SqlValue[]): Promise<number> {
        return open().prepare(sql).run(...params).changes;
      },
      async query(sql: string, params: SqlValue[]): Promise<Row[]> {
        return open().prepare(sql).all(...params) as Row[];
      },
      async begin() {
        open().exec("BEGIN IMMEDIATE");
      },
      async commit() {
        open().exec("COMMIT");
      },
      async rollback() {
        open().exec("ROLLBACK");
      },
      async exists(name) {
        return existsSync(path(name));
      },
      async remove(name) {
        for (const suffix of ["", "-wal", "-shm", "-journal"]) rmSync(path(name) + suffix, { force: true });
      },
    };
  };
}
