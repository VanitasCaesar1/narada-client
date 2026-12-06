import { describe, expect, it } from "vitest";
import {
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
} from "../../src/store/schema";
import { validateSchema } from "../../src/store/upgrade";

describe("STORE_SCHEMA", () => {
  it("is one version, version 1, with no steps", () => {
    expect(STORE_SCHEMA.version).toBe(1);
    expect(STORE_SCHEMA.history).toHaveLength(1);
    expect(STORE_SCHEMA.history[0]?.version).toBe(1);
    expect(STORE_SCHEMA.history[0]?.steps).toBeUndefined();
    expect(() => validateSchema(STORE_SCHEMA)).not.toThrow();
  });

  it("holds the tables, keys and indexes of the design's Store schema table", () => {
    expect(TABLES).toEqual({
      meta: { key: "name" },
      rooms: { key: "room_id", indexes: { by_activity: ["local.archived_key", "local.activity_key"] } },
      tombstones: { key: "room_id" },
      messages: {
        key: ["room_id", "sequence"],
        indexes: { by_id: "id", by_client_message_id: ["room_id", "sender_id", "client_message_id"] },
      },
      hidden_messages: { key: ["room_id", "message_id"] },
      outbox: {
        key: "op_id",
        indexes: { by_status: ["status", "next_attempt_at"], by_room: ["room_id", "created_at"], by_target: "target_key" },
      },
      outbox_files: { key: "file_id", indexes: { by_op: "op_id" } },
    });
  });

  it("splits the tables into a cache group and a persistent group, meta in both", () => {
    expect(CACHE_TABLES).toEqual(["rooms", "tombstones", "messages"]);
    expect(PERSISTENT_TABLES).toEqual(["outbox", "outbox_files", "hidden_messages"]);
    expect(CACHE_META_KEYS).toEqual(["sync_cursor", "server"]);
    expect(PERSISTENT_META_KEYS).toEqual(["installation_id", "device_id", "user_id", "schema_version"]);
    const grouped = new Set([...CACHE_TABLES, ...PERSISTENT_TABLES, "meta"]);
    expect([...grouped].sort()).toEqual([...ALL_TABLES].sort());
  });
});

describe("derived index columns", () => {
  it("archived_key is 0 or 1", () => {
    expect(archivedKey(false)).toBe(0);
    expect(archivedKey(true)).toBe(1);
  });

  it("activity_key is last_message_at, or an empty string", () => {
    expect(activityKey("2026-01-02T03:04:05Z")).toBe("2026-01-02T03:04:05Z");
    expect(activityKey(null)).toBe("");
    expect(activityKey(undefined)).toBe("");
  });

  it("target_key is the target message_id, or op: and the send op id", () => {
    expect(targetKey({ message_id: "m1" })).toBe("m1");
    expect(targetKey({ send_op_id: "op-1" })).toBe("op:op-1");
    expect(targetKey({ message_id: "m1", send_op_id: "op-1" })).toBe("m1");
    expect(targetKey({})).toBeUndefined();
    expect(targetKey(undefined)).toBeUndefined();
  });
});
