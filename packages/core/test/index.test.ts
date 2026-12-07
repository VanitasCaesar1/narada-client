import { describe, expect, it } from "vitest";
import * as api from "../src/index";
import * as adapterApi from "../src/adapter-api";

// A new export is a reviewed change (design Goal 3): update the list in the same pull request.
describe("exports", () => {
  it("@narada/core exports only the public API", () => {
    expect(Object.keys(api).sort()).toMatchInlineSnapshot(`
      [
        "NaradaError",
        "createClient",
      ]
    `);
  });

  it("@narada/core/adapter exports what adapters build on", () => {
    expect(Object.keys(adapterApi).sort()).toMatchInlineSnapshot(`
      [
        "ALL_TABLES",
        "BUS_VERSION",
        "CACHE_META_KEYS",
        "CACHE_TABLES",
        "FILE_MISSING",
        "FileMissingError",
        "Md5",
        "PERSISTENT_META_KEYS",
        "PERSISTENT_TABLES",
        "STORE_SCHEMA",
        "Sha256",
        "StoreError",
        "TABLES",
        "activityKey",
        "archivedKey",
        "assertValidRange",
        "compareKeys",
        "decodeKey",
        "encodeIndexValue",
        "encodeKey",
        "getPath",
        "isValidKey",
        "isValidKeyPart",
        "keyAt",
        "keyInRange",
        "normalizeKey",
        "openStoreWithRollback",
        "runSteps",
        "sqlStoreAdapter",
        "tablesAt",
        "targetKey",
        "validateSchema",
      ]
    `);
  });
});
