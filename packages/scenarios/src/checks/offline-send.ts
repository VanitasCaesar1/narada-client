import type { Scenario } from "../context.ts";

// Offline send (Goal 1): a message sent offline shows as pending, survives an app restart, and
// lands exactly once when the network returns. A failed send shows as failed until the user
// retries or discards it.
//
// "Offline" is the host's own network switch (`network`): the proxy has no rule that makes HTTP
// fail for as long as a scenario wants. The restart is the host's restart primitive; the
// handle keeps the network off across it, as an app restarted without signal would be.
export const offlineSend: Scenario = {
  name: "offline-send",
  title: "Offline send",
  needs: ["restart"],
  timeoutMs: 180_000,
  async run(t) {
    const w = await t.world("offline");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "messages_loaded", { args: { room: w.dm } });

    t.log("going offline: the socket drops and HTTP fails");
    await host.network(false);
    await host.waitFor("connection", "not_online");

    const key = await host.send(w.dm, "offline-1");
    await host.waitFor("message", "message_status_is", { args: { room: w.dm, key }, params: { status: "pending" } });
    t.expectEqual(await bob.texts(w.dm), [], "the room on the server while the sender is offline");

    t.log("restarting the app with the message still queued, and still offline");
    await host.restart();
    await host.start();
    await host.waitFor("message", "message_status_is", { args: { room: w.dm, key }, params: { status: "pending" } });
    await host.waitFor("outbox", "outbox_count_of", { params: { kind: "send", status: "queued", count: 1 } });
    t.expectEqual(await bob.texts(w.dm), [], "the room on the server after the restart, still offline");

    t.log("the network returns");
    await host.network(true);
    await host.waitFor("message", "message_status_is", { args: { room: w.dm, key }, params: { status: "sent" }, timeoutMs: 40_000 });
    await t.eventually("the server has the message", () => bob.texts(w.dm), (texts) => texts.length >= 1);
    await t.sleep(2500); // a second copy from a late retry would show up now
    t.expectEqual(await bob.texts(w.dm), ["offline-1"], "the room on the server once the sender is back (the message lands exactly once)");
    await host.waitFor("messages", "has_text_once", { args: { room: w.dm }, params: { text: "offline-1" } });

    t.log("a send the server refuses shows as failed until it is retried");
    const path = `/api/v1/rooms/${w.dm}/messages`;
    await t.failNext("POST", path, 403, "send_blocked");
    const failed = await host.send(w.dm, "failed-1");
    await host.waitFor("message", "message_failed_with", { args: { room: w.dm, key: failed }, params: { code: "send_blocked" } });
    await t.sleep(1500);
    await host.waitFor("message", "message_failed_with", { args: { room: w.dm, key: failed }, params: { code: "send_blocked" }, timeoutMs: 2000 }); // still failed, not retried by itself
    t.expectEqual(await bob.texts(w.dm), ["offline-1"], "the room while the send is failed");
    await host.retry(w.dm, failed);
    await host.waitFor("message", "message_status_is", { args: { room: w.dm, key: failed }, params: { status: "sent" }, timeoutMs: 40_000 });
    await t.eventually("the retried message is on the server", () => bob.texts(w.dm), (texts) => texts.length >= 2);
    t.expectEqual(await bob.texts(w.dm), ["offline-1", "failed-1"], "the room after the retry");

    t.log("a failed send can be discarded");
    await t.failNext("POST", path, 403, "send_blocked");
    const dropped = await host.send(w.dm, "failed-2");
    await host.waitFor("message", "message_failed_with", { args: { room: w.dm, key: dropped }, params: { code: "send_blocked" } });
    await host.discard(w.dm, dropped);
    await host.waitFor("message", "message_gone", { args: { room: w.dm, key: dropped } });
    await host.waitFor("messages", "lacks_text", { args: { room: w.dm }, params: { text: "failed-2" } });
    t.expectEqual(await bob.texts(w.dm), ["offline-1", "failed-1"], "the room after the discard");
  },
};
