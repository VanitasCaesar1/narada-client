// The "@narada/core/testing" entry: for the scenario hosts only. Internal and unstable, it is not
// part of the public API (index.test.ts snapshots only the main entry and "@narada/core/adapter").
//
// `createTestClient` is `createClient` with the store schema replaced, so that a scenario host can
// open the test-only store version 2 of `packages/scenarios/src/schema-v2.ts` (the "Upgrade" check).

import { createClientWith } from "./client";
import type { Client, ClientOptions } from "./client";
import type { StoreSchema } from "./store/types";

export function createTestClient(options: ClientOptions, internals: { schema: StoreSchema }): Client {
  return createClientWith(options, { schema: internals.schema });
}
