// Reads and writes `meta` rows ({ name, value }). The cache and persistent key groups are listed in
// store/schema.ts.

import type { ReadTx, Store } from "./store/types";

export async function getMeta<T>(tx: ReadTx, name: string): Promise<T | undefined> {
  const row = await tx.get("meta", name);
  return row === undefined ? undefined : (row["value"] as T);
}

export function readMeta<T>(store: Store, name: string): Promise<T | undefined> {
  return store.read(["meta"], (tx) => getMeta<T>(tx, name));
}

export function writeMeta(store: Store, name: string, value: unknown): Promise<void> {
  return store.write(["meta"], (tx) => tx.put("meta", { name, value }));
}
