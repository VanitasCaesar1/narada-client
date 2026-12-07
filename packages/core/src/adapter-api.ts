// What a runtime adapter, and the adapter conformance suites, build on: the "@narada/core/adapter"
// entry. Apps do not import it. The in-memory store is not part of it.

export { BUS_VERSION, FILE_MISSING, FileMissingError } from "./adapter";
// The incremental hashes behind `FileAccess.hash`: an adapter feeds them a kept file in chunks.
export { Sha256 } from "./hash";
export { Md5 } from "./md5";
export type {
  BusError,
  CloseEventLike,
  ConnectionSnapshot,
  FileAccess,
  KeptFile,
  PickedFile,
  RuntimeAdapter,
  Subscribable,
  TabCoordinator,
  TabMessage,
  TabMessageBody,
  UploadBody,
  WebSocketConnection,
  WebSocketLike,
} from "./adapter";

export { StoreError } from "./store/types";
export type {
  GetAllOptions,
  Key,
  KeyPart,
  KeyPath,
  KeyRange,
  OutboxEntry,
  ReadTx,
  Row,
  Store,
  StoreErrorCode,
  StoreSchema,
  TableDef,
  TableName,
  UpgradeSteps,
  VersionDef,
  WriteTx,
} from "./store/types";
export {
  assertValidRange,
  compareKeys,
  getPath,
  isValidKey,
  isValidKeyPart,
  keyAt,
  keyInRange,
  normalizeKey,
} from "./store/types";

export {
  ALL_TABLES,
  CACHE_META_KEYS,
  CACHE_TABLES,
  PERSISTENT_META_KEYS,
  PERSISTENT_TABLES,
  STORE_SCHEMA,
  TABLES,
  activityKey,
  archivedKey,
  targetKey,
} from "./store/schema";

export { decodeKey, encodeIndexValue, encodeKey } from "./store/encoding";
// The SQL mapping the SQLite adapters share: each gives `sqlStoreAdapter` a driver over its engine.
export { sqlStoreAdapter } from "./store/sql";
export type { SqlDriver, SqlStoreAdapter, SqlValue } from "./store/sql";
export { openStoreWithRollback, runSteps, tablesAt, validateSchema } from "./store/upgrade";
