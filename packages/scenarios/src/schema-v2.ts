// Release 1a's test-only store version 2 (design, Testing → "Upgrade"). Its steps add a field to
// the payload of every outbox row and rebuild the cache, so the "Upgrade" check can open a store
// that the real writer of version 1 filled, upgrade it, and see the queued writes survive.
//
// Not a real migration: the production schema has one version. `createTestClient` opens it.

import { STORE_SCHEMA } from "@narada/core/adapter";
import type { OutboxEntry, StoreSchema, VersionDef } from "@narada/core/adapter";

/** The field the version 2 step adds to a payload that is an object. The server never sees it. */
export const V2_MARKER = "schema_v2";

/** Adds `schema_v2: true` to an object payload; other payloads (a boolean, null) stay as they are. */
export function addPayloadField(row: OutboxEntry): OutboxEntry {
  const payload: unknown = row.payload;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return row;
  return { ...row, payload: { ...(payload as Record<string, unknown>), [V2_MARKER]: true } };
}

const last = STORE_SCHEMA.history[STORE_SCHEMA.history.length - 1] as VersionDef;

export const SCHEMA_V2: StoreSchema = {
  version: last.version + 1,
  history: [
    ...STORE_SCHEMA.history,
    { version: last.version + 1, tables: last.tables, steps: { clearCache: true, outbox: addPayloadField } },
  ],
};
