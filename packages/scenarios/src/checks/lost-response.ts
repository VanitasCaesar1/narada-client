import type { Scenario } from "../context.ts";

// Lost response (Goal 1): a send whose HTTP response is dropped is retried and appears once, on
// the sender and on every other member. The proxy's `drop_response` lets the server handle the
// request and hangs up on the client; the client retries with the same client message id.
export const lostResponse: Scenario = {
  name: "lost-response",
  title: "Lost response",
  needs: [],
  timeoutMs: 120_000,
  async run(t) {
    const w = await t.world("lost");
    const host = await t.host();
    const bob = t.peer(w.bob);
    const carol = t.peer(w.carol);
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "messages_loaded", { args: { room: w.group } });

    await t.rule({ type: "drop_response", match: { method: "POST", path: `/api/v1/rooms/${w.group}/messages` } });
    const key = await host.send(w.group, "lost-1");
    await host.waitFor("message", "message_status_is", { args: { room: w.group, key }, params: { status: "sent" }, timeoutMs: 60_000 });

    for (const [name, peer] of [["bob", bob], ["carol", carol]] as const) {
      await t.eventually(`${name} sees the message`, () => peer.texts(w.group), (texts) => texts.length >= 1);
    }
    await t.sleep(3000); // a duplicate from the retry would have arrived by now
    t.expectEqual(await bob.texts(w.group), ["lost-1"], "bob's view of the group");
    t.expectEqual(await carol.texts(w.group), ["lost-1"], "carol's view of the group");
    await host.waitFor("messages", "has_text_once", { args: { room: w.group }, params: { text: "lost-1" } });
    const outbox = await host.outbox();
    t.log(`the sender's outbox: ${JSON.stringify(outbox)}`);
  },
};
