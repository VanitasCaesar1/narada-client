import type { Scenario } from "../context.ts";

// Leader handoff (web), Goal 1: closing the leader tab, or killing it during a handoff, moves the
// socket and the outbox to another tab without losing or repeating a write.
//
// Three tabs of one user: `a` starts first and leads; `b` and `c` queue for the lock in that order.
// A send made in `c` is held in flight at the leader (the proxy delays the POST); then `a` is
// closed and `b`, which is next in line, is killed while it takes over. `c` ends up leading and has
// to finish the write.
export const leaderHandoff: Scenario = {
  name: "leader-handoff",
  title: "Leader handoff",
  needs: ["tabs"],
  timeoutMs: 240_000,
  async run(t) {
    const controller = t.env.controller;
    if (controller?.close === undefined) throw new Error("this scenario needs a controller that can close a tab");
    const w = await t.world("handoff");
    const bob = t.peer(w.bob);
    const [a, b, c] = [await t.host("a"), await t.host("b"), await t.host("c")];

    const before = (await t.proxy.stats()).upgrades;
    await a.create(w.alice);
    await a.start();
    await a.waitFor("connection", "online", { timeoutMs: 40_000 });
    await t.expectViaProxy(before);
    for (const follower of [b, c]) {
      await follower.create(w.alice);
      await follower.start();
      await follower.waitFor("connection", "online", { timeoutMs: 40_000 });
    }
    t.log(`only the leader has a socket: the proxy has seen ${(await t.proxy.stats()).upgrades - before} upgrade(s)`);

    const path = `/api/v1/rooms/${w.dm}/messages`;
    const delay = await t.rule({ type: "delay", match: { method: "POST", path }, ms: 3000 });
    const key = await c.send(w.dm, "handoff-1");
    await c.waitFor("outbox", "outbox_has", { params: { kind: "send", status: "sending" }, timeoutMs: 15_000 });

    t.log("closing the leader tab, and killing the next one while it takes over");
    await controller.close("a");
    t.forget(a);
    await t.crashTab("b");
    t.forget(b);

    await c.waitFor("connection", "online", { timeoutMs: 90_000 });
    await t.eventually("handoff-1 reaches the server", () => bob.texts(w.dm), (texts) => texts.length >= 1, 90_000);
    await t.removeRule(delay);
    await c.waitFor("message", "message_status_is", { args: { room: w.dm, key }, params: { status: "sent" }, timeoutMs: 60_000 });
    await c.waitFor("outbox", "outbox_settled", { timeoutMs: 30_000 });
    await t.sleep(2000); // a repeat of the write would show up now
    t.expectEqual(await bob.texts(w.dm), ["handoff-1"], "the room on the server after the handoff (the write landed once)");

    t.log("the surviving tab leads: a new write goes through");
    await c.send(w.dm, "handoff-2");
    await c.waitFor("messages", "all_sent_once", { args: { room: w.dm }, params: { texts: ["handoff-1", "handoff-2"] }, timeoutMs: 40_000 });
    t.expectEqual(await bob.texts(w.dm), ["handoff-1", "handoff-2"], "the room on the server at the end");
  },
};
