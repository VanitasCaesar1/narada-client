import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Channels } from "../src/channels";
import type { ClientContext, Service } from "../src/client";
import { Connection } from "../src/connection";
import { Coordinator } from "../src/coordinator";
import type { Outbox } from "../src/outbox/scheduler";
import { IDS_BEAT_MS, IDS_TTL_MS, PRESENCE_DEBOUNCE_MS, PresenceLeader, PresenceState, TYPING_EXPIRY_MS, TYPING_THROTTLE_MS } from "../src/presence";
import type { Timelines } from "../src/timeline/timeline";
import { USER_ID, ok, serverInfo, settle, setup, uniqueUser } from "./helpers";
import type { Setup } from "./helpers";
import { flush, useFakeClock } from "./connection-setup";
import { FakeRealtime, makeAppState } from "./socket-helpers";
import { TabHub } from "./tabs";
import type { FakeTabs } from "./tabs";
import { created } from "./timeline/rig";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

const PRESENCE = `presence:${USER_ID}`;
const ROOM = "room1";

interface Tab extends Setup {
  state: PresenceState;
  channels: Channels;
  rt: FakeRealtime;
  ctx: () => ClientContext;
}

/** The leader half of presence over a fake realtime server, and the state of the tab (every tab has one). */
function tab(opts: { user?: string; tabs?: FakeTabs; maxIds?: number } = {}): Tab {
  const rt = new FakeRealtime();
  const connection = new Connection();
  const channels = new Channels(connection);
  const outbox = { kick: () => undefined, cancel: () => undefined, collect: () => undefined } as unknown as Outbox;
  const timelines = { mount: () => () => undefined, stop: () => Promise.resolve(), start: () => undefined } as unknown as Timelines;
  const leaderServices: Service[] = [connection, channels];
  const coordinator = new Coordinator(leaderServices, outbox, timelines);
  const state = new PresenceState(coordinator);
  leaderServices.push(new PresenceLeader(channels, coordinator, state));
  let captured: ClientContext | undefined;
  const attach: Service = {
    start: (ctx) => {
      captured = ctx;
      state.attach(ctx);
    },
    stop: () => {
      state.detach();
      return Promise.resolve();
    },
  };
  const s = setup({
    ...(opts.user === undefined ? {} : { user: opts.user }),
    services: [attach, coordinator],
    adapter: { WebSocket: rt.WebSocket, appState: makeAppState(), tabs: opts.tabs as FakeTabs },
  });
  if (opts.maxIds !== undefined) {
    const info = serverInfo();
    s.server.on("GET /server", () => ok({ ...info, limits: { ...(info["limits"] as object), presence_query_max_user_ids: opts.maxIds } }));
  }
  return { ...s, state, channels, rt, ctx: () => captured as ClientContext };
}

async function online(t: Tab): Promise<void> {
  await t.client.start();
  await flush();
}

const joinParams = (t: Tab): unknown => t.rt.sent("phx_join").find((f) => f[2] === PRESENCE)?.[4];
const queries = (t: Tab): unknown[] => t.rt.sent("query").map((f) => (f[4] as { user_ids: string[] }).user_ids);
const status = (value: string, version = 1): Record<string, unknown> => ({ status: value, intent: "online", version });

describe("presence ids", () => {
  it("joins with the union of the ids every mounted hook watches", async () => {
    const t = tab();
    t.state.watch(["user2"]);
    t.state.watch(["user2", "user3"]);
    await online(t);
    expect(joinParams(t)).toEqual({ activity: "active", user_ids: ["user2", "user3"] });
  });

  it("joins with no user_ids when no hook watches anyone", async () => {
    const t = tab();
    await online(t);
    expect(joinParams(t)).toEqual({ activity: "active" });
  });

  it("queries a new id 500 ms after the union changed, once for several changes", async () => {
    const t = tab();
    t.rt.eventReply = (_topic, event) => (event === "query" ? { status: "ok", response: { users: { user4: status("online"), user5: status("idle") } } } : undefined);
    await online(t);
    t.state.watch(["user4"]);
    await flush();
    t.state.watch(["user5"]);
    await flush();
    expect(queries(t)).toEqual([]);
    expect(t.timers.delays).toContain(PRESENCE_DEBOUNCE_MS);
    t.timers.fire(PRESENCE_DEBOUNCE_MS);
    await flush();
    expect(queries(t)).toEqual([["user4", "user5"]]);
    expect(t.state.statusesOf(["user4", "user5"])).toEqual({ user4: "online", user5: "idle" });
  });

  it("does not query an id it already has", async () => {
    const t = tab();
    t.rt.joinReply = (topic) => ({ status: "ok", response: topic === PRESENCE ? { intent: "online", version: 1, users: { user2: status("dnd") } } : {} });
    t.state.watch(["user2"]);
    await online(t);
    expect(t.state.statusesOf(["user2"])).toEqual({ user2: "dnd" });
    t.state.watch(["user2"]);
    await flush();
    t.timers.fire(0);
    await flush();
    expect(queries(t)).toEqual([]);
  });

  it("fetches the ids over presence_query_max_user_ids with query, in batches", async () => {
    const t = tab({ maxIds: 2 });
    t.rt.eventReply = (_topic, event, payload) => {
      if (event !== "query") return undefined;
      const users = Object.fromEntries((payload as { user_ids: string[] }).user_ids.map((id) => [id, status("online")]));
      return { status: "ok", response: { users } };
    };
    t.state.watch(["user1", "user2", "user3", "user4", "user5"]);
    await online(t);
    expect(joinParams(t)).toEqual({ activity: "active", user_ids: ["user1", "user2"] });
    t.timers.fire(0);
    await flush();
    expect(queries(t)).toEqual([["user3", "user4"], ["user5"]]);
    expect(t.state.statusesOf(["user5"])).toEqual({ user5: "online" });
  });

  it("shows a user the server did not report as offline", async () => {
    const t = tab();
    t.rt.eventReply = (_topic, event) => (event === "query" ? { status: "ok", response: { users: {} } } : undefined);
    await online(t);
    t.state.watch(["user6"]);
    await flush();
    t.timers.fire(PRESENCE_DEBOUNCE_MS);
    await flush();
    expect(t.state.statusesOf(["user6"])).toEqual({ user6: "offline" });
  });

  it("applies presence.updated for watched users only", async () => {
    const t = tab();
    t.state.watch(["user2"]);
    await online(t);
    t.rt.pushEvent(PRESENCE, "presence.updated", { user_id: "user2", ...status("idle", 2) });
    t.rt.pushEvent(PRESENCE, "presence.updated", { user_id: "user9", ...status("dnd", 2) });
    await flush();
    expect(t.state.statusesOf(["user2", "user9"])).toEqual({ user2: "idle", user9: "offline" });
  });

  it("asks again with the ids at every rejoin", async () => {
    const t = tab();
    t.state.watch(["user2"]);
    await online(t);
    t.rt.last.serverClose(1006);
    await flush();
    t.timers.fire(500);
    await flush();
    const joins = t.rt.sent("phx_join").filter((f) => f[2] === PRESENCE);
    expect(joins.length).toBeGreaterThanOrEqual(2);
    expect(joins.at(-1)?.[4]).toEqual({ activity: "active", user_ids: ["user2"] });
  });

  it("repeats its ids to the leader every 5 s while it watches some, and says so once when it stops", async () => {
    const t = tab();
    await online(t);
    const release = t.state.watch(["user2"]);
    await flush();
    expect(t.timers.delays).toContain(IDS_BEAT_MS);
    t.timers.fire(IDS_BEAT_MS);
    await flush();
    expect(t.timers.delays).toContain(IDS_BEAT_MS);
    release();
    await flush();
    expect(t.timers.delays).not.toContain(IDS_BEAT_MS);
  });
});

describe("typing", () => {
  async function inRoom(t: Tab): Promise<void> {
    await online(t);
    t.channels.acquireRoom(ROOM);
    await flush();
  }

  it("lists the users whose typing events came in, and an entry expires 6 s after its last typing: true", async () => {
    const t = tab();
    await inRoom(t);
    t.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender1", typing: true });
    await flush();
    expect(t.state.typingIds(ROOM)).toEqual(["sender1"]);
    t.timers.fire(TYPING_EXPIRY_MS);
    expect(t.state.typingIds(ROOM)).toEqual([]);
  });

  it("restarts the 6 s with every typing: true", async () => {
    const t = tab();
    await inRoom(t);
    const push = (): void => t.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender1", typing: true });
    push();
    await flush();
    push();
    await flush();
    expect(t.timers.delays.filter((ms) => ms === TYPING_EXPIRY_MS)).toHaveLength(1);
  });

  it("ends at once on typing: false, and on a message from that user", async () => {
    const t = tab();
    await inRoom(t);
    t.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender1", typing: true });
    t.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender2", typing: true });
    await flush();
    t.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender1", typing: false });
    await flush();
    expect(t.state.typingIds(ROOM)).toEqual(["sender2"]);
    t.rt.pushEvent(`room:${ROOM}`, "room.event", created(ROOM, 1, "message1", { sender_id: "sender2" }));
    await flush();
    expect(t.state.typingIds(ROOM)).toEqual([]);
  });

  it("a message from someone else leaves the typing user alone", async () => {
    const t = tab();
    await inRoom(t);
    t.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender2", typing: true });
    await flush();
    t.rt.pushEvent(`room:${ROOM}`, "room.event", created(ROOM, 1, "message1", { sender_id: "sender1" }));
    await flush();
    expect(t.state.typingIds(ROOM)).toEqual(["sender2"]);
  });

  it("sends typing: true at most once per 3 s, and typing: false only after a true", async () => {
    const t = tab();
    await inRoom(t);
    const sent = (): unknown[] => t.rt.sent("typing").map((f) => (f[4] as { typing: boolean }).typing);
    t.state.setTyping(ROOM, false);
    await flush();
    expect(sent()).toEqual([]);
    t.state.setTyping(ROOM, true);
    await flush();
    t.state.setTyping(ROOM, true);
    t.state.setTyping(ROOM, true);
    await flush();
    expect(sent()).toEqual([true]);
    t.adapter.clock.now += TYPING_THROTTLE_MS - 1;
    t.state.setTyping(ROOM, true);
    await flush();
    expect(sent()).toEqual([true]);
    t.adapter.clock.now += 1;
    t.state.setTyping(ROOM, true);
    await flush();
    expect(sent()).toEqual([true, true]);
    t.state.setTyping(ROOM, false);
    t.state.setTyping(ROOM, false);
    await flush();
    expect(sent()).toEqual([true, true, false]);
    // a true goes out at once after a false
    t.state.setTyping(ROOM, true);
    await flush();
    expect(sent()).toEqual([true, true, false, true]);
  });

  it("a typing frame that could not be sent does not hold back the next one", async () => {
    const t = tab();
    await online(t); // no room channel joined: the push is refused
    t.state.setTyping(ROOM, true);
    await flush();
    expect(t.rt.sent("typing")).toEqual([]);
    t.channels.acquireRoom(ROOM);
    await flush();
    t.state.setTyping(ROOM, true);
    await flush();
    expect(t.rt.sent("typing")).toHaveLength(1);
  });
});

describe("intent", () => {
  it("sends the last seen version, and takes the join reply's intent and version", async () => {
    const t = tab();
    t.rt.joinReply = (topic) => ({ status: "ok", response: topic === PRESENCE ? { intent: "idle", version: 2, users: {} } : {} });
    t.rt.eventReply = (_topic, event) => (event === "intent:set" ? { status: "ok", response: { intent: "dnd", version: 3, status: "dnd" } } : undefined);
    await online(t);
    expect(t.state.intent()).toBe("idle");
    await t.state.setIntent("dnd");
    expect(t.rt.sent("intent:set").map((f) => f[4])).toEqual([{ intent: "dnd", version: 2 }]);
    expect(t.state.intent()).toBe("dnd");
    expect(t.state.ownVersion()).toBe(3);
  });

  it("on version_conflict takes details.intent and details.intent_version and rejects", async () => {
    const t = tab();
    t.rt.eventReply = (_topic, event) =>
      event === "intent:set"
        ? { status: "error", response: { code: "version_conflict", message: "stale", status: 409, details: { intent: "dnd", intent_version: 4 } } }
        : undefined;
    await online(t);
    await expect(t.state.setIntent("online")).rejects.toMatchObject({ code: "version_conflict" });
    expect(t.state.intent()).toBe("dnd");
    expect(t.state.ownVersion()).toBe(4);
  });
});

describe("a follower tab", () => {
  async function twoTabs(): Promise<{ leader: Tab; follower: Tab }> {
    const hub = new TabHub();
    const user = uniqueUser();
    const leader = tab({ user, tabs: hub.tab() });
    const follower = tab({ user, tabs: hub.tab() });
    await online(leader);
    await online(follower);
    return { leader, follower };
  }

  it("sends typing and intent through the leader", async () => {
    const { leader, follower } = await twoTabs();
    leader.channels.acquireRoom(ROOM);
    await flush();
    leader.rt.eventReply = (_topic, event) => (event === "intent:set" ? { status: "ok", response: { intent: "dnd", version: 1, status: "dnd" } } : { status: "ok", response: {} });
    follower.state.setTyping(ROOM, true);
    await flush();
    expect(leader.rt.sent("typing")).toHaveLength(1);
    await follower.state.setIntent("dnd");
    expect(leader.rt.sent("intent:set")).toHaveLength(1);
    expect(follower.state.intent()).toBe("dnd");
    expect(follower.rt.frames).toEqual([]); // the follower has no socket
  });

  it("shows the typing users and statuses the leader relays", async () => {
    const { leader, follower } = await twoTabs();
    leader.channels.acquireRoom(ROOM);
    await flush();
    leader.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender1", typing: true });
    await flush();
    await settle(4);
    expect(follower.state.typingIds(ROOM)).toEqual(["sender1"]);
    leader.rt.pushEvent(`room:${ROOM}`, "typing", { room_id: ROOM, user_id: "sender1", typing: false });
    await flush();
    await settle(4);
    expect(follower.state.typingIds(ROOM)).toEqual([]);
  });

  it("adds its ids to the leader's union, and gets their statuses", async () => {
    const { leader, follower } = await twoTabs();
    leader.rt.eventReply = (_topic, event) => (event === "query" ? { status: "ok", response: { users: { user7: status("online") } } } : undefined);
    follower.state.watch(["user7"]);
    await flush();
    await settle(4);
    leader.timers.fire(PRESENCE_DEBOUNCE_MS);
    await flush();
    await settle(4);
    expect(queries(leader)).toEqual([["user7"]]);
    expect(follower.state.statusesOf(["user7"])).toEqual({ user7: "online" });
  });

  it("is forgotten by the leader 15 s after its last word", async () => {
    const { leader, follower } = await twoTabs();
    follower.state.watch(["user8"]);
    await flush();
    await settle(4);
    leader.timers.fire(PRESENCE_DEBOUNCE_MS);
    await flush();
    leader.adapter.clock.now += IDS_TTL_MS + 1;
    leader.state.watch(["user9"]);
    await flush();
    leader.timers.fire(PRESENCE_DEBOUNCE_MS); // the query for user9
    await flush();
    // the leader's next rejoin asks only for what is still watched
    leader.rt.last.serverClose(1006);
    await flush();
    leader.timers.fire(500);
    await flush();
    expect(leader.rt.sent("phx_join").filter((f) => f[2] === PRESENCE).at(-1)?.[4]).toEqual({ activity: "active", user_ids: ["user9"] });
  });
});
