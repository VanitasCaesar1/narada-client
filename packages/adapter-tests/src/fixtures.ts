import type { Row, Store, TableName } from "@narada/core/adapter";

/** A JSON row dump: the rows of each table. Fixtures are dumps loaded through the adapter, never engine files. */
export type RowDump = Record<TableName, Row[]>;

/** Writes a dump into a store, all tables in one transaction. */
export function loadRows(store: Store, dump: RowDump): Promise<void> {
  const tables = Object.keys(dump);
  return store.write(tables, async (tx) => {
    for (const table of tables) {
      for (const row of dump[table] ?? []) await tx.put(table, row);
    }
  });
}

/** Reads every row of the given tables, in primary key order. */
export function dumpRows(store: Store, tables: TableName[]): Promise<RowDump> {
  return store.read(tables, async (tx) => {
    const dump: RowDump = {};
    for (const table of tables) dump[table] = await tx.getAll(table, null);
    return dump;
  });
}
