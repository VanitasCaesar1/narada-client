// What a runtime adapter, and the adapter conformance suites, build on: the "@narada/core/adapter"
// entry. Apps do not import it. The in-memory store is not part of it.

export type {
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
export { openStoreWithRollback, runSteps, tablesAt, validateSchema } from "./store/upgrade";
