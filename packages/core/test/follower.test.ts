// A follower tab with the real services of createServices: it writes its own outbox entries, loads
// older history in its own transaction, and runs no scheduler and no socket.

import { afterEach, describe, expect, it } from "vitest";
import { Actions } from "../src/actions";
import { Channels } from "../src/channels";
import { Connection } from "../src/connection";
import { Coordinator } from "../src/coordinator";
import { Outbox } from "../src/outbox/scheduler";
import { Uploads } from "../src/outbox/uploads";
import { Sync } from "../src/sync";
import { Timelines } from "../src/timeline/timeline";
import { createClient } from "../src/client";
import { FakeServer, SERVER, jwt, makeAdapter, seed, settle, setup, uniqueUser } from "./helpers";
import type { Setup } from "./helpers";
import { Ledger, messageOf, storedMessage, storedRoom } from "./timeline/rig";
import { ROOM, entries, rows, sentReply } from "./outbox/rig";
import { TabHub } from "./tabs";
import type { FakeTabs } from "./tabs";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

interface Real {
  s: Setup;
  tabs: FakeTabs;
  actions: Actions;
  timelines: Timelines;
  coordinator: Coordinator;
  /** The outbox runs only here. */
  outbox: Outbox;
}

/** The services as createServices builds them, over a tab of `hub`. */
function realTab(hub: TabHub, user?: string): Real {
  const connection = new Connection();
  const channels = new Channels(connection);
  const sync = new Sync(channels, connection);
  const timelines = new Timelines(channels, sync);
  const uploads = new Uploads();
  const outbox = new Outbox(timelines, uploads);
  const coordinator = new Coordinator([connection, channels, sync, uploads, outbox], outbox, timelines);
  const actions = new Actions(coordinator.control);
  const tabs = hub.tab();
  const s = setup({ ...(user === undefined ? {} : { user }), services: [coordinator, timelines, actions], adapter: { tabs } });
  cleanup.push(() => s.client.stop());
  return { s, tabs, actions, timelines, coordinator, outbox };
}

const history = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => messageOf(ROOM, from + i, `message${from + i}`));

/** A tab that holds the lock and never answers, so that every other tab follows. */
function frozenLeader(hub: TabHub): void {
  hub.tab().runAsLeader(() => new Promise(() => undefined));
}

describe("createClient's own services", () => {
  it("a follower starts, makes no call of its own, and stops cleanly", async () => {
    const hub = new TabHub();
    frozenLeader(hub);
    const server = new FakeServer();
    const user = uniqueUser();
    const adapter = makeAdapter(server, { tabs: hub.tab() });
    const client = createClient({ serverUrl: SERVER, user, getToken: () => Promise.resolve(jwt(user)), adapter });
    await client.start();
    await settle(8);
    expect(client.connection.get()).toEqual({ state: "connecting" });
    expect(server.calls).toEqual([]);
    await client.stop();
    expect(client.connection.get()).toEqual({ state: "stopped" });
  });
});

describe("a follower tab", () => {
  it("writes its own outbox entry and kicks the leader; it runs no scheduler and sends nothing", async () => {
    const hub = new TabHub();
    frozenLeader(hub);
    const f = realTab(hub);
    await f.s.client.start();
    await settle(8);
    await f.actions.send(ROOM, "hello");
    await settle(8);
    expect(await entries(f.s)).toMatchObject([{ kind: "send", status: "queued", payload: { text: "hello" } }]);
    expect(f.tabs.of("outbox:kick")).toHaveLength(1);
    expect(f.s.server.calls).toEqual([]); // no /server, no ticket, no POST /messages
  });

  it("the leader finds the entry in the store when it is kicked, and sends it", async () => {
    const hub = new TabHub();
    const user = "user-shared";
    const leader = realTab(hub, user);
    const follower = realTab(hub, user);
    leader.s.server.on(`POST /rooms/${ROOM}/messages`, (call) => sentReply(1, "message1", (call.body as { client_message_id: string }).client_message_id));
    await leader.s.client.start();
    await follower.s.client.start();
    await settle(8);
    await follower.actions.send(ROOM, "hello");
    await settle(16);
    expect(leader.s.server.count(`POST /rooms/${ROOM}/messages`)).toBe(1);
    expect(follower.s.server.calls).toEqual([]);
    expect(await entries(follower.s)).toMatchObject([{ kind: "send", status: "done" }]);
  });

  it("attaches a file in the follower: it is kept there and its row is written with the entry", async () => {
    const hub = new TabHub();
    frozenLeader(hub);
    const kept: string[] = [];
    const f = realTab(hub);
    f.s.adapter.files.keep = (file) => {
      kept.push(file.name);
      return Promise.resolve({ id: "kept1", name: file.name });
    };
    await f.s.client.start();
    await settle(8);
    await f.actions.send(ROOM, "", { attachments: [{ name: "a.png", type: "image/png", size: 10, uri: "file:///a.png" }] });
    expect(kept).toEqual(["a.png"]);
    expect(await rows(f.s, "outbox_files")).toMatchObject([{ name: "a.png" }]);
    expect(f.tabs.of("outbox:kick")).toHaveLength(1);
  });

  it("deleting a send that the leader is uploading cancels the upload through the kick", async () => {
    const hub = new TabHub();
    const user = "user-delete";
    const leader = realTab(hub, user);
    const follower = realTab(hub, user);
    const aborted: boolean[] = [];
    for (const t of [leader, follower]) {
      t.s.adapter.files.keep = (file) => Promise.resolve({ id: `kept-${file.name}`, name: file.name });
      t.s.adapter.files.hash = () => Promise.resolve({ sha256: "a".repeat(64), md5: "b".repeat(32) });
      t.s.adapter.files.open = () => Promise.resolve({});
      t.s.adapter.files.remove = () => Promise.resolve();
    }
    leader.s.adapter.upload = (_target, _body, _progress, signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => {
          aborted.push(true);
          reject(new Error("aborted"));
        });
      });
    leader.s.server.on(`POST /rooms/${ROOM}/uploads`, () =>
      new Response(JSON.stringify({ data: [{ id: "upload1", expires_at: null, upload: { url: "https://storage.example.com/u", method: "PUT", headers: {}, expires_at: "2030-01-01T00:00:00Z" } }] }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    await leader.s.client.start();
    await follower.s.client.start();
    await settle(8);
    await follower.actions.send(ROOM, "", { attachments: [{ name: "a.png", type: "image/png", size: 10, uri: "file:///a.png" }] });
    await settle(16);
    const [entry] = await entries(follower.s);
    expect(entry).toMatchObject({ status: "sending", phase: "uploading" });
    await follower.actions.remove(ROOM, `c:${entry?.op_id}`);
    await settle(16);
    expect(aborted).toEqual([true]);
    expect(await entries(follower.s)).toEqual([]);
  });

  it("loads older history by itself, in its own transaction, without a socket", async () => {
    const hub = new TabHub();
    frozenLeader(hub);
    const f = realTab(hub);
    const ledger = new Ledger(ROOM, f.s);
    ledger.messages = history(1, 120);
    ledger.highWater = 120;
    await seed(f.s, "rooms", [storedRoom(ROOM, { cursor: 120, range_start: 71, range_end: 120 })]);
    await seed(f.s, "messages", Array.from({ length: 50 }, (_, i) => storedMessage(ROOM, 71 + i, `message${71 + i}`)));
    await f.s.client.start();
    await settle(8);
    expect(await f.timelines.loadOlder(ROOM)).toEqual({ loaded: 50, hasOlder: true });
    const store = await f.s.openStore();
    const seqs = (await store.read(["messages"], (tx) => tx.getAll("messages", null))).map((m) => m["sequence"]);
    await store.close();
    expect(seqs).toHaveLength(100);
    expect(f.s.server.calls.map((c) => c.path.split("?")[0])).toEqual([`/rooms/${ROOM}/history`]);
  });
});
