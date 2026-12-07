// The store of the React Native adapter: the core's SQL mapping over expo-sqlite, one file named by
// the storage key, with an optional SQLCipher key.

import { sqlStoreAdapter } from "@narada/core/adapter";
import type { SqlStoreAdapter } from "@narada/core/adapter";
import { expoSqliteDriver } from "./sqlite-driver";
import type { ExpoSqliteDriverOptions } from "./sqlite-driver";

/** `openStore`, `probeStore` and `deleteStore` over expo-sqlite. `@narada/adapter-tests`' `storeSuite` runs against `openStore`. */
export function expoSqliteStore(options: ExpoSqliteDriverOptions = {}): SqlStoreAdapter {
  return sqlStoreAdapter(expoSqliteDriver(options));
}
