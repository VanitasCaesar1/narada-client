import type { Scenario } from "../context.ts";

// First render before the first response (Goal 6; "Scenarios beyond the nine checks"): a room the
// device has seen shows its cached messages from local storage before any request returns.
// A delay rule holds every HTTP request for 5 s; the cached inbox and the cached messages must
// show well before that.
export const firstRender: Scenario = {
  name: "first-render",
  title: "First render before the first response",
  needs: ["restart"],
  timeoutMs: 120_000,
  async run(t) {
    const w = await t.world("render");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await bob.send(w.dm, "seen-1");
    await bob.send(w.dm, "seen-2");
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: ["seen-1", "seen-2"] } });
    await host.waitFor("inbox", "inbox_has_room", { params: { room: w.dm } });

    await host.stop();
    await host.restart();
    await t.rule({ type: "delay", match: { path: "/api/v1" }, ms: 5000 });
    const began = Date.now();
    await host.start();
    await host.waitFor("inbox", "inbox_has_room", { params: { room: w.dm }, timeoutMs: 3000 });
    await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: ["seen-1", "seen-2"] }, timeoutMs: 3000 });
    const took = Date.now() - began;
    t.log(`the cached inbox and room showed after ${took} ms, with every request held for 5000 ms`);
    t.expect(took < 4500, `the cache rendered before the held requests could have answered (${took} ms)`);
  },
};
