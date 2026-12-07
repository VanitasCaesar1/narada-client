import type { Scenario } from "../context.ts";

// Hidden elsewhere (Goal 1): a message hidden on device A while device B's sync cursor expires is
// not shown on B after B resyncs, and stays hidden when a later edit of it arrives live.
//
// Device B is the client under test. Device A is a second device of the same user, driven through
// the REST API. B is stopped while A hides the message, and its next sync is answered with
// `409 sync_cursor_expired`, so B's snapshot carries no `message_hides` (a snapshot never does).
//
// A restarted client shows its cached messages at once and reports `online` as soon as its sync has
// begun, not when it is done: the cache still holds the hidden message until the resync drops it.
// A delay on the room's history keeps the room empty and loading for a while after the drop, so the
// scenario waits for that (the proof that the resync happened) before it looks at the room.
export const hiddenElsewhere: Scenario = {
  name: "hidden-elsewhere",
  title: "Hidden elsewhere",
  needs: ["restart"],
  timeoutMs: 180_000,
  async run(t) {
    const w = await t.world("hidden");
    const host = await t.host();
    const bob = t.peer(w.bob);
    const deviceA = t.peer(w.alice);

    const secret = await bob.send(w.dm, "secret-1");
    await bob.send(w.dm, "keep-1");
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "texts_are", { args: { room: w.dm }, params: { texts: ["secret-1", "keep-1"] } });

    t.log("device B closes; device A hides the message");
    await host.stop();
    await deviceA.hide(w.dm, secret.id);

    await t.rule({ type: "delay", match: { method: "GET", path: `/api/v1/rooms/${w.dm}/history` }, ms: 2500 });
    await t.failNext("GET", "/api/v1/sync", 409, "sync_cursor_expired");
    await host.restart();
    await host.start();
    await host.waitFor("connection", "online", { timeoutMs: 60_000 });
    // The resync dropped every cached message, the hidden one with the rest; the room reloads from the network.
    await host.waitFor("messages", "dropped_cache", { args: { room: w.dm }, params: { gone: ["secret-1", "keep-1"] }, timeoutMs: 40_000 });
    await host.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "keep-1" }, timeoutMs: 40_000 });
    const afterResync = await host.messages(w.dm);
    t.expect(!afterResync.messages.some((m) => m.text === "secret-1"), `the hidden message is not shown after the resync: ${JSON.stringify(afterResync.messages.map((m) => m.text))}`);

    t.log("bob edits the hidden message; the event arrives live");
    await bob.edit(w.dm, secret.id, "secret-1 edited");
    await bob.send(w.dm, "after-1"); // events arrive in order: once this shows, the edit has been processed
    await host.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "after-1" }, timeoutMs: 30_000 });
    await t.sleep(1000);
    const end = await host.messages(w.dm);
    const texts = end.messages.map((m) => m.text);
    t.expect(!texts.includes("secret-1") && !texts.includes("secret-1 edited"), `the hidden message stays hidden after its edit: ${JSON.stringify(texts)}`);
    t.expectEqual(end.messages.filter((m) => m.type === "text").map((m) => m.text), ["keep-1", "after-1"], "what B shows");
  },
};
