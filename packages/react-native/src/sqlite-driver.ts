// `SqlDriver` over expo-sqlite (see the design, Group 15). The SQL mapping, the queue and the
// transactions are in the core (`sqlStoreAdapter`); this file only turns a statement into an
// expo-sqlite call.

import { File } from "expo-file-system";
import { defaultDatabaseDirectory, deleteDatabaseAsync, openDatabaseAsync } from "expo-sqlite";
import type { SQLiteDatabase } from "expo-sqlite";
import type { Row, SqlDriver, SqlValue } from "@narada/core/adapter";

export interface ExpoSqliteDriverOptions {
  /** A SQLCipher passphrase. Needs expo-sqlite built with SQLCipher (the `useSQLCipher` option of its config plugin). */
  encryptionKey?: string;
}

const NOOP = (): void => undefined;

/** The file where expo-sqlite keeps the database `name`, as a `file://` URI. */
function databaseUri(name: string): string {
  const directory = String(defaultDatabaseDirectory).replace(/\/+$/, "");
  const path = `${directory}/${name.replace(/^\/+/, "")}`;
  return /^[a-z][a-z0-9+.-]*:/i.test(path) ? path : `file://${path}`;
}

const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;

/**
 * Gives SQLCipher its key. It has to be the first statement on the connection. A build of SQLite
 * without SQLCipher ignores `PRAGMA key` and would keep the data in plain text, so its silence is an
 * error: `PRAGMA cipher_version` answers only where SQLCipher is linked in.
 */
async function unlock(db: SQLiteDatabase, key: string): Promise<void> {
  await db.execAsync(`PRAGMA key = ${quoted(key)}`);
  const rows = await db.getAllAsync<{ cipher_version?: string }>("PRAGMA cipher_version", []);
  if (typeof rows[0]?.cipher_version !== "string" || rows[0].cipher_version === "") {
    throw new Error("an encryption key was given but expo-sqlite is built without SQLCipher: enable `useSQLCipher` in its config plugin");
  }
}

/**
 * A factory of drivers, one connection each. `useNewConnection` keeps each driver's connection its
 * own: expo-sqlite would otherwise hand every `open` of the same name the cached one, and closing it
 * (a probe, a second store) would close the connection of the store in use.
 */
export function expoSqliteDriver(options: ExpoSqliteDriverOptions = {}): () => SqlDriver {
  return () => {
    let db: SQLiteDatabase | undefined;
    const connection = (): SQLiteDatabase => {
      if (db === undefined) throw new Error("the database is not open");
      return db;
    };
    return {
      async open(name: string): Promise<void> {
        const opened = await openDatabaseAsync(name, { useNewConnection: true });
        try {
          if (options.encryptionKey !== undefined) await unlock(opened, options.encryptionKey);
          // The first read fails here, with a clear error, for a wrong key or a file that is not a database.
          await opened.getAllAsync("SELECT count(*) AS n FROM sqlite_master", []);
        } catch (err) {
          await opened.closeAsync().catch(NOOP);
          throw err;
        }
        db = opened;
      },
      async close(): Promise<void> {
        const closing = db;
        db = undefined;
        await closing?.closeAsync();
      },
      async exec(sql: string, params: SqlValue[]): Promise<number> {
        return (await connection().runAsync(sql, params)).changes;
      },
      query(sql: string, params: SqlValue[]): Promise<Row[]> {
        return connection().getAllAsync<Row>(sql, params);
      },
      async begin(): Promise<void> {
        await connection().execAsync("BEGIN IMMEDIATE");
      },
      async commit(): Promise<void> {
        await connection().execAsync("COMMIT");
      },
      async rollback(): Promise<void> {
        await connection().execAsync("ROLLBACK");
      },
      exists(name: string): Promise<boolean> {
        return Promise.resolve(new File(databaseUri(name)).exists);
      },
      async remove(name: string): Promise<void> {
        // deleteDatabaseAsync fails for a file that is not there; deleting a store twice is fine.
        if (new File(databaseUri(name)).exists) await deleteDatabaseAsync(name);
      },
    };
  };
}
