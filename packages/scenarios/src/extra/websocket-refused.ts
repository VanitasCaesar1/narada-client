import type { Scenario } from "../context.ts";

// WebSocket refused (Goal 1 of the parent design; "Scenarios beyond the nine checks"): the proxy
// refuses socket upgrades, and sends still go out over HTTP. The client never goes online, and the
// message still reaches the server once.
export const websocketRefused: Scenario = {
  name: "websocket-refused",
  title: "WebSocket refused",
  needs: [],
  timeoutMs: 120_000,
  async run(t) {
    const w = await t.world("refused");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await t.rule({ type: "refuse_upgrade" });
    await host.create(w.alice);
    await host.start();
    await t.sleep(3000);
    const connection = await host.read<{ state: string }>("connection");
    t.expect(connection.state !== "online", `with the upgrade refused the client is not online (it is ${connection.state})`);

    await host.send(w.dm, "refused-1");
    await t.eventually("the message reaches the server over HTTP", () => bob.texts(w.dm), (texts) => texts.length >= 1, 40_000);
    await t.sleep(2000);
    t.expectEqual(await bob.texts(w.dm), ["refused-1"], "the room on the server (the message landed once)");
    const after = await host.read<{ state: string }>("connection");
    t.log(`the client's state at the end: ${after.state}`);
  },
};
