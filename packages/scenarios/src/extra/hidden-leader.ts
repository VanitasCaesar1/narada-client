import type { Scenario } from "../context.ts";

// A visible follower takes over from a hidden leader, including a frozen one ("Scenarios beyond
// the nine checks"). The leader's socket is the only socket, so a takeover shows as a new upgrade at
// the proxy. A write made by the visible tab must go out after the takeover.
export const hiddenLeader: Scenario = {
  name: "hidden-leader",
  title: "A visible follower takes over from a hidden leader",
  needs: ["tabs"],
  timeoutMs: 240_000,
  async run(t) {
    const controller = t.env.controller;
    if (controller?.setHidden === undefined) throw new Error("this scenario needs a controller that can hide a tab");
    const w = await t.world("hiddenleader");
    const bob = t.peer(w.bob);

    t.log("part 1: the leader tab is hidden");
    const [a, b] = [await t.host("a"), await t.host("b")];
    await t.startOnline(a, w.alice);
    await controller.setHidden("a", true);
    const upgradesBefore = (await t.proxy.stats()).upgrades;
    await b.create(w.alice);
    await b.start();
    await b.waitFor("connection", "online", { timeoutMs: 60_000 });
    await t.eventually("the visible tab opened a socket of its own", async () => (await t.proxy.stats()).upgrades, (n) => n > upgradesBefore, 30_000);
    await b.send(w.dm, "from-visible-1");
    await b.waitFor("messages", "all_sent_once", { args: { room: w.dm }, params: { texts: ["from-visible-1"] }, timeoutMs: 40_000 });
    t.expectEqual(await bob.texts(w.dm), ["from-visible-1"], "the room on the server after the takeover");

    if (controller.freeze === undefined) {
      t.log("part 2 is skipped: this controller cannot freeze a tab");
      return;
    }
    t.log("part 2: the leader tab is frozen (it cannot answer a request to give the lock up)");
    const c = await t.host("c");
    await c.create(w.alice);
    await c.start();
    const upgrades = (await t.proxy.stats()).upgrades;
    await controller.setHidden("b", true);
    await controller.freeze("b", 30_000);
    await c.send(w.dm, "from-visible-2");
    await t.eventually("the visible tab took the lock from the frozen one", async () => (await t.proxy.stats()).upgrades, (n) => n > upgrades, 60_000);
    await c.waitFor("messages", "all_sent_once", { args: { room: w.dm }, params: { texts: ["from-visible-1", "from-visible-2"] }, timeoutMs: 60_000 });
    t.expectEqual(await bob.texts(w.dm), ["from-visible-1", "from-visible-2"], "the room on the server after the second takeover");
  },
};
