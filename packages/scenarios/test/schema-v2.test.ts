import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { dumpRows, loadRows } from "@narada/adapter-tests";
import type { RowDump } from "@narada/adapter-tests";
import { ALL_TABLES, STORE_SCHEMA, openStoreWithRollback } from "@narada/core/adapter";
import type { OutboxEntry } from "@narada/core/adapter";
import { createClient } from "@narada/core";
import { createTestClient } from "@narada/core/testing";
import { FAKE_SERVER_URL, FakeNaradaServer, RefusingSocket, fakeJwt } from "../src/fake-server.ts";
import { nodeAdapter } from "../src/node-host.ts";
import { SCHEMA_V2, V2_MARKER, addPayloadField } from "../src/schema-v2.ts";

const fixture = JSON.parse(readFileSync(fileURLToPath(new URL("../fixtures/outbox-v1.json", import.meta.url)), "utf8")) as RowDump;
const adapter = nodeAdapter();

let counter = 0;
const uniqueName = (): string => `scenarios-v2-${(counter += 1)}`;

async function storeWithFixture(name: string): Promise<void> {
  const store = await adapter.openStore(name, STORE_SCHEMA);
  await loadRows(store, fixture);
  await store.close();
}

describe("the outbox fixture", () => {
  it("was written by version 1 of the store and holds the entries an upgrade must keep", () => {
    const outbox = fixture["outbox"] as unknown as OutboxEntry[];
    expect(outbox.map((e) => e.kind).sort()).toEqual(["reaction", "send", "send"]);
    const reaction = outbox.find((e) => e.kind === "reaction");
    const first = outbox.find((e) => e.kind === "send" && e.error !== undefined);
    expect(reaction?.depends_on).toEqual([first?.op_id]);
    expect(fixture["meta"]?.find((r) => r["name"] === "schema_version")?.["value"]).toBe(1);
    // Nothing of a real server or a real person is in a fixture.
    expect(JSON.stringify(fixture)).not.toMatch(/token|password|secret/i);
  });
});

describe("addPayloadField", () => {
  const entry = (payload: unknown): OutboxEntry => ({ op_id: "op1", room_id: "room1", kind: "send", depends_on: [], payload, status: "queued", attempts: 0 }) as unknown as OutboxEntry;

  it("adds the marker to an object payload and keeps the rest", () => {
    expect(addPayloadField(entry({ text: "message1" })).payload).toEqual({ text: "message1", [V2_MARKER]: true });
  });

  it("leaves a payload that is not an object alone", () => {
    for (const payload of [null, true, ["x"]]) expect(addPayloadField(entry(payload)).payload).toEqual(payload);
  });
});

describe("the upgrade from version 1 to the test version 2", () => {
  it("adds the marker to every payload, clears the cache and keeps everything else of the outbox", async () => {
    const name = uniqueName();
    await storeWithFixture(name);
    const upgraded = await adapter.openStore(name, SCHEMA_V2);
    try {
      const dump = await dumpRows(upgraded, [...ALL_TABLES]);
      const before = fixture["outbox"] as unknown as OutboxEntry[];
      const after = dump["outbox"] as unknown as OutboxEntry[];
      expect(after.map((e) => e.op_id)).toEqual(before.map((e) => e.op_id));
      for (const [i, entry] of after.entries()) {
        const old = before[i] as OutboxEntry;
        const payload = old.payload as Record<string, unknown> | null;
        expect(entry.payload).toEqual(typeof payload === "object" && payload !== null ? { ...payload, [V2_MARKER]: true } : payload);
        expect({ ...entry, payload: null }).toEqual({ ...old, payload: null });
      }
      expect(dump["messages"]).toEqual([]);
      expect(dump["rooms"]).toEqual([]);
      expect(dump["meta"]?.find((r) => r["name"] === "schema_version")?.["value"]).toBe(SCHEMA_V2.version);
    } finally {
      await upgraded.destroy();
    }
  });

  it("is what a client opened with createTestClient runs on: the queued sends are still there", async () => {
    const name = "user1";
    const server = new FakeNaradaServer(name);
    const options = {
      serverUrl: FAKE_SERVER_URL,
      user: name,
      getToken: () => Promise.resolve(fakeJwt(name)),
      adapter: { ...adapter, fetch: server.fetch, WebSocket: RefusingSocket as unknown as typeof adapter.WebSocket },
      logLevel: "error" as const,
      logger: () => undefined,
    };
    // Version 1 writes the store (one queued send) ...
    const first = createClient(options);
    await first.start();
    await first.send("room1", "message1");
    await first.stop();
    // ... and a client of version 2 opens it.
    const second = createTestClient(options, { schema: SCHEMA_V2 });
    await second.start();
    try {
      const outbox = (await second.inspect()).outbox;
      expect(outbox.filter((e) => e.kind === "send")).toHaveLength(1);
    } finally {
      await second.stop();
    }
  });
});

describe("the rollback from version 2 to version 1", () => {
  it("fails with store_too_new while the outbox holds entries, and changes nothing", async () => {
    const name = uniqueName();
    await storeWithFixture(name);
    const upgraded = await adapter.openStore(name, SCHEMA_V2);
    await upgraded.close();
    await expect(openStoreWithRollback(adapter, name, STORE_SCHEMA)).rejects.toMatchObject({ code: "store_too_new" });
    const again = await adapter.openStore(name, SCHEMA_V2);
    try {
      expect(((await dumpRows(again, ["outbox"]))["outbox"] ?? []).length).toBe(3);
    } finally {
      await again.destroy();
    }
  });

  it("recreates the store when the outbox is empty", async () => {
    const name = uniqueName();
    const newer = await adapter.openStore(name, SCHEMA_V2);
    await newer.close();
    const store = await openStoreWithRollback(adapter, name, STORE_SCHEMA);
    try {
      expect((await dumpRows(store, ["outbox"]))["outbox"]).toEqual([]);
    } finally {
      await store.destroy();
    }
  });
});
