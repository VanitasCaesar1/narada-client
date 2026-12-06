import type { Scenario } from "../context.ts";
import type { ServerMessage } from "../peer.ts";

// Dependent writes (Goal 1): an edit and a reaction made on a message that is still queued apply
// after its send, in order, and a second edit applies after the first.
//
// The proxy delays the send's POST, so the send is `sending` when the edits are made; they cannot
// fold into a queued send, they depend on it. (The fold case is a unit test.)
export const dependentWrites: Scenario = {
  name: "dependent-writes",
  title: "Dependent writes",
  needs: [],
  timeoutMs: 120_000,
  async run(t) {
    const w = await t.world("dependent");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "messages_loaded", { args: { room: w.dm } });

    const delay = await t.rule({ type: "delay", match: { method: "POST", path: `/api/v1/rooms/${w.dm}/messages` }, ms: 2000 });
    const key = await host.send(w.dm, "dep-1");
    await host.waitFor("outbox", "outbox_has", { params: { kind: "send", status: "sending" }, timeoutMs: 10_000 });
    await host.edit(w.dm, key, "dep-1 edit A");
    await host.react(w.dm, key, "👍", true);
    await host.edit(w.dm, key, "dep-1 edit B");
    t.expectEqual(await bob.texts(w.dm), [], "the room on the server while the send is held back");

    await host.waitFor("message", "message_edited_to", { args: { room: w.dm, key }, params: { text: "dep-1 edit B" }, timeoutMs: 60_000 });
    await host.waitFor("message", "message_reacted", { args: { room: w.dm, key }, params: { emoji: "👍" }, timeoutMs: 30_000 });
    await t.removeRule(delay);
    await host.waitFor("outbox", "outbox_settled", { timeoutMs: 30_000 });

    const history: ServerMessage[] = (await bob.history(w.dm)).filter((m) => m.type === "text");
    t.expectEqual(history.map((m) => m.body), ["dep-1 edit B"], "the room on the server (one message, with the last edit)");
    t.expect(history[0]?.edited_at !== null, "the message has edited_at set");
    t.expect(history[0]?.reactions.length === 1 && history[0].reactions[0]?.emoji === "👍", `the message has the reaction: ${JSON.stringify(history[0]?.reactions)}`);
  },
};
