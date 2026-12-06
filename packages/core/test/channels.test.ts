import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINGER_MS, utf8Length } from "../src/channels";
import type { RoomHandlers } from "../src/channels";
import { NaradaError } from "../src/errors";
import { USER_ID } from "./helpers";
import { flush, setupRealtime, startOnline, useFakeClock } from "./connection-setup";
import type { RealtimeSetup } from "./connection-setup";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

const INBOX = `inbox:${USER_ID}`;
const PRESENCE = `presence:${USER_ID}`;

const notFound = { status: "error" as const, response: { code: "room_not_found", message: "Room not found.", status: 404, details: {} } };

/** The rooms (topics without the prefix) joined so far, in order. */
const joinedRooms = (s: RealtimeSetup): string[] =>
  s.rt
    .joined()
    .filter((t) => t.startsWith("room:"))
    .map((t) => t.slice(5));

const leftRooms = (s: RealtimeSetup): string[] =>
  s.rt
    .left()
    .filter((t) => t.startsWith("room:"))
    .map((t) => t.slice(5));

describe("the inbox and presence channels", () => {
  it("always joins the inbox and the presence channel (with activity), and nothing else", async () => {
    const s = setupRealtime();
    await startOnline(s);
    expect(s.rt.joined()).toEqual([INBOX, PRESENCE]);
    expect(s.rt.sent("phx_join").find((f) => f[2] === PRESENCE)?.[4]).toEqual({ activity: "active" });
    expect(s.rt.sent("phx_join").find((f) => f[2] === INBOX)?.[4]).toEqual({});
  });

  it("joins the presence channel as idle when the app starts in the background", async () => {
    const s = setupRealtime();
    s.appState.set("background");
    await startOnline(s);
    expect(s.rt.sent("phx_join").find((f) => f[2] === PRESENCE)?.[4]).toEqual({ activity: "idle" });
  });

  it("sends activity:set idle in the background and active in the foreground", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.appState.set("background");
    await flush();
    s.appState.set("active");
    await flush();
    const sets = s.rt.sent("activity:set");
    expect(sets.map((f) => [f[2], f[4]])).toEqual([
      [PRESENCE, { activity: "idle" }],
      [PRESENCE, { activity: "active" }],
    ]);
  });

  it("rejoins both after a reconnect, with the activity of that moment", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.appState.set("background");
    s.rt.last.serverClose(1006);
    await flush();
    s.timers.fire(500);
    await flush();
    const joins = s.rt.sent("phx_join").slice(2);
    expect(joins.map((f) => f[2]).sort()).toEqual([INBOX, PRESENCE]);
    expect(joins.find((f) => f[2] === PRESENCE)?.[4]).toEqual({ activity: "idle" });
    expect(s.client.connection.get().state).toBe("online");
  });

  it("does not retry a final join error, and leaves the channel", async () => {
    const s = setupRealtime();
    s.rt.joinReply = (topic) =>
      topic.startsWith("presence:") ? { status: "error", response: { code: "invalid_request", message: "bad", status: 400, details: {} } } : { status: "ok", response: {} };
    await startOnline(s);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.rt.joined().filter((t) => t === PRESENCE)).toHaveLength(1);
    expect(s.rt.left()).toContain(PRESENCE);
    expect(s.client.connection.get().state).toBe("online"); // the inbox is what makes the client online
  });

  it("creates the channels again for the new user when a later ticket names another user id", async () => {
    let id = USER_ID;
    const s = setupRealtime({ userId: () => id });
    await startOnline(s);
    id = "00000000-0000-4000-8000-000000000002";
    s.rt.last.serverClose(1006);
    await flush();
    s.timers.fire(500);
    await flush();
    expect(s.rt.joined()).toContain("inbox:00000000-0000-4000-8000-000000000002");
    expect(s.rt.joined()).toContain("presence:00000000-0000-4000-8000-000000000002");
    expect(s.client.connection.get().state).toBe("online");
  });

  it("delivers the events of a subscription, and keeps the subscription across a reconnect", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const seen: unknown[] = [];
    const off = s.channels.subscribe({ kind: "inbox" }, "inbox.updated", (p) => void seen.push(p));
    s.rt.pushEvent(INBOX, "inbox.updated", { reason: "message.created" });
    await flush();
    s.rt.last.serverClose(1006);
    await flush();
    s.timers.fire(500);
    await flush();
    s.rt.pushEvent(INBOX, "inbox.updated", { reason: "room.updated" });
    await flush();
    off();
    s.rt.pushEvent(INBOX, "inbox.updated", { reason: "ignored" });
    await flush();
    expect(seen).toEqual([{ reason: "message.created" }, { reason: "room.updated" }]);
  });
});

describe("room channels: views and linger", () => {
  it("joins a room on the first view, once for several views", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const a = s.channels.acquireRoom("room1");
    const b = s.channels.acquireRoom("room1");
    await flush();
    expect(joinedRooms(s)).toEqual(["room1"]);
    expect(s.channels.roomStatus("room1")).toBe("joined");
    a();
    b();
  });

  it("keeps the channel while any view is mounted", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const a = s.channels.acquireRoom("room1");
    const b = s.channels.acquireRoom("room1");
    await flush();
    a();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.timers.delays).not.toContain(LINGER_MS);
    expect(leftRooms(s)).toEqual([]);
    expect(s.channels.roomStatus("room1")).toBe("joined");
    b();
  });

  it("leaves 10 s after the last view unmounts, not before", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const release = s.channels.acquireRoom("room1");
    await flush();
    release();
    expect(s.channels.roomStatus("room1")).toBe("lingering");
    expect(s.timers.delays).toContain(10_000);
    await flush();
    expect(leftRooms(s)).toEqual([]);
    s.timers.fire(LINGER_MS);
    await flush();
    expect(leftRooms(s)).toEqual(["room1"]);
    expect(s.channels.roomStatus("room1")).toBe("none");
    expect(s.channels.joinedRoomCount()).toBe(0);
  });

  it("a view that mounts during the linger keeps the channel: no leave, no second join", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const first = s.channels.acquireRoom("room1");
    await flush();
    first();
    const second = s.channels.acquireRoom("room1");
    expect(s.timers.delays).not.toContain(LINGER_MS);
    await flush();
    expect(leftRooms(s)).toEqual([]);
    expect(joinedRooms(s)).toEqual(["room1"]);
    expect(s.channels.roomStatus("room1")).toBe("joined");
    second();
  });

  it("releasing twice counts once", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const a = s.channels.acquireRoom("room1");
    const b = s.channels.acquireRoom("room1");
    await flush();
    a();
    a();
    expect(s.channels.roomStatus("room1")).toBe("joined");
    b();
    expect(s.channels.roomStatus("room1")).toBe("lingering");
  });

  it("a view mounted before the client is online joins when the socket opens", async () => {
    const s = setupRealtime();
    const release = s.channels.acquireRoom("room1");
    expect(s.channels.roomStatus("room1")).toBe("waiting");
    await startOnline(s);
    expect(joinedRooms(s)).toEqual(["room1"]);
    release();
  });

  it("tells the handlers when the room joined, again after every rejoin, with the join reply", async () => {
    const s = setupRealtime();
    s.rt.joinReply = (topic) => ({ status: "ok", response: topic.startsWith("room:") ? { high_water_sequence: 7 } : {} });
    await startOnline(s);
    const joined: unknown[] = [];
    const handlers: RoomHandlers = { onJoined: (reply) => void joined.push(reply) };
    const release = s.channels.acquireRoom("room1", handlers);
    await flush();
    expect(joined).toEqual([{ high_water_sequence: 7 }]);
    s.rt.last.serverClose(1006);
    await flush();
    s.timers.fire(500);
    await flush();
    expect(joined).toHaveLength(2);
    expect(s.channels.roomStatus("room1")).toBe("joined");
    release();
  });

  it("leaves the room channels and forgets them when the client stops; the views stay for the next run", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const release = s.channels.acquireRoom("room1");
    await flush();
    await s.client.stop();
    await flush();
    expect(leftRooms(s)).toEqual(["room1"]);
    expect(s.channels.roomStatus("room1")).toBe("waiting");
    await startOnline(s);
    expect(joinedRooms(s)).toEqual(["room1", "room1"]);
    release();
  });

  it("joins a room again after the server closed its channel, with a pause", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const release = s.channels.acquireRoom("room1");
    await flush();
    s.rt.closeChannel("room:room1");
    await flush();
    expect(joinedRooms(s)).toEqual(["room1"]);
    s.timers.fire(1000);
    await flush();
    expect(joinedRooms(s)).toEqual(["room1", "room1"]);
    expect(s.channels.roomStatus("room1")).toBe("joined");
    release();
  });
});

describe("room channels: the cap and the waiting list", () => {
  // socket_max_channels 4: the inbox and the presence channel take two, so two rooms fit.
  async function capped(): Promise<RealtimeSetup> {
    const s = setupRealtime({ maxChannels: 4 });
    await startOnline(s);
    return s;
  }

  it("joins up to socket_max_channels - 2 rooms; the rest wait", async () => {
    const s = await capped();
    s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    s.channels.acquireRoom("room3");
    await flush();
    expect(joinedRooms(s)).toEqual(["room1", "room2"]);
    expect(s.channels.roomStatus("room3")).toBe("waiting");
    expect(s.channels.joinedRoomCount()).toBe(2);
  });

  it("gives a freed slot to the most recently mounted waiting view", async () => {
    const s = await capped();
    const r1 = s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    s.channels.acquireRoom("room3");
    s.channels.acquireRoom("room4");
    s.channels.acquireRoom("room5");
    await flush();
    expect(s.channels.waitingRooms()).toEqual(["room5", "room4", "room3"]);
    r1();
    s.timers.fire(LINGER_MS);
    await flush();
    expect(joinedRooms(s)).toEqual(["room1", "room2", "room5"]);
    expect(s.channels.waitingRooms()).toEqual(["room4", "room3"]);
  });

  it("a view that mounts again moves to the front of the waiting list", async () => {
    const s = await capped();
    s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    s.channels.acquireRoom("room3");
    s.channels.acquireRoom("room4");
    s.channels.acquireRoom("room3");
    expect(s.channels.waitingRooms()).toEqual(["room3", "room4"]);
  });

  it("a waiting room whose views all unmount leaves the list at once", async () => {
    const s = await capped();
    s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    const r3 = s.channels.acquireRoom("room3");
    s.channels.acquireRoom("room4");
    r3();
    expect(s.channels.waitingRooms()).toEqual(["room4"]);
    expect(s.channels.roomStatus("room3")).toBe("none");
    expect(s.timers.delays).not.toContain(LINGER_MS);
  });

  it("a lingering channel still counts against the cap until it is left", async () => {
    const s = await capped();
    const r1 = s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    await flush();
    r1();
    s.channels.acquireRoom("room3");
    await flush();
    expect(joinedRooms(s)).toEqual(["room1", "room2"]);
    s.timers.fire(LINGER_MS);
    await flush();
    expect(joinedRooms(s)).toEqual(["room1", "room2", "room3"]);
  });

  it("without a known limit there is no cap", async () => {
    const s = setupRealtime();
    await startOnline(s);
    for (let i = 1; i <= 30; i++) s.channels.acquireRoom(`room${i}`);
    await flush();
    expect(joinedRooms(s)).toHaveLength(30);
  });

  it("the waiting list survives a reconnect with a new socket address", async () => {
    const s = await capped();
    s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    s.channels.acquireRoom("room3");
    await flush();
    expect(s.channels.waitingRooms()).toEqual(["room3"]);
    // the room channels of a socket that is replaced start over: the newest mounted view first
    s.server.on("POST /socket-ticket", () =>
      new Response(
        JSON.stringify({
          data: { ticket: "t", expires_at: "2030-01-01T00:00:00Z", device_id: "00000000-0000-4000-8000-0000000000d1", socket_url: "wss://other.example.com/socket", user_id: USER_ID, subject: s.user },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    s.rt.last.serverClose(1006);
    await flush();
    s.timers.fire(500);
    await flush();
    expect(s.rt.last.url).toBe("wss://other.example.com/socket/websocket?vsn=2.0.0");
    expect(joinedRooms(s).slice(2)).toEqual(["room3", "room2"]);
    expect(s.channels.waitingRooms()).toEqual(["room1"]);
  });
});

describe("room_not_found and forbidden", () => {
  it.each(["room_not_found", "forbidden"])("%s: the room is gone, the channel is left and phoenix.js stops retrying", async (code) => {
    const s = setupRealtime();
    s.rt.joinReply = (topic) =>
      topic === "room:room1" ? { status: "error", response: { code, message: "no", status: code === "forbidden" ? 403 : 404, details: {} } } : { status: "ok", response: {} };
    await startOnline(s);
    const errors: NaradaError[] = [];
    const release = s.channels.acquireRoom("room1", { onGone: (e) => void errors.push(e) });
    await flush();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(NaradaError);
    expect(errors[0]?.code).toBe(code);
    expect(s.channels.roomStatus("room1")).toBe("gone");
    expect(leftRooms(s)).toEqual(["room1"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(joinedRooms(s)).toEqual(["room1"]);
    release();
    expect(s.channels.roomStatus("room1")).toBe("none");
  });

  it("frees the slot for a waiting view", async () => {
    const s = setupRealtime({ maxChannels: 3 }); // one room fits
    s.rt.joinReply = (topic) => (topic === "room:room1" ? notFound : { status: "ok", response: {} });
    await startOnline(s);
    s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2");
    await flush();
    expect(s.channels.roomStatus("room1")).toBe("gone");
    expect(joinedRooms(s)).toEqual(["room1", "room2"]);
    expect(s.channels.roomStatus("room2")).toBe("joined");
  });

  it("another join error is retried by phoenix.js, not treated as removal", async () => {
    const s = setupRealtime();
    let calls = 0;
    s.rt.joinReply = (topic) => {
      if (topic !== "room:room1") return { status: "ok", response: {} };
      calls += 1;
      return calls === 1 ? { status: "error", response: { code: "rate_limited", message: "slow", status: 429, details: { retry_after: 1 } } } : { status: "ok", response: {} };
    };
    await startOnline(s);
    const gone = vi.fn();
    s.channels.acquireRoom("room1", { onGone: gone });
    await flush();
    expect(s.channels.roomStatus("room1")).toBe("joining");
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(s.channels.roomStatus("room1")).toBe("joined");
    expect(gone).not.toHaveBeenCalled();
  });

  it("a gone room that is mounted again after its views left is tried again", async () => {
    const s = setupRealtime();
    let known = false;
    s.rt.joinReply = (topic) => (topic === "room:room1" && !known ? notFound : { status: "ok", response: {} });
    await startOnline(s);
    const release = s.channels.acquireRoom("room1");
    await flush();
    release();
    known = true;
    s.channels.acquireRoom("room1");
    await flush();
    expect(s.channels.roomStatus("room1")).toBe("joined");
  });
});

describe("push", () => {
  it("resolves with the reply of a joined channel", async () => {
    const s = setupRealtime();
    s.rt.eventReply = (_topic, event, payload) => ({ status: "ok", response: { event, payload } });
    await startOnline(s);
    const release = s.channels.acquireRoom("room1");
    await flush();
    const reply = s.channels.push({ kind: "room", roomId: "room1" }, "typing", { typing: true });
    await flush();
    await expect(reply).resolves.toEqual({ event: "typing", payload: { typing: true } });
    release();
  });

  it("rejects with the server's error for an error reply", async () => {
    const s = setupRealtime();
    s.rt.eventReply = () => ({ status: "error", response: { code: "rate_limited", message: "slow", status: 429, details: { retry_after: 5 } } });
    await startOnline(s);
    const reply = s.channels.push({ kind: "presence" }, "query", { user_ids: [] });
    const settled = reply.catch((e: unknown) => e);
    await flush();
    const error = await settled;
    expect(error).toBeInstanceOf(NaradaError);
    expect(error).toMatchObject({ code: "rate_limited", action: "retry_after", details: { retry_after: 5 } });
  });

  it("rejects at once, and sends nothing, when the channel is not joined", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.channels.acquireRoom("room1");
    s.channels.acquireRoom("room2"); // joins; room3 below is not mounted at all
    await flush();
    const before = s.rt.frames.length;
    await expect(s.channels.push({ kind: "room", roomId: "room3" }, "typing", { typing: true })).rejects.toMatchObject({ code: "network_error" });
    s.rt.last.serverClose(1006);
    await flush();
    await expect(s.channels.push({ kind: "room", roomId: "room1" }, "typing", { typing: true })).rejects.toMatchObject({ code: "network_error" });
    expect(s.rt.frames.length).toBe(before);
  });

  it("rejects a frame over socket_max_frame_bytes with limit_exceeded, before sending", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.channels.acquireRoom("room1");
    await flush();
    const before = s.rt.frames.length;
    const big = { typing: true, pad: "x".repeat(65_536) };
    await expect(s.channels.push({ kind: "room", roomId: "room1" }, "typing", big)).rejects.toMatchObject({
      code: "limit_exceeded",
      action: "give_up",
      details: { limit: "socket_max_frame_bytes" },
    });
    expect(s.rt.frames.length).toBe(before);
  });
});

describe("utf8Length", () => {
  it("counts UTF-8 bytes", () => {
    expect(utf8Length("abc")).toBe(3);
    expect(utf8Length("é")).toBe(2);
    expect(utf8Length("€")).toBe(3);
    expect(utf8Length("😀")).toBe(4);
    expect(utf8Length("\ud800")).toBe(3); // a lone surrogate encodes as U+FFFD
  });
});
