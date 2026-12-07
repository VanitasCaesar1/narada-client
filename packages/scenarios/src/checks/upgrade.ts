import type { Scenario } from "../context.ts";

// Upgrade (Goal 1): after an SDK upgrade that changes the store version, every queued write is
// kept and lands once; the cache may be rebuilt.
//
// The store version 1 is the real one; version 2 is the test-only schema of schema-v2.ts, whose
// steps add a payload field to outbox rows and rebuild the cache. Part two is the rollback rule:
// older code that meets a newer store recreates it when its outbox is empty, and otherwise fails
// with `store_too_new`.
export const upgrade: Scenario = {
  name: "upgrade",
  title: "Upgrade",
  needs: ["restart"],
  timeoutMs: 240_000,
  async run(t) {
    t.log("part 1: version 1 to version 2 with two writes queued");
    const w = await t.world("upgrade");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await bob.send(w.dm, "cached-1");
    await t.startOnline(host, w.alice, "v1");
    await host.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "cached-1" } });
    await host.waitFor("inbox", "inbox_has_room", { params: { room: w.dm } });

    await host.network(false);
    await host.waitFor("connection", "not_online");
    const one = await host.send(w.dm, "queued-up-1");
    const two = await host.send(w.dm, "queued-up-2");
    await host.waitFor("outbox", "outbox_count_of", { params: { kind: "send", status: "queued", count: 2 } });

    t.log("the app updates: the same store, opened by the SDK of store version 2");
    await host.restart("v2");
    await host.start();
    const inbox = await host.inbox();
    t.expect(inbox.rooms.length === 0, `the cache was rebuilt: the inbox is empty until the network answers (${JSON.stringify(inbox.rooms)})`);
    for (const key of [one, two]) {
      await host.waitFor("message", "message_status_is", { args: { room: w.dm, key }, params: { status: "pending" } });
    }
    await host.waitFor("outbox", "outbox_count_of", { params: { kind: "send", status: "queued", count: 2 } });
    t.expectEqual(await bob.texts(w.dm), ["cached-1"], "the room on the server before the network returns");

    await host.network(true);
    await host.waitFor("inbox", "inbox_has_room", { params: { room: w.dm }, timeoutMs: 60_000 }); // the inbox is rebuilt from the network
    await host.waitFor("messages", "all_sent_once", { args: { room: w.dm }, params: { texts: ["cached-1", "queued-up-1", "queued-up-2"] }, timeoutMs: 60_000 });
    await t.sleep(2500);
    t.expectEqual(await bob.texts(w.dm), ["cached-1", "queued-up-1", "queued-up-2"], "the room on the server (each queued write landed once, in order)");
    await host.close();

    t.log("part 2: older code meets a newer store");
    const d = await t.world("downgrade");
    const old = await t.host();
    await old.create(d.alice, "v2");
    await old.start();
    await old.waitFor("connection", "online", { timeoutMs: 40_000 });
    await old.waitFor("inbox", "inbox_has_room", { params: { room: d.dm } });

    t.log("with an empty outbox the store is recreated: only the cache is lost");
    await old.restart("v1");
    await old.start();
    await old.waitFor("connection", "online", { timeoutMs: 60_000 });
    await old.waitFor("inbox", "inbox_has_room", { params: { room: d.dm }, timeoutMs: 40_000 });

    t.log("with a queued write the start fails with store_too_new, and the write is kept");
    await old.restart("v2");
    await old.start();
    await old.network(false);
    await old.waitFor("connection", "not_online");
    const kept = await old.send(d.dm, "kept-1");
    await old.restart("v1");
    await old.start();
    await old.waitFor("connection", "blocked_with", { params: { code: "store_too_new" }, timeoutMs: 20_000 });
    await old.restart("v2");
    await old.start();
    await old.waitFor("message", "message_status_is", { args: { room: d.dm, key: kept }, params: { status: "pending" } });
    await old.network(true);
    await old.waitFor("message", "message_status_is", { args: { room: d.dm, key: kept }, params: { status: "sent" }, timeoutMs: 60_000 });
    await t.sleep(2000);
    t.expectEqual(await t.peer(d.bob).texts(d.dm), ["kept-1"], "the room on the server (the kept write landed once)");
  },
};
