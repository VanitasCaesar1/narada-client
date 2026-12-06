// The tables and indexes of the design's "Store schema" section.
//
// Index names are ours to choose; each engine maps them to its own index or column.

import type { StoreSchema, TableDef, TableName, VersionDef } from "./types";

export const TABLES: Record<string, TableDef> = {
  // Cache group: sync cursor, `server`. Persistent group: installation_id, device_id, user_id,
  // schema_version. Rows are { name, value }.
  meta: { key: "name" },
  // `server` (the Room object, with its version) and `local` (cursor, range_start, range_end, read
  // watermarks and the derived index columns archived_key and activity_key).
  rooms: {
    key: "room_id",
    indexes: { by_activity: ["local.archived_key", "local.activity_key"] },
  },
  // `version` of removed rooms.
  tombstones: { key: "room_id" },
  messages: {
    key: ["room_id", "sequence"],
    indexes: {
      by_id: "id",
      by_client_message_id: ["room_id", "sender_id", "client_message_id"],
    },
  },
  hidden_messages: { key: ["room_id", "message_id"] },
  // `target_key` is derived: the target message_id, or "op:" + send_op_id.
  outbox: {
    key: "op_id",
    indexes: {
      by_status: ["status", "next_attempt_at"],
      by_room: ["room_id", "created_at"],
      by_target: "target_key",
    },
  },
  outbox_files: { key: "file_id", indexes: { by_op: "op_id" } },
};

/** The cache group: dropped at any time; the next sync rebuilds it. */
export const CACHE_TABLES: readonly TableName[] = ["rooms", "tombstones", "messages"];
/** The `meta` rows that belong to the cache group. */
export const CACHE_META_KEYS: readonly string[] = ["sync_cursor", "server"];
/** The persistent group: dropped only on logout or device revocation. */
export const PERSISTENT_TABLES: readonly TableName[] = ["outbox", "outbox_files", "hidden_messages"];
/** The `meta` rows that belong to the persistent group. */
export const PERSISTENT_META_KEYS: readonly string[] = ["installation_id", "device_id", "user_id", "schema_version"];

export const ALL_TABLES: readonly TableName[] = Object.keys(TABLES);

const VERSION_1: VersionDef = { version: 1, tables: TABLES };

/** The store schema of this SDK version: one version, no steps. */
export const STORE_SCHEMA: StoreSchema = { version: 1, history: [VERSION_1] };

// ── Derived index columns ─────────────────────────────────────────────────────────────────────
// Booleans and objects are never index keys, so the core derives a key and stores it in the row.

/** `rooms.local.archived_key`: 0 for an active room, 1 for an archived one. */
export function archivedKey(archived: boolean): 0 | 1 {
  return archived ? 1 : 0;
}

/** `rooms.local.activity_key`: `last_message_at`, or "" for a room without messages. */
export function activityKey(lastMessageAt: string | null | undefined): string {
  return lastMessageAt ?? "";
}

/** `outbox.target_key`: the target message_id, or "op:" + send_op_id; undefined without a target. */
export function targetKey(target: { message_id?: string; send_op_id?: string } | undefined): string | undefined {
  if (target === undefined) return undefined;
  if (target.message_id !== undefined) return target.message_id;
  if (target.send_op_id !== undefined) return `op:${target.send_op_id}`;
  return undefined;
}
