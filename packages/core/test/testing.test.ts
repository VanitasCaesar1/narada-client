import { describe, expect, it } from "vitest";
import { createTestClient } from "../src/testing";
import { STORE_SCHEMA } from "../src/store/schema";
import { StoreError } from "../src/store/types";
import type { StoreSchema } from "../src/store/types";
import { FakeServer, SERVER, jwt, makeAdapter, uniqueUser } from "./helpers";
import * as testing from "../src/testing";

const V2: StoreSchema = {
  version: 2,
  history: [...STORE_SCHEMA.history, { version: 2, tables: STORE_SCHEMA.history[0]?.tables ?? {}, steps: { clearCache: true } }],
};

describe("@narada/core/testing", () => {
  it("exports createTestClient and nothing else", () => {
    expect(Object.keys(testing)).toEqual(["createTestClient"]);
  });

  it("opens the store with the schema it is given", async () => {
    const seen: StoreSchema[] = [];
    // The store refuses to open, so the client stops after the local phase and no service starts.
    const adapter = makeAdapter(new FakeServer(), {
      openStore: (_name, schema) => {
        seen.push(schema);
        return Promise.reject(new StoreError("store_too_new", "stop here"));
      },
    });
    const user = uniqueUser();
    const client = createTestClient({ serverUrl: SERVER, user, getToken: () => Promise.resolve(jwt(user)), adapter }, { schema: V2 });
    await client.start();
    expect(client.connection.get().state).toBe("blocked");
    expect(seen).toEqual([V2]);
  });
});
