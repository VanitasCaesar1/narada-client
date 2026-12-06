import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RoomEvent } from "@narada/protocol";
import { applyEvent, storeMessage, storePage } from "../../src/timeline/apply";
import type { Applied, MessageRow } from "../../src/timeline/apply";
import { openMemoryStore } from "../../src/store/memory";
import { STORE_SCHEMA } from "../../src/store/schema";
import type { Row, Store } from "../../src/store/types";
import { ROOM, STAMP, created, deleted, edited, eventOf, makeRoom, messageOf, reacted, storedMessage } from "./rig";

type Room = Parameters<typeof applyEvent>[2];

let store: Store;
let counter = 0;

beforeEach(async () => {
  counter += 1;
  store = await openMemoryStore(`apply-test-${counter}`, STORE_SCHEMA);
});
afterEach(async () => {
  await store.destroy();
});

const TABLES = ["rooms", "messages", "hidden_messages"];
const room = (over: Record<string, unknown> = {}): Room => makeRoom(ROOM, 1, over) as unknown as Room;

async function put(table: string, ...rows: Row[]): Promise<void> {
  await store.write([table], async (tx) => {
    for (const row of rows) await tx.put(table, row);
  });
}

const apply = (event: Row, server: Room = room()): Promise<Applied> => store.write(TABLES, (tx) => applyEvent(tx, event as unknown as RoomEvent, server));

async function rows(): Promise<MessageRow[]> {
  return (await store.read(["messages"], (tx) => tx.getAll("messages", null))) as unknown as MessageRow[];
}

async function row(sequence: number): Promise<MessageRow | undefined> {
  return (await rows()).find((r) => r.sequence === sequence);
}

describe("message.created", () => {
  it("inserts a row with empty reactions and receipts, without the fields a message does not have", async () => {
    const result = await apply(created(ROOM, 4, "message4"));
    expect(result.outcome).toBe("applied");
    const stored = await row(4);
    expect(stored).toMatchObject({ id: "message4", room_id: ROOM, sequence: 4, revision: 1, body: "body of message4", reactions: [], receipts: [], attachments: [] });
    expect(stored).not.toHaveProperty("redacted");
    expect(stored).not.toHaveProperty("membership_generation");
  });

  it("is idempotent: the same event, or an older revision, changes nothing", async () => {
    await apply(created(ROOM, 4, "message4", { revision: 3, body: "newer" }));
    expect((await apply(created(ROOM, 4, "message4", { revision: 3, body: "newer" }))).outcome).toBe("stale");
    expect((await apply(created(ROOM, 4, "message4", { revision: 2, body: "older" }))).outcome).toBe("stale");
    expect(await row(4)).toMatchObject({ body: "newer", revision: 3 });
    expect(await rows()).toHaveLength(1);
  });

  it("a newer revision replaces the message and keeps its reactions", async () => {
    await put("messages", storedMessage(ROOM, 4, "message4", { reactions: [{ user_id: "user2", emoji: "+" }] }));
    expect((await apply(created(ROOM, 4, "message4", { revision: 2, body: "later" }))).outcome).toBe("applied");
    expect(await row(4)).toMatchObject({ body: "later", revision: 2, reactions: [{ user_id: "user2", emoji: "+" }] });
  });

  it("a payload without usable key fields is unreadable and writes nothing", async () => {
    const bad = eventOf(ROOM, 4, "message.created", "message4", { id: "message4" });
    expect((await apply(bad)).outcome).toBe("unreadable");
    expect(await rows()).toHaveLength(0);
  });
});

describe("events that only update", () => {
  it("message.edited replaces a cached message with a newer revision and keeps its reactions", async () => {
    await put("messages", storedMessage(ROOM, 4, "message4", { reactions: [{ user_id: "user2", emoji: "+" }] }));
    expect((await apply(edited(ROOM, 9, "message4", 4, 2, "fixed"))).outcome).toBe("applied");
    expect(await row(4)).toMatchObject({ body: "fixed", revision: 2, edited_at: STAMP, reactions: [{ user_id: "user2", emoji: "+" }] });
  });

  it("an edit with an older or equal revision is ignored", async () => {
    await put("messages", storedMessage(ROOM, 4, "message4", { revision: 3, body: "current" }));
    expect((await apply(edited(ROOM, 9, "message4", 4, 3, "same"))).outcome).toBe("stale");
    expect((await apply(edited(ROOM, 10, "message4", 4, 2, "old"))).outcome).toBe("stale");
    expect(await row(4)).toMatchObject({ body: "current", revision: 3 });
  });

  it("inserts nothing for a message that is not cached", async () => {
    expect((await apply(edited(ROOM, 9, "message4", 4, 2, "fixed"))).outcome).toBe("missing");
    expect((await apply(deleted(ROOM, 10, "message4", 4, 3))).outcome).toBe("missing");
    expect((await apply(reacted(ROOM, 11, "message4", "user2", "+"))).outcome).toBe("missing");
    expect(await rows()).toHaveLength(0);
  });

  it("message.deleted redacts the message and clears its reactions and attachments", async () => {
    await put(
      "messages",
      storedMessage(ROOM, 4, "message4", {
        reactions: [{ user_id: "user2", emoji: "+" }],
        attachments: [{ id: "file1", content_type: "image/png", size_bytes: 3, filename: "a.png", metadata: {} }],
      }),
    );
    expect((await apply(deleted(ROOM, 9, "message4", 4, 2))).outcome).toBe("applied");
    expect(await row(4)).toMatchObject({ body: null, custom: {}, deleted_at: STAMP, revision: 2, reactions: [], attachments: [] });
    // Repeating it, or an older one, changes nothing.
    expect((await apply(deleted(ROOM, 9, "message4", 4, 2))).outcome).toBe("stale");
  });

  it("reactions are set operations on (user, emoji)", async () => {
    await put("messages", storedMessage(ROOM, 4, "message4"));
    expect((await apply(reacted(ROOM, 5, "message4", "user2", "+"))).outcome).toBe("applied");
    expect((await apply(reacted(ROOM, 5, "message4", "user2", "+"))).outcome).toBe("stale");
    expect((await apply(reacted(ROOM, 6, "message4", "user3", "+"))).outcome).toBe("applied");
    expect((await row(4))?.reactions).toEqual([
      { user_id: "user2", emoji: "+" },
      { user_id: "user3", emoji: "+" },
    ]);
    expect((await apply(reacted(ROOM, 7, "message4", "user2", "+", false))).outcome).toBe("applied");
    expect((await apply(reacted(ROOM, 7, "message4", "user2", "+", false))).outcome).toBe("stale");
    expect((await row(4))?.reactions).toEqual([{ user_id: "user3", emoji: "+" }]);
  });

  it("a reaction never comes back onto a message that is deleted", async () => {
    await put("messages", storedMessage(ROOM, 4, "message4", { deleted_at: STAMP, revision: 2, body: null }));
    expect((await apply(reacted(ROOM, 5, "message4", "user2", "+"))).outcome).toBe("stale");
    expect((await row(4))?.reactions).toEqual([]);
  });

  it("attachment.attached appends the new ids, and attachment.deleted removes one", async () => {
    const file = (id: string): Row => ({ id, content_type: "image/png", size_bytes: 3, filename: `${id}.png`, metadata: {} });
    await put("messages", storedMessage(ROOM, 4, "message4", { attachments: [file("file1")] }));
    // The payload names only the files this attach added; the ones the message had stay.
    const attached = eventOf(ROOM, 5, "attachment.attached", "message4", { message_id: "message4", attachment_ids: ["file3", "file2"] });
    expect((await apply(attached)).outcome).toBe("applied");
    expect((await row(4))?.attachments).toEqual([file("file1"), { id: "file3" }, { id: "file2" }]);
    expect((await apply(attached)).outcome).toBe("stale");
    const removed = eventOf(ROOM, 6, "attachment.deleted", "message4", { attachment_id: "file3", message_id: "message4" });
    expect((await apply(removed)).outcome).toBe("applied");
    expect((await apply(removed)).outcome).toBe("stale");
    expect((await row(4))?.attachments.map((a) => a.id)).toEqual(["file1", "file2"]);
  });

  it("a message of the same revision fills in the details of attachments cached by id alone", async () => {
    const file = (id: string): Row => ({ id, content_type: "image/png", size_bytes: 3, filename: `${id}.png`, metadata: {} });
    await put("messages", storedMessage(ROOM, 4, "message4"));
    await apply(eventOf(ROOM, 5, "attachment.attached", "message4", { message_id: "message4", attachment_ids: ["file9"] }));
    expect((await row(4))?.attachments).toEqual([{ id: "file9" }]);
    const page = messageOf(ROOM, 4, "message4", { attachments: [file("file9")] }) as unknown as MessageRow;
    expect(await store.write(TABLES, (tx) => storeMessage(tx, page))).toBe(true);
    expect((await row(4))?.attachments).toEqual([file("file9")]);
    // Nothing left to fill in: the same message changes nothing, and it never adds or removes entries.
    expect(await store.write(TABLES, (tx) => storeMessage(tx, page))).toBe(false);
    const fewer = messageOf(ROOM, 4, "message4", { attachments: [] }) as unknown as MessageRow;
    expect(await store.write(TABLES, (tx) => storeMessage(tx, fewer))).toBe(false);
    expect((await row(4))?.attachments).toEqual([file("file9")]);
  });
});

describe("hidden messages", () => {
  it("an event for a hidden message is skipped, whatever its type", async () => {
    await put("hidden_messages", { room_id: ROOM, message_id: "message4" });
    await put("messages", storedMessage(ROOM, 4, "message4", { body: "kept" }));
    expect((await apply(created(ROOM, 5, "message4", { sequence: 5 }))).outcome).toBe("hidden");
    expect((await apply(edited(ROOM, 6, "message4", 4, 2, "changed"))).outcome).toBe("hidden");
    expect((await apply(reacted(ROOM, 7, "message4", "user2", "+"))).outcome).toBe("hidden");
    expect(await row(4)).toMatchObject({ body: "kept", revision: 1, reactions: [] });
    expect(await row(5)).toBeUndefined();
  });

  it("a hidden message is not inserted by a created event either", async () => {
    await put("hidden_messages", { room_id: ROOM, message_id: "message4" });
    expect((await apply(created(ROOM, 4, "message4"))).outcome).toBe("hidden");
    expect(await rows()).toHaveLength(0);
  });

  it("a history page leaves a hidden message out and still counts it in its bounds", async () => {
    await put("hidden_messages", { room_id: ROOM, message_id: "message3" });
    const page = await store.write(TABLES, (tx) => storePage(tx, ROOM, [messageOf(ROOM, 3, "message3"), messageOf(ROOM, 5, "message5")]));
    expect(page).toMatchObject({ oldest: 3, newest: 5 });
    expect((await rows()).map((r) => r.sequence)).toEqual([5]);
  });
});

describe("history pages and whole messages", () => {
  it("a page inserts messages and skips entries that cannot be read", async () => {
    const page = await store.write(TABLES, (tx) =>
      storePage(tx, ROOM, [messageOf(ROOM, 7, "message7"), { id: "broken" }, messageOf("room2", 8, "message8")]),
    );
    expect(page.messages.map((m) => m.sequence)).toEqual([7]);
    expect((await rows()).map((r) => r.sequence)).toEqual([7]);
  });

  it("a stored message is replaced only by a newer revision", async () => {
    const message = (revision: number, body: string): MessageRow => messageOf(ROOM, 7, "message7", { revision, body }) as unknown as MessageRow;
    expect(await store.write(TABLES, (tx) => storeMessage(tx, message(2, "first")))).toBe(true);
    expect(await store.write(TABLES, (tx) => storeMessage(tx, message(2, "again")))).toBe(false);
    expect(await store.write(TABLES, (tx) => storeMessage(tx, message(1, "older")))).toBe(false);
    expect(await store.write(TABLES, (tx) => storeMessage(tx, message(3, "newest")))).toBe(true);
    expect(await row(7)).toMatchObject({ body: "newest", revision: 3 });
  });
});

describe("room events", () => {
  it("room.updated sets the name, policy.frozen and policy.send_until", async () => {
    const update = eventOf(ROOM, 5, "room.updated", null, { room_id: ROOM, name: "renamed", frozen: true, send_until: STAMP, changed: ["name", "frozen", "send_until"] });
    const result = await apply(update);
    expect(result.outcome).toBe("applied");
    expect(result.server).toMatchObject({ name: "renamed", policy: { frozen: true, send_until: STAMP, send_blocked: false } });
    // Applying the same event again changes nothing.
    expect((await apply(update, result.server)).outcome).toBe("stale");
  });

  const member = (user: string, generation: number, role = "member"): Record<string, unknown> => ({
    room_id: ROOM,
    user_id: user,
    subject: `subject-${user}`,
    role,
    display_name: null,
    avatar_url: null,
    generation,
    joined_sequence: 1,
    left_sequence: null,
    history_start_sequence: 1,
  });

  it("membership events add, change and remove members of the stored room", async () => {
    let server = room();
    let result = await apply(eventOf(ROOM, 5, "membership.joined", null, member("user2", 1)), server);
    server = result.server;
    result = await apply(eventOf(ROOM, 6, "membership.updated", null, { ...member("user2", 1, "admin"), changed: ["role"] }), server);
    server = result.server;
    expect(server.members.map((m) => [m.user_id, m.role])).toEqual([["user2", "admin"]]);
    result = await apply(eventOf(ROOM, 7, "membership.profile_updated", null, { ...member("user2", 1, "admin"), display_name: "Two" }), server);
    server = result.server;
    expect(server.members[0]?.display_name).toBe("Two");
    expect(server.members[0]).not.toHaveProperty("room_id");
    result = await apply(eventOf(ROOM, 8, "membership.left", null, { ...member("user2", 1), cause: "left", reason: null }), server);
    expect(result.server.members).toEqual([]);
  });

  it("a membership event of an older generation is ignored", async () => {
    const server = (await apply(eventOf(ROOM, 5, "membership.joined", null, member("user2", 2)))).server;
    const stale = await apply(eventOf(ROOM, 6, "membership.joined", null, member("user2", 1, "admin")), server);
    expect(stale.outcome).toBe("stale");
    expect(stale.server.members[0]).toMatchObject({ generation: 2, role: "member" });
  });

  it("an event of an unknown type is not an error and changes nothing", async () => {
    const server = room();
    const result = await apply(eventOf(ROOM, 5, "poll.opened", "message4", { question: "?" }), server);
    expect(result).toEqual({ outcome: "unknown", server });
    expect(await rows()).toHaveLength(0);
  });
});
