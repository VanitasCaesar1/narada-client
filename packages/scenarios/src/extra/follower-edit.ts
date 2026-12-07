import type { Scenario } from "../context.ts";

// A follower tab edits while the leader sends ("Scenarios beyond the nine checks"): two tabs of
// one user share the store; the leader tab sends a message while the follower tab edits an
// earlier one. Both writes land, and both tabs show the same timeline.
export const followerEdit: Scenario = {
  name: "follower-edit",
  title: "A follower tab edits while the leader sends",
  needs: ["tabs"],
  timeoutMs: 180_000,
  async run(t) {
    const w = await t.world("follower");
    const bob = t.peer(w.bob);
    const [leader, follower] = [await t.host("a"), await t.host("b")];
    await t.startOnline(leader, w.alice);
    await follower.create(w.alice);
    await follower.start();
    await follower.waitFor("connection", "online", { timeoutMs: 40_000 });
    await leader.waitFor("messages", "messages_loaded", { args: { room: w.dm } });
    await follower.waitFor("messages", "messages_loaded", { args: { room: w.dm } });

    const base = await leader.send(w.dm, "base-1");
    await leader.waitFor("message", "message_status_is", { args: { room: w.dm, key: base }, params: { status: "sent" }, timeoutMs: 30_000 });
    await follower.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "base-1" }, timeoutMs: 30_000 });

    t.log("the leader sends while the follower edits");
    await Promise.all([leader.send(w.dm, "from-leader-1"), follower.edit(w.dm, base, "base-1 (edited)")]);
    for (const host of [leader, follower]) {
      await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: ["base-1 (edited)", "from-leader-1"] }, timeoutMs: 40_000 });
    }
    const history = (await bob.history(w.dm)).filter((m) => m.type === "text");
    t.expectEqual(history.map((m) => m.body), ["base-1 (edited)", "from-leader-1"], "the room on the server");
    t.expect(history[0]?.edited_at !== null, "base-1 has edited_at set");
  },
};
