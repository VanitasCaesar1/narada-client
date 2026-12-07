import type { Scenario } from "../context.ts";

// Forced resync (Goal 1): an expired sync cursor drops every cached message, keeps every queued
// write, and rebuilds the inbox.
//
// The client is offline with a message queued when the proxy's `respond` rule answers the next
// `GET /sync` with `409 sync_cursor_expired`. Delay rules stretch the rebuild, so the scenario can
// see the inbox and the room while they are being rebuilt.
export const forcedResync: Scenario = {
  name: "forced-resync",
  title: "Forced resync",
  needs: [],
  timeoutMs: 180_000,
  async run(t) {
    const w = await t.world("resync");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "messages_loaded", { args: { room: w.dm } });
    await bob.send(w.dm, "resync-1");
    await bob.send(w.dm, "resync-2");
    await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: ["resync-1", "resync-2"] } });
    await host.waitFor("inbox", "inbox_has_room", { params: { room: w.dm } });

    await host.network(false);
    await host.waitFor("connection", "not_online");
    const key = await host.send(w.dm, "queued-1");
    await host.waitFor("message", "message_status_is", { args: { room: w.dm, key }, params: { status: "pending" } });

    const sync = "/api/v1/sync";
    await t.rule({ type: "delay", match: { method: "GET", path: sync }, ms: 2000 });
    await t.rule({ type: "delay", match: { method: "GET", path: `/api/v1/rooms/${w.dm}/history` }, ms: 2500 });
    await t.failNext("GET", sync, 409, "sync_cursor_expired");
    t.log("the network returns; the next sync call is told its cursor expired");
    await host.network(true);

    await host.waitFor("inbox", "inbox_loading", { timeoutMs: 40_000 }); // the cursor is gone: the inbox is being rebuilt
    await host.waitFor("messages", "dropped_cache", { args: { room: w.dm }, params: { gone: ["resync-1", "resync-2"] }, timeoutMs: 40_000 }); // every cached message is dropped

    await host.waitFor("inbox", "inbox_has_room", { params: { room: w.dm }, timeoutMs: 40_000 });
    await host.waitFor("messages", "all_sent_once", { args: { room: w.dm }, params: { texts: ["resync-1", "resync-2", "queued-1"] }, timeoutMs: 60_000 });
    await t.sleep(2000);
    t.expectEqual(await bob.texts(w.dm), ["resync-1", "resync-2", "queued-1"], "the room on the server (the queued write landed once)");
    const outbox = await host.outbox();
    t.expect(outbox.every((e) => e.status === "done"), `no queued write is left over: ${JSON.stringify(outbox)}`);
  },
};
