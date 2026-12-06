import type { Scenario } from "../context.ts";

// Sequence gap (Goal 1): events withheld during a disconnect are replayed in order, with no
// duplicate and no gap in the rendered timeline. The proxy holds the room's events and cuts the
// socket; when both rules go, the client reconnects and finds the room ahead of its cursor.
export const sequenceGap: Scenario = {
  name: "sequence-gap",
  title: "Sequence gap",
  needs: [],
  timeoutMs: 180_000,
  async run(t) {
    const w = await t.world("gap");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "messages_loaded", { args: { room: w.dm } });

    await bob.send(w.dm, "gap-1");
    await host.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "gap-1" } });

    const hold = await t.rule({ type: "hold_events", roomId: w.dm });
    for (const n of [2, 3, 4]) await bob.send(w.dm, `gap-${n}`);
    await t.sleep(1000);
    await host.waitFor("messages", "lacks_text", { args: { room: w.dm }, params: { text: "gap-2" }, timeoutMs: 3000 }); // the proxy really held them
    const cut = await t.rule({ type: "cut" });
    await host.waitFor("connection", "not_online", { timeoutMs: 30_000 });

    t.log("releasing the held events and the connection");
    await t.removeRule(hold);
    await t.removeRule(cut);
    await host.waitFor("connection", "online", { timeoutMs: 60_000 });
    const all = ["gap-1", "gap-2", "gap-3", "gap-4"];
    await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: all }, timeoutMs: 40_000 });

    await bob.send(w.dm, "gap-5");
    await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: [...all, "gap-5"] }, timeoutMs: 20_000 });
    await t.sleep(1500); // a late duplicate would show up now
    const view = await host.messages(w.dm);
    t.expectEqual(view.messages.filter((m) => m.type === "text").map((m) => m.text), [...all, "gap-5"], "the timeline after the replay");
    t.expect(new Set(view.messages.map((m) => m.key)).size === view.messages.length, "every message is shown once (unique keys)");
    t.expectEqual(await bob.texts(w.dm), [...all, "gap-5"], "the room on the server");
  },
};
