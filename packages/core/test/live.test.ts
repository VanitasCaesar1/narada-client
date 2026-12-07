import { afterEach, describe, expect, it, vi } from "vitest";
import type { Subscribable, TabMessage } from "../src/adapter";
import { Actions } from "../src/actions";
import { Attachments } from "../src/attachments";
import type { ClientContext, Service } from "../src/client";
import type { Codec } from "../src/codec";
import type { Coordinator } from "../src/coordinator";
import { LiveBus } from "../src/live/bus";
import { Live, PROGRESS_THROTTLE_MS, share } from "../src/live/queries";
import { Uploads } from "../src/outbox/uploads";
import { PresenceState } from "../src/presence";
import type { Row } from "../src/store/types";
import type { Timelines } from "../src/timeline/timeline";
import { USER_ID, seed, settle } from "./helpers";
import type { Setup } from "./helpers";
import { setup } from "./helpers";
import type { FakeTabs } from "./tabs";
import { ROOM, OTHER, STAMP, storedMessage, storedRoom } from "./timeline/rig";

const ROOM2 = "room2";
const at = (iso: string): number => Date.parse(iso);

interface Rig extends Setup {
  live: Live;
  actions: Actions;
  uploads: Uploads;
  ctx: () => ClientContext;
  /** Resolves `timelines.loadOlder`; a call waits until then. */
  olderGate: { open(): void };
  mounted: string[];
}

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

function liveRig(opts: { codec?: Codec } = {}): Rig {
  let captured: ClientContext | undefined;
  const control = { kick: () => undefined, cancel: () => undefined, collect: () => undefined };
  const actions = new Actions(control);
  const uploads = new Uploads();
  const mounted: string[] = [];
  const coordinator = { mountRoom: (room: string) => (mounted.push(room), () => undefined), call: () => Promise.resolve({}) } as unknown as Coordinator;
  let open: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const timelines = { loadOlder: () => gate.then(() => ({ loaded: 0, hasOlder: false })) } as unknown as Timelines;
  let live!: Live;
  const grab: Service = {
    start: (ctx) => void (captured = ctx),
    stop: () => Promise.resolve(),
  };
  const s = setup({
    ...(opts.codec === undefined ? {} : { codec: opts.codec }),
    services: (bus: LiveBus) => {
      live = new Live({ bus, coordinator, timelines, actions, uploads, presence: new PresenceState(coordinator), attachments: new Attachments() });
      return [grab, live, actions];
    },
  });
  cleanup.push(() => s.client.stop());
  return { ...s, live, actions, uploads, ctx: () => captured as ClientContext, olderGate: { open }, mounted };
}

async function start(r: Rig, rooms: Row[] = [], more: Record<string, Row[]> = {}): Promise<void> {
  await seed(r, "meta", [{ name: "user_id", value: USER_ID }, { name: "sync_cursor", value: "cursor1" }]);
  if (rooms.length > 0) await seed(r, "rooms", rooms);
  for (const [table, rows] of Object.entries(more)) await seed(r, table, rows);
  await r.client.start();
  await settle(8);
}

/** Writes through the client's own store, so the change notice goes out as it does for any writer. */
async function write(r: Rig, table: string, rows: Row[]): Promise<void> {
  await r.ctx().store.write([table], async (tx) => {
    for (const row of rows) await tx.put(table, row);
  });
  await settle(6);
}

/** Subscribes, lets the first read finish, and reports how often the snapshot changed. */
async function watch<T>(sub: Subscribable<T>): Promise<{ get(): T; changes(): number; stop(): void }> {
  let changes = 0;
  const stop = sub.subscribe(() => void (changes += 1));
  cleanup.push(() => Promise.resolve(stop()));
  await settle(6);
  return { get: () => sub.get(), changes: () => changes, stop };
}

const member = (userId: string, name: string): Row => ({
  user_id: userId,
  subject: `subject-${userId}`,
  role: "member",
  display_name: name,
  avatar_url: null,
  generation: 1,
  joined_sequence: 1,
  left_sequence: null,
  history_start_sequence: 1,
});

const MEMBERS = [member(USER_ID, "Me"), member(OTHER, "Other")];
const RANGE = { cursor: 3, range_start: 1, range_end: 3, has_older: true };

describe("messages", () => {
  it("shows the cached messages up to the range end and leaves hidden ones out", async () => {
    const r = liveRig();
    await start(
      r,
      [storedRoom(ROOM, RANGE, { members: MEMBERS })],
      {
        messages: [storedMessage(ROOM, 1, "message1"), storedMessage(ROOM, 2, "message2"), storedMessage(ROOM, 3, "message3"), storedMessage(ROOM, 4, "message4")],
        hidden_messages: [{ room_id: ROOM, message_id: "message2" }],
      },
    );
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages.map((m) => m.id)).toEqual(["message1", "message3"]);
    expect(w.get()).toMatchObject({ hasOlder: true, isLoadingOlder: false, isLoading: false });
    expect(w.get().messages[0]).toMatchObject({ key: "c:client-message1", status: "sent", sender: { userId: OTHER, displayName: "Other" }, text: "body of message1" });
  });

  it("is loading until the room has its first page", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, {}, { members: MEMBERS })]);
    const w = await watch(r.live.messages(ROOM));
    expect(w.get()).toMatchObject({ messages: [], hasOlder: false, isLoading: true });
    await write(r, "rooms", [storedRoom(ROOM, { cursor: 0, range_start: 1, range_end: 0, has_older: false }, { members: MEMBERS })]);
    expect(w.get()).toMatchObject({ messages: [], isLoading: false });
  });

  it("merges pending sends in by created_at, and a failed send carries its error and works through retry() and discard()", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, { cursor: 2, range_start: 1, range_end: 2 }, { members: MEMBERS })], {
      messages: [storedMessage(ROOM, 1, "message1", { created_at: "2030-01-01T00:00:00Z" }), storedMessage(ROOM, 2, "message2", { created_at: "2030-01-01T00:00:10Z" })],
    });
    const w = await watch(r.live.messages(ROOM));
    r.adapter.clock.now = at("2030-01-01T00:00:05Z");
    await r.actions.send(ROOM, "first");
    r.adapter.clock.now = at("2030-01-01T00:00:20Z");
    await r.actions.send(ROOM, "second");
    await settle(6);
    const list = w.get().messages;
    expect(list.map((m) => m.text)).toEqual(["body of message1", "first", "body of message2", "second"]);
    expect(list[1]).toMatchObject({ id: null, status: "pending", sender: { userId: USER_ID, displayName: "Me" }, canEdit: false });
    expect(list[1]?.key).toMatch(/^c:/);

    // the first send fails
    const store = r.ctx().store;
    const opId = (list[1]?.key as string).slice(2);
    await store.write(["outbox"], async (tx) => {
      const row = (await tx.get("outbox", opId)) as Row;
      await tx.put("outbox", { ...row, status: "failed", error: { code: "forbidden", action: "give_up", details: { why: "x" } } });
    });
    await settle(6);
    const failed = w.get().messages[1];
    expect(failed).toMatchObject({ status: "failed", error: { code: "forbidden", action: "give_up" } });
    failed?.retry();
    await settle(6);
    expect(w.get().messages[1]).toMatchObject({ status: "pending" });
    await store.write(["outbox"], async (tx) => {
      const row = (await tx.get("outbox", opId)) as Row;
      await tx.put("outbox", { ...row, status: "failed", error: { code: "forbidden", action: "give_up", details: {} } });
    });
    await settle(6);
    w.get().messages[1]?.discard();
    await settle(6);
    expect(w.get().messages.map((m) => m.text)).toEqual(["body of message1", "body of message2", "second"]);
  });

  it("shows a finished send as its stored message, in one place, with the key it had", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, { cursor: 1, range_start: 1, range_end: 1 }, { members: MEMBERS })], {
      messages: [storedMessage(ROOM, 1, "message1"), storedMessage(ROOM, 2, "message2", { sender_id: USER_ID, client_message_id: "op1" })],
      outbox: [
        {
          op_id: "op1",
          room_id: ROOM,
          kind: "send",
          status: "done",
          depends_on: [],
          payload: { text: "mine", type: "text", custom: {}, reply_to_id: null, file_ids: [] },
          result: { message_id: "message2", revision: 1, sequence: 2 },
          attempts: 1,
          server_failures: 0,
          next_attempt_at: 0,
          created_at: at(STAMP),
        },
      ],
    });
    const w = await watch(r.live.messages(ROOM));
    const list = w.get().messages;
    expect(list.map((m) => m.id)).toEqual(["message1", "message2"]);
    expect(list[1]).toMatchObject({ key: "c:op1", status: "sent", id: "message2" });
  });

  it("names the key of the message a reply answers, cached or not", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], {
      messages: [
        storedMessage(ROOM, 1, "message1"),
        storedMessage(ROOM, 2, "message2", { reply_to_id: "message1" }),
        storedMessage(ROOM, 3, "message3", { reply_to_id: "message9" }),
      ],
    });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages.map((m) => m.replyToKey)).toEqual([null, "c:client-message1", "id:message9"]);
  });

  it("reduces own reactions to counts with mine", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], {
      messages: [
        storedMessage(ROOM, 1, "message1", {
          reactions: [
            { user_id: USER_ID, emoji: "👍" },
            { user_id: OTHER, emoji: "👍" },
            { user_id: OTHER, emoji: "❤️" },
          ],
        }),
      ],
    });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages[0]?.reactions).toEqual([
      { emoji: "👍", count: 2, mine: true },
      { emoji: "❤️", count: 1, mine: false },
    ]);
  });

  it("gives an attachment known only by its id no details, and a full one its details", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], {
      messages: [
        storedMessage(ROOM, 1, "message1", {
          attachments: [{ id: "attachment1" }, { id: "attachment2", content_type: "image/png", size_bytes: 12, filename: "a.png", metadata: {} }],
        }),
      ],
    });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages[0]?.attachments).toEqual([
      { id: "attachment1" },
      { id: "attachment2", contentType: "image/png", filename: "a.png", sizeBytes: 12, metadata: {} },
    ]);
  });

  it("canEdit and canDelete: own messages, and a window in seconds", async () => {
    const r = liveRig();
    r.adapter.clock.now = at("2030-01-01T00:01:00Z");
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS, policy: { permissions: { edit_own: 90, delete_own: false }, frozen: false, send_until: null, send_blocked: false } })], {
      messages: [
        storedMessage(ROOM, 1, "message1", { sender_id: USER_ID, created_at: "2030-01-01T00:00:00Z" }),
        storedMessage(ROOM, 2, "message2", { sender_id: USER_ID, created_at: "2029-12-31T23:00:00Z" }),
        storedMessage(ROOM, 3, "message3", { sender_id: OTHER, created_at: "2030-01-01T00:00:30Z" }),
      ],
    });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages.map((m) => [m.canEdit, m.canDelete])).toEqual([
      [true, false],
      [false, false],
      [false, false],
    ]);
  });

  it("a deleted message shows no text and cannot be edited", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS, policy: { permissions: { edit_own: true, delete_own: true }, frozen: false, send_until: null, send_blocked: false } })], {
      messages: [storedMessage(ROOM, 1, "message1", { sender_id: USER_ID, body: null, deleted_at: STAMP })],
    });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages[0]).toMatchObject({ deleted: true, text: null, canEdit: false, canDelete: false });
  });

  it("isLoadingOlder is true while loadOlder runs", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })]);
    const w = await watch(r.live.messages(ROOM));
    const done = r.live.loadOlder(ROOM);
    await settle(4);
    expect(w.get().isLoadingOlder).toBe(true);
    r.olderGate.open();
    await done;
    await settle(4);
    expect(w.get().isLoadingOlder).toBe(false);
  });

  it("mounts the room through the coordinator", async () => {
    const r = liveRig();
    await start(r);
    r.live.mountRoom(ROOM)();
    expect(r.mounted).toEqual([ROOM]);
  });
});

describe("decoding", () => {
  function counting(): { codec: Codec; calls: string[] } {
    const calls: string[] = [];
    return {
      calls,
      codec: {
        encode: (text) => Promise.resolve(text),
        decode: (body, ctx) => {
          calls.push(`${ctx.messageId ?? "-"}:${body}`);
          return Promise.resolve(`dec(${body})`);
        },
      },
    };
  }

  it("calls decode once per message id and revision, and again for a new revision", async () => {
    const { codec, calls } = counting();
    const r = liveRig({ codec });
    await start(r, [storedRoom(ROOM, { cursor: 2, range_start: 1, range_end: 2 }, { members: MEMBERS })], {
      messages: [storedMessage(ROOM, 1, "message1"), storedMessage(ROOM, 2, "message2")],
    });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages.map((m) => m.text)).toEqual(["dec(body of message1)", "dec(body of message2)"]);
    expect(calls).toHaveLength(2);
    // a new message: the two cached ones are not decoded again
    await write(r, "messages", [storedMessage(ROOM, 3, "message3")]);
    await write(r, "rooms", [storedRoom(ROOM, { cursor: 3, range_start: 1, range_end: 3 }, { members: MEMBERS })]);
    expect(w.get().messages).toHaveLength(3);
    expect(calls).toHaveLength(3);
    // an edit: a new revision, decoded again
    await write(r, "messages", [storedMessage(ROOM, 1, "message1", { revision: 2, body: "edited" })]);
    expect(w.get().messages[0]?.text).toBe("dec(edited)");
    expect(calls).toHaveLength(4);
  });

  it("a body the codec cannot decode shows as null", async () => {
    const codec: Codec = { encode: (t) => Promise.resolve(t), decode: () => Promise.reject(new Error("bad key")) };
    const r = liveRig({ codec });
    await start(r, [storedRoom(ROOM, { cursor: 1, range_start: 1, range_end: 1 }, { members: MEMBERS })], { messages: [storedMessage(ROOM, 1, "message1")] });
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages[0]?.text).toBeNull();
  });
});

describe("snapshots", () => {
  it("keeps the same snapshot and the same message objects until the content changes", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, { cursor: 2, range_start: 1, range_end: 2 }, { members: MEMBERS })], {
      messages: [storedMessage(ROOM, 1, "message1"), storedMessage(ROOM, 2, "message2")],
    });
    const w = await watch(r.live.messages(ROOM));
    const first = w.get();
    const changes = w.changes();
    // the same row again: a notice, a re-read, no new snapshot
    await write(r, "messages", [storedMessage(ROOM, 1, "message1")]);
    expect(w.get()).toBe(first);
    expect(w.changes()).toBe(changes);
    // a new message: a new snapshot, the old messages keep their identity
    await write(r, "messages", [storedMessage(ROOM, 3, "message3")]);
    await write(r, "rooms", [storedRoom(ROOM, { cursor: 3, range_start: 1, range_end: 3 }, { members: MEMBERS })]);
    expect(w.get()).not.toBe(first);
    expect(w.get().messages[0]).toBe(first.messages[0]);
    expect(w.get().messages[1]).toBe(first.messages[1]);
  });

  it("the same query object serves every hook that asks for it", async () => {
    const r = liveRig();
    await start(r);
    expect(r.live.messages(ROOM)).toBe(r.live.messages(ROOM));
    expect(r.live.messages(ROOM)).not.toBe(r.live.messages(ROOM2));
    expect(r.live.inbox()).not.toBe(r.live.inbox({ archived: true }));
  });

  it("share keeps equal parts and ignores closures", () => {
    const retry = (): void => undefined;
    const a = { key: "k", list: [{ id: "x", n: 1 }], retry };
    const b = { key: "k", list: [{ id: "x", n: 1 }], retry: () => undefined };
    expect(share(a, b)).toBe(a);
    const c = { key: "k", list: [{ id: "x", n: 2 }], retry };
    const merged = share(a, c);
    expect(merged).not.toBe(a);
    expect(share([{ id: "x", n: 1 }, { id: "y", n: 1 }], [{ id: "y", n: 1 }, { id: "x", n: 1 }])).toHaveLength(2);
  });

  it("re-reads only for a notice that names its table and room", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS }), storedRoom(ROOM2, RANGE, { members: MEMBERS })]);
    await watch(r.live.messages(ROOM));
    const read = vi.spyOn(r.ctx().store, "read");
    await write(r, "messages", [storedMessage(ROOM2, 1, "message1")]);
    expect(read).not.toHaveBeenCalled();
    await write(r, "messages", [storedMessage(ROOM, 1, "message1")]);
    expect(read).toHaveBeenCalledTimes(1);
    // a table it does not read
    read.mockClear();
    await write(r, "tombstones", [{ room_id: "room9", version: 1 }]);
    expect(read).not.toHaveBeenCalled();
  });

  it("coalesces notices that arrive while a read runs", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })]);
    await watch(r.live.messages(ROOM));
    const read = vi.spyOn(r.ctx().store, "read");
    r.bus.emit({ tables: ["messages"], roomIds: [ROOM] });
    r.bus.emit({ tables: ["messages"], roomIds: [ROOM] });
    r.bus.emit({ tables: ["messages"], roomIds: [ROOM] });
    await settle(8);
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("exposes no sequence number, cursor or revision in any snapshot", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, { ...RANGE, activity_key: STAMP }, { members: MEMBERS, last_message_at: STAMP, last_message_preview: "hi" })], {
      messages: [storedMessage(ROOM, 1, "message1")],
    });
    const snaps = [(await watch(r.live.inbox())).get(), (await watch(r.live.room(ROOM))).get(), (await watch(r.live.messages(ROOM))).get(), (await watch(r.live.message(ROOM, "c:client-message1"))).get()];
    const keys = new Set<string>();
    const walk = (v: unknown): void => {
      if (typeof v !== "object" || v === null) return;
      for (const [k, child] of Object.entries(v)) {
        keys.add(k);
        walk(child);
      }
    };
    walk(snaps);
    expect(snaps[3]).toBeDefined();
    for (const forbidden of ["sequence", "revision", "cursor", "range_end", "rangeEnd", "highWater", "version", "last_event_sequence"]) expect(keys.has(forbidden)).toBe(false);
  });
});

describe("a single message", () => {
  it("is found by its c: key or its id: key, pending or stored", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], {
      messages: [storedMessage(ROOM, 1, "message1", { client_message_id: null })],
    });
    expect((await watch(r.live.message(ROOM, "id:message1"))).get()).toMatchObject({ id: "message1", key: "id:message1" });
    await r.actions.send(ROOM, "pending text");
    await settle(4);
    const pendingKey = (await watch(r.live.messages(ROOM))).get().messages.find((m) => m.status === "pending")?.key as string;
    expect((await watch(r.live.message(ROOM, pendingKey))).get()).toMatchObject({ status: "pending", text: "pending text" });
    expect((await watch(r.live.message(ROOM, "id:missing"))).get()).toBeUndefined();
  });

  it("does not change when another message in the room changes", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], { messages: [storedMessage(ROOM, 1, "message1"), storedMessage(ROOM, 2, "message2")] });
    const w = await watch(r.live.message(ROOM, "c:client-message1"));
    const changes = w.changes();
    await write(r, "messages", [storedMessage(ROOM, 2, "message2", { revision: 2, body: "other text" })]);
    expect(w.changes()).toBe(changes);
    await write(r, "messages", [storedMessage(ROOM, 1, "message1", { revision: 2, body: "new text" })]);
    expect(w.get()?.text).toBe("new text");
  });

  it("leaves a hidden message out", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], {
      messages: [storedMessage(ROOM, 1, "message1")],
      hidden_messages: [{ room_id: ROOM, message_id: "message1" }],
    });
    expect((await watch(r.live.message(ROOM, "id:message1"))).get()).toBeUndefined();
  });
});

describe("the room", () => {
  const policy = (permissions: Record<string, boolean | number>, send_until: string | null = null): Row => ({ permissions, frozen: false, send_until, send_blocked: false });

  it("is loading until sync stores the room", async () => {
    const r = liveRig();
    await start(r);
    const w = await watch(r.live.room(ROOM));
    expect(w.get()).toEqual({ room: undefined, isLoading: true });
    await write(r, "rooms", [storedRoom(ROOM, {}, { members: MEMBERS })]);
    expect(w.get().isLoading).toBe(false);
  });

  it("maps the permissions, finds the user's own membership and lists only active members", async () => {
    const r = liveRig();
    await start(r, [
      storedRoom(ROOM, {}, {
        name: "Team",
        members: [...MEMBERS, { ...member("user3", "Gone"), left_sequence: 5 }],
        policy: policy({ send: true, react: true, hide_message: true, hide_room: false, mute: true, archive: true, leave: true, remove_member: false }),
      }),
    ]);
    const { room } = (await watch(r.live.room(ROOM))).get();
    expect(room).toMatchObject({
      id: ROOM,
      name: "Team",
      permissions: { send: true, react: true, hideMessage: true, hideRoom: false, mute: true, archive: true, leave: true, removeMember: false },
      canUpload: true,
      me: { userId: USER_ID, displayName: "Me", role: "member" },
    });
    expect(room?.members.map((m) => m.userId)).toEqual([USER_ID, OTHER]);
  });

  it("canUpload needs the attachments feature as well as send", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, {}, { members: MEMBERS, policy: policy({ send: false }) })]);
    expect((await watch(r.live.room(ROOM))).get().room).toMatchObject({ permissions: { send: false }, canUpload: false });
  });

  it("send and react turn false when send_until passes", async () => {
    const r = liveRig();
    r.adapter.clock.now = at("2030-01-01T00:00:00Z");
    await start(r, [storedRoom(ROOM, {}, { members: MEMBERS, policy: policy({ send: true, react: true }, "2030-01-01T00:00:10Z") })]);
    const w = await watch(r.live.room(ROOM));
    expect(w.get().room).toMatchObject({ permissions: { send: true, react: true }, canUpload: true, sendUntil: at("2030-01-01T00:00:10Z") });
    r.adapter.clock.now = at("2030-01-01T00:00:11Z");
    r.timers.fire(10_000);
    await settle(6);
    expect(w.get().room).toMatchObject({ permissions: { send: false, react: false }, canUpload: false });
  });

  it("shows the user's own queued mute, archive and read at once", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, {}, { members: MEMBERS, unread_count: 4, last_message_sequence: 9, policy: policy({ mute: true, archive: true }) })]);
    const w = await watch(r.live.room(ROOM));
    expect(w.get().room).toMatchObject({ muted: false, archived: false, unreadCount: 4 });
    await r.actions.setMuted(ROOM, true);
    await r.actions.setArchived(ROOM, true);
    await r.actions.markRead(ROOM);
    await settle(6);
    expect(w.get().room).toMatchObject({ muted: true, archived: true, unreadCount: 4 });
    await write(r, "outbox", [
      {
        op_id: "read1",
        room_id: ROOM,
        kind: "read",
        status: "queued",
        depends_on: [],
        payload: { message_id: "message9", sequence: 9 },
        attempts: 0,
        server_failures: 0,
        next_attempt_at: 0,
        created_at: 5,
      },
    ]);
    expect(w.get().room?.unreadCount).toBe(0);
  });
});

describe("a pending read and the user's own messages", () => {
  const pendingRead = (sequence: number): Row => ({
    op_id: "read1",
    room_id: ROOM,
    kind: "read",
    status: "queued",
    depends_on: [],
    payload: { message_id: `message${sequence}`, sequence },
    attempts: 0,
    server_failures: 0,
    next_attempt_at: 0,
    created_at: 5,
  });
  const row = (over: Record<string, unknown>): Row => storedRoom(ROOM, {}, { members: MEMBERS, unread_count: 1, last_message_sequence: 3, last_message_sender_id: "user2", ...over });

  it("stays read when the user sends after marking read, in the room and in the inbox", async () => {
    const r = liveRig();
    await start(r, [row({})], { outbox: [pendingRead(3)] });
    const room = await watch(r.live.room(ROOM));
    const inbox = await watch(r.live.inbox());
    expect(room.get().room?.unreadCount).toBe(0);
    // The user's reply is message4: the room's newest message is theirs; the server's count is the old one.
    await write(r, "rooms", [row({ last_message_sequence: 4, last_message_sender_id: USER_ID })]);
    expect(room.get().room?.unreadCount).toBe(0);
    expect(inbox.get().rooms[0]?.unreadCount).toBe(0);
  });

  it("counts a message of someone else past the read position", async () => {
    const r = liveRig();
    await start(r, [row({})], { outbox: [pendingRead(3)] });
    const room = await watch(r.live.room(ROOM));
    expect(room.get().room?.unreadCount).toBe(0);
    await write(r, "rooms", [row({ last_message_sequence: 4, last_message_sender_id: "user2" })]);
    expect(room.get().room?.unreadCount).toBe(1);
  });
});

describe("the inbox", () => {
  const room = (id: string, over: Record<string, unknown> = {}, local: Record<string, unknown> = {}): Row =>
    storedRoom(id, { archived_key: over["archived"] === true ? 1 : 0, activity_key: String(over["last_message_at"] ?? ""), ...local }, { members: MEMBERS, ...over });

  it("sorts by activity, newest first, and splits archived rooms off", async () => {
    const r = liveRig();
    await start(r, [
      room("room1", { last_message_at: "2030-01-01T00:00:01Z" }),
      room("room2", { last_message_at: "2030-01-01T00:00:09Z" }),
      room("room3", { last_message_at: "2030-01-01T00:00:05Z", archived: true }),
      room("room4"),
    ]);
    expect((await watch(r.live.inbox())).get().rooms.map((x) => x.id)).toEqual(["room2", "room1", "room4"]);
    expect((await watch(r.live.inbox({ archived: true }))).get().rooms.map((x) => x.id)).toEqual(["room3"]);
  });

  it("is loading until the first sync has stored its cursor", async () => {
    const r = liveRig();
    await r.client.start();
    await settle(8);
    const w = await watch(r.live.inbox());
    expect(w.get()).toEqual({ rooms: [], isLoading: true });
    await write(r, "meta", [{ name: "sync_cursor", value: "cursor1" }]);
    expect(w.get()).toEqual({ rooms: [], isLoading: false });
  });

  describe("preview", () => {
    const decoding: Codec = { encode: (t) => Promise.resolve(t), decode: (b) => Promise.resolve(`dec(${b})`) };

    it("uses the cached newest message when it is at least as new as the room's last message", async () => {
      const r = liveRig({ codec: decoding });
      await start(r, [room("room1", { last_message_sequence: 2, last_message_preview: "server text" })], {
        messages: [storedMessage("room1", 1, "message1"), storedMessage("room1", 2, "message2")],
      });
      expect((await watch(r.live.inbox())).get().rooms[0]?.preview).toBe("dec(body of message2)");
    });

    it("uses the server preview, decoded, when the cached message is older or there is none", async () => {
      const r = liveRig({ codec: decoding });
      await start(r, [room("room1", { last_message_sequence: 5, last_message_preview: "server text" }), room("room2", { last_message_sequence: 5, last_message_preview: "other text" })], {
        messages: [storedMessage("room1", 2, "message2")],
      });
      const rooms = (await watch(r.live.inbox())).get().rooms;
      expect(rooms.find((x) => x.id === "room1")?.preview).toBe("dec(server text)");
      expect(rooms.find((x) => x.id === "room2")?.preview).toBe("dec(other text)");
    });

    it("has no preview for a room without a message", async () => {
      const r = liveRig();
      await start(r, [room("room1")]);
      expect((await watch(r.live.inbox())).get().rooms[0]?.preview).toBeNull();
    });

    it("shows the user's own pending send as the preview", async () => {
      const r = liveRig();
      await start(r, [room("room1", { last_message_sequence: 2, last_message_preview: "server text" })], { messages: [storedMessage("room1", 2, "message2")] });
      const w = await watch(r.live.inbox());
      expect(w.get().rooms[0]?.preview).toBe("body of message2");
      await r.actions.send("room1", "typed offline");
      await settle(6);
      expect(w.get().rooms[0]?.preview).toBe("typed offline");
    });
  });

  it("applies the user's own queued mute, archive and room hide at once", async () => {
    const r = liveRig();
    await start(r, [room("room1", { last_message_at: "2030-01-01T00:00:01Z" }), room("room2", { last_message_at: "2030-01-01T00:00:02Z" }), room("room3", { last_message_at: "2030-01-01T00:00:03Z" })]);
    const w = await watch(r.live.inbox());
    await r.actions.setMuted("room1", true);
    await r.actions.setArchived("room2", true);
    await r.actions.hideRoom("room3");
    await settle(8);
    expect(w.get().rooms.map((x) => [x.id, x.muted])).toEqual([["room1", true]]);
    expect((await watch(r.live.inbox({ archived: true }))).get().rooms.map((x) => x.id)).toEqual(["room2"]);
  });

  it("maps a room to the public shape", async () => {
    const r = liveRig();
    await start(r, [room("room1", { name: "Team", kind: "group", unread_count: 3, notifications_muted: true, last_message_at: STAMP, last_message_sender_id: OTHER })]);
    expect((await watch(r.live.inbox())).get().rooms[0]).toEqual({
      id: "room1",
      kind: "group",
      name: "Team",
      members: [
        { userId: USER_ID, subject: `subject-${USER_ID}`, role: "member", displayName: "Me", avatarUrl: null },
        { userId: OTHER, subject: `subject-${OTHER}`, role: "member", displayName: "Other", avatarUrl: null },
      ],
      me: { userId: USER_ID, subject: `subject-${USER_ID}`, role: "member", displayName: "Me", avatarUrl: null },
      preview: null,
      lastMessageSenderId: OTHER,
      lastMessageAt: at(STAMP),
      unreadCount: 3,
      muted: true,
      archived: false,
    });
  });
});

describe("upload progress", () => {
  it("re-reads the messages at most once per throttle window, with the last value at its end", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })], {
      outbox: [
        {
          op_id: "op1",
          room_id: ROOM,
          kind: "send",
          status: "sending",
          phase: "uploading",
          depends_on: [],
          payload: { text: null, type: "text", custom: {}, reply_to_id: null, file_ids: [] },
          attempts: 1,
          server_failures: 0,
          next_attempt_at: 0,
          created_at: at(STAMP),
        },
      ],
    });
    let sent = 1;
    vi.spyOn(r.uploads, "progress").mockImplementation(() => ({ sent, total: 10 }));
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages[0]?.uploadProgress).toBe(0.1);
    const read = vi.spyOn(r.ctx().store, "read");
    const fire = (): void => (r.uploads as unknown as { changed(): void }).changed();
    for (let i = 2; i <= 9; i++) {
      sent = i;
      fire();
    }
    await settle(6);
    // eight chunks, one read; it saw the progress of the moment it ran
    expect(read).toHaveBeenCalledTimes(1);
    expect(w.get().messages[0]?.uploadProgress).toBe(0.9);
    expect(r.timers.delays).toContain(PROGRESS_THROTTLE_MS);
    sent = 10;
    fire();
    await settle(6);
    expect(read).toHaveBeenCalledTimes(1);
    r.timers.fire(PROGRESS_THROTTLE_MS);
    await settle(6);
    expect(read).toHaveBeenCalledTimes(2);
    expect(w.get().messages[0]?.uploadProgress).toBe(1);
  });
});

describe("the change bus", () => {
  it("posts a changed message for a commit, naming its tables and rooms", async () => {
    const r = liveRig();
    await start(r);
    r.adapter.posted.length = 0;
    await write(r, "messages", [storedMessage(ROOM, 1, "message1")]);
    expect(r.adapter.posted).toMatchObject([{ type: "changed", tables: ["messages"], roomIds: [ROOM], v: 1 }]);
  });

  it("posts nothing for a write that is rolled back", async () => {
    const r = liveRig();
    await start(r);
    r.adapter.posted.length = 0;
    await expect(
      r.ctx().store.write(["messages"], async (tx) => {
        await tx.put("messages", storedMessage(ROOM, 1, "message1"));
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(r.adapter.posted).toEqual([]);
  });

  it("re-reads when another tab says it changed something, and ignores a newer bus version", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })]);
    const w = await watch(r.live.messages(ROOM));
    expect(w.get().messages).toEqual([]);
    await seed(r, "messages", [storedMessage(ROOM, 1, "message1")]); // written by another tab: no notice here
    const tabs = r.adapter.tabs as FakeTabs;
    tabs.deliver({ type: "changed", tables: ["messages"], roomIds: [ROOM], v: 2, from: "tab9" } as TabMessage);
    await settle(6);
    expect(w.get().messages).toEqual([]);
    tabs.deliver({ type: "changed", tables: ["messages"], roomIds: [ROOM], v: 1, from: "tab9" } as TabMessage);
    await settle(6);
    expect(w.get().messages.map((m) => m.id)).toEqual(["message1"]);
  });

  it("matches a notice with no room to every room", async () => {
    const r = liveRig();
    await start(r, [storedRoom(ROOM, RANGE, { members: MEMBERS })]);
    await watch(r.live.messages(ROOM));
    const read = vi.spyOn(r.ctx().store, "read");
    r.bus.emit({ tables: ["messages"], roomIds: [] });
    await settle(6);
    expect(read).toHaveBeenCalled();
  });
});
