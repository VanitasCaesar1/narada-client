import type { Scenario } from "../context.ts";
import type { MessagesView } from "../views.ts";

/** More events than the client's replay limit (1,000), counting the edit and the delete. */
export const BULK_MESSAGES = 1005;
const CONCURRENCY = 8;
const MAX_OLDER_PAGES = 40;

// Large gap (Goal 1): a gap of more than 1,000 events drops the room's older cached messages,
// shows the newest page, and loads older history from the server as the user scrolls, with no
// deleted or edited message showing old content.
//
// The proxy holds the room's events while the runner posts the messages as bob through the admin
// API (the admin API is not rate limited), and bob edits and deletes two messages the client had cached.
export const largeGap: Scenario = {
  name: "large-gap",
  title: "Large gap",
  needs: [],
  timeoutMs: 300_000,
  async run(t) {
    const w = await t.world("largegap");
    const host = await t.host();
    const bob = t.peer(w.bob);
    await t.startOnline(host, w.alice);
    await host.waitFor("messages", "messages_loaded", { args: { room: w.dm } });

    const old1 = await bob.send(w.dm, "old-1");
    const old2 = await bob.send(w.dm, "old-2");
    await host.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "old-2" } });
    await host.waitFor("messages", "has_text", { args: { room: w.dm }, params: { text: "old-1" } });

    const hold = await t.rule({ type: "hold_events", roomId: w.dm });
    t.log(`posting ${BULK_MESSAGES} messages as bob through the admin API, ${CONCURRENCY} at a time`);
    let next = 1;
    const worker = async (): Promise<void> => {
      while (next <= BULK_MESSAGES) {
        const n = next++;
        await t.env.admin.postMessage(w.dm, { type: "text", body: `bulk-${n}`, sender_subject: w.bob, client_message_id: crypto.randomUUID() });
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    t.log("bob edits one older message and deletes another");
    await bob.edit(w.dm, old1.id, "old-1 (edited)");
    await bob.remove(w.dm, old2.id);

    const cut = await t.rule({ type: "cut" });
    await host.waitFor("connection", "not_online", { timeoutMs: 30_000 });
    await t.removeRule(hold);
    await t.removeRule(cut);
    await host.waitFor("connection", "online", { timeoutMs: 60_000 });

    t.log("the newest page shows, and the older cached messages are gone");
    const newest = await host.waitFor<MessagesView>("messages", "has_text", {
      args: { room: w.dm },
      params: { text: `bulk-${BULK_MESSAGES}` },
      timeoutMs: 60_000,
    });
    t.expect(newest.messages.length <= 100, `the newest page is one page (at most 100 messages), not the whole room: ${newest.messages.length} messages`);
    t.expect(newest.hasOlder, "the timeline says there is older history to load");
    t.expect(!newest.messages.some((m) => m.text === "old-1" || m.text === "old-2"), "the cached old-1 and old-2 are not shown");

    t.log("scrolling up loads older pages");
    let view: MessagesView = newest;
    for (let page = 1; page <= MAX_OLDER_PAGES; page++) {
      if (view.messages.some((m) => m.text === "old-1 (edited)")) break;
      await host.loadOlder(w.dm);
      view = await host.messages(w.dm);
      t.log(`after ${page} older page(s): ${view.messages.length} messages, hasOlder ${view.hasOlder}`);
    }
    const shown = view.messages.filter((m) => m.type === "text");
    const edited = shown.find((m) => m.text === "old-1 (edited)");
    t.expect(edited !== undefined && edited.editedAt !== null, "old-1 shows its edit (new text, edited time set)");
    t.expect(!shown.some((m) => m.text === "old-1"), "the old text of old-1 is nowhere");
    t.expect(shown.some((m) => m.deleted && m.text === null), "old-2 shows as deleted");
    t.expect(!shown.some((m) => m.text === "old-2"), "the old text of old-2 is nowhere");
    t.expect(new Set(view.messages.map((m) => m.key)).size === view.messages.length, "every message is shown once (unique keys)");
    const bulk = shown.filter((m) => m.text?.startsWith("bulk-") === true).length;
    t.expectEqual(bulk, BULK_MESSAGES, "the bulk messages loaded in total");
  },
};
