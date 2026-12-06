// Writes a store with the real code of this SDK version and dumps its rows: the source of
// fixtures/outbox-v1.json (design, Group 12: "from version 1's writer"). A real client, started
// against a fake server with a socket that never connects, queues sends, an edit and a reaction the way the app
// does; the dump is what the store holds. Ids and times are fixed, so the dump is the same on every run.

import "fake-indexeddb/auto";
import { dumpRows } from "@narada/adapter-tests";
import type { RowDump } from "@narada/adapter-tests";
import { createClient } from "@narada/core";
import { ALL_TABLES } from "@narada/core/adapter";
import type { RuntimeAdapter, Store } from "@narada/core/adapter";
import { FAKE_SERVER_URL, FakeNaradaServer, RefusingSocket, fakeJwt } from "./fake-server.ts";
import { nodeAdapter } from "./node-host.ts";

const USER = "fixture-user1";
const ROOM = "room1";

/** A counter-based UUID source: version 4 shaped, the same sequence on every run. */
function uuids(): () => string {
  let n = 0;
  return () => `00000000-0000-4000-8000-${String((n += 1)).padStart(12, "0")}`;
}

export async function writeFixtureRows(): Promise<RowDump> {
  // The retry backoff has jitter from Math.random: a constant keeps `next_attempt_at` the same on every run.
  const random = Math.random;
  Math.random = () => 0.5;
  try {
    return await writeRows();
  } finally {
    Math.random = random;
  }
}

async function writeRows(): Promise<RowDump> {
  const server = new FakeNaradaServer(USER, { sendFailure: { status: 500, code: "internal" } });
  let clock = 1_700_000_000_000;
  const base = nodeAdapter();
  let opened: Store | undefined;
  const adapter: RuntimeAdapter = {
    ...base,
    fetch: server.fetch,
    WebSocket: RefusingSocket as unknown as RuntimeAdapter["WebSocket"],
    randomUUID: uuids(),
    now: () => (clock += 1000),
    openStore: async (name, schema) => {
      opened = await base.openStore(name, schema);
      return opened;
    },
  };
  const client = createClient({
    serverUrl: FAKE_SERVER_URL,
    user: USER,
    getToken: () => Promise.resolve(fakeJwt(USER)),
    adapter,
    logLevel: "error",
    logger: () => undefined,
  });
  await client.start();
  try {
    await client.send(ROOM, "queued-1");
    await client.send(ROOM, "queued-2");
    // An edit and a reaction of the first send depend on it: the entries an upgrade must keep in order.
    const first = (await client.inspect()).outbox.find((e) => e.kind === "send");
    if (first === undefined) throw new Error("no send entry was written");
    await client.edit(ROOM, `c:${first.opId}`, "queued-1 (edited)");
    await client.react(ROOM, `c:${first.opId}`, "👍", true);
    if (opened === undefined) throw new Error("the client never opened its store");
    return await dumpRows(opened, [...ALL_TABLES]);
  } finally {
    await client.stop();
    await opened?.close();
  }
}
