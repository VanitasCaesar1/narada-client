// The Channels service (see the design, "Connection" → Channels): the inbox and presence channels
// are always joined; a room channel is joined while a view of the room is mounted, and left 10 s
// after the last one unmounts. The set is capped at `socket_max_channels - 2`; a view beyond the cap
// waits in a list, most recently mounted first, and takes the next slot a left channel frees.
//
// phoenix.js channels belong to one Socket. They rejoin by themselves when the socket opens again
// after a close (the Connection reconnects it), so this service only creates and leaves them. When
// the Connection builds a new Socket (the server moved) or the ticket names another user (the
// server's database was reset) every channel is created again on the new one.

import type { Channel, Socket } from "phoenix";
import { errorFromReply, networkError, sdkError } from "./errors";
import type { NaradaError } from "./errors";
import type { Connection } from "./connection";
import type { ClientContext, Service } from "./client";
import type { Logger } from "./log";

/** How long a room channel stays joined after its last view unmounts. */
export const LINGER_MS = 10_000;
/** Waits before a room channel that the server closed is joined again. */
const REJOIN_AFTER_CLOSE_MS = 1000;
/** The inbox and the presence channel take two of `socket_max_channels`. */
const RESERVED_CHANNELS = 2;
/** Stand-ins for the join ref and the ref of a frame, generously long, when its size is checked. */
const REF_PLACEHOLDER = "99999999999";

/** Join errors that retrying cannot fix (see the realtime protocol, "Join errors that are final"). */
const FINAL_JOIN_CODES = new Set(["room_not_found", "forbidden", "invalid_request"]);

export type Target = { kind: "inbox" } | { kind: "presence" } | { kind: "room"; roomId: string };

export type RoomStatus =
  /** No view and no channel. */
  | "none"
  /** Views are mounted but the channel is not joined: over the cap, or no socket yet. */
  | "waiting"
  | "joining"
  | "joined"
  /** No view is mounted; the channel stays joined until the linger ends. */
  | "lingering"
  /** `room_not_found` or `forbidden`: the room is treated as removed. */
  | "gone";

export interface RoomHandlers {
  /** The channel joined (and every time it rejoins after a reconnect), with the join reply. */
  onJoined?(reply: unknown): void;
  /** The server answered the join with `room_not_found` or `forbidden`. */
  onGone?(error: NaradaError): void;
}

type Listener = { event: string; cb: (payload: unknown) => void; ref?: number };

/** A listener of one event on every room channel (`onRoomEvent`); `refs` holds its binding on each channel. */
interface RoomListener {
  event: string;
  cb: (roomId: string, payload: unknown) => void;
  refs: WeakMap<Channel, number>;
}

/** What the presence channel's join takes besides `activity`, and who hears its reply (presence.ts). */
export interface PresenceJoin {
  /** More join params (`user_ids`), read at every join and rejoin. */
  params(): object;
  onJoined(reply: unknown): void;
}

interface RoomEntry {
  roomId: string;
  views: number;
  /** Increases with every mount: the waiting list is ordered by it, newest first. */
  mountedAt: number;
  status: "waiting" | "joining" | "joined" | "gone";
  channel?: Channel;
  lingerTimer?: unknown;
  retryTimer?: unknown;
  handlers: Set<RoomHandlers>;
}

interface Fixed {
  channel: Channel;
  /** Set once the server answered the join with a final error: no further attempts on this channel. */
  failed: boolean;
}

function targetKey(target: Target): string {
  return target.kind === "room" ? `room:${target.roomId}` : target.kind;
}

/** The number of bytes of `text` in UTF-8 (TextEncoder is not in every JavaScript engine the SDK runs on). */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

export class Channels implements Service {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private socket: Socket | undefined;
  private userId = "";
  private inbox: Fixed | undefined;
  private presence: Fixed | undefined;
  private readonly rooms = new Map<string, RoomEntry>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly roomListeners = new Set<RoomListener>();
  private presenceJoin: PresenceJoin | undefined;
  private mountCounter = 0;
  private unsubscribers: (() => void)[] = [];

  private readonly connection: Connection;

  constructor(connection: Connection) {
    this.connection = connection;
  }

  // ── Service ─────────────────────────────────────────────────────────────────────────────────

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("channels");
    this.unsubscribers = [
      this.connection.onSocket((socket, userId) => {
        this.bind(socket, userId);
      }),
      ctx.adapter.appState.subscribe(() => {
        this.reportActivity();
      }),
    ];
  }

  stop(): Promise<void> {
    for (const off of this.unsubscribers.splice(0)) off();
    this.dropChannels();
    this.socket = undefined;
    this.userId = "";
    for (const entry of [...this.rooms.values()]) {
      this.clearEntryTimers(entry);
      if (entry.views === 0) this.rooms.delete(entry.roomId);
      else entry.status = "waiting"; // views stay mounted; the next run joins them again
    }
    this.ctx = undefined;
    this.log = undefined;
    return Promise.resolve();
  }

  // ── Public API ──────────────────────────────────────────────────────────────────────────────

  /**
   * A view of the room mounted. The channel is joined when a slot is free and kept while at least
   * one view is mounted, and for `LINGER_MS` after the last one is released. Returns the release
   * function (calling it twice does nothing).
   */
  acquireRoom(roomId: string, handlers?: RoomHandlers): () => void {
    let entry = this.rooms.get(roomId);
    if (entry === undefined) {
      entry = { roomId, views: 0, mountedAt: 0, status: "waiting", handlers: new Set() };
      this.rooms.set(roomId, entry);
    }
    entry.views += 1;
    entry.mountedAt = ++this.mountCounter;
    this.clearTimer(entry, "lingerTimer");
    if (handlers !== undefined) entry.handlers.add(handlers);
    if (entry.channel === undefined && entry.status !== "gone") this.fillSlots();
    // A room already gone keeps its views' `gone` until the last one is released.
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (handlers !== undefined) entry.handlers.delete(handlers);
      this.release(entry);
    };
  }

  /** What the views of a room can show of its channel. */
  roomStatus(roomId: string): RoomStatus {
    const entry = this.rooms.get(roomId);
    if (entry === undefined) return "none";
    if (entry.status === "gone") return "gone";
    if (entry.views === 0) return "lingering";
    return entry.status;
  }

  /** Room ids waiting for a slot, the most recently mounted first. */
  waitingRooms(): string[] {
    return this.waiting().map((e) => e.roomId);
  }

  /** The rooms whose channel is joined or joining (lingering ones included): what counts against the cap. */
  joinedRoomCount(): number {
    return this.usedSlots();
  }

  /**
   * Calls `cb` for every `event` the channel of `target` receives, now and after the channel is
   * created again (a reconnect with a new socket, a room's next join). Returns the unsubscribe function.
   */
  subscribe(target: Target, event: string, cb: (payload: unknown) => void): () => void {
    const key = targetKey(target);
    const listener: Listener = { event, cb };
    let set = this.listeners.get(key);
    if (set === undefined) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(listener);
    const channel = this.channelOf(target);
    if (channel !== undefined) listener.ref = channel.on(event, cb);
    return () => {
      set.delete(listener);
      if (set.size === 0 && this.listeners.get(key) === set) this.listeners.delete(key);
      if (listener.ref !== undefined) this.channelOf(target)?.off(event, listener.ref);
    };
  }

  /**
   * Sends an event on a joined channel and resolves with the reply. Rejects at once when the
   * channel is not joined (nothing is queued: a stale `typing` is worse than none), when the frame
   * is over `socket_max_frame_bytes` (`limit_exceeded`), and with the server's error for an error reply.
   */
  push(target: Target, event: string, payload: object): Promise<unknown> {
    const channel = this.channelOf(target);
    if (channel === undefined || channel.state !== "joined") {
      return Promise.reject(networkError("The channel is not joined."));
    }
    const limit = this.ctx?.server()?.limits.socket_max_frame_bytes;
    if (limit !== undefined) {
      const size = utf8Length(JSON.stringify([REF_PLACEHOLDER, REF_PLACEHOLDER, channel.topic, event, payload]));
      if (size > limit) return Promise.reject(sdkError("limit_exceeded", { limit: "socket_max_frame_bytes", value: size }));
    }
    return new Promise((resolve, reject) => {
      channel
        .push(event, payload)
        .receive("ok", (reply) => {
          resolve(reply);
        })
        .receive("error", (response) => {
          reject(replyError(response));
        })
        .receive("timeout", () => {
          reject(networkError("The server did not answer in time."));
        });
    });
  }

  /**
   * Calls `cb(roomId, payload)` for every `event` on every room channel, those joined now and
   * those joined later (typing and the live messages, for presence.ts). Returns the unsubscribe function.
   */
  onRoomEvent(event: string, cb: (roomId: string, payload: unknown) => void): () => void {
    const listener: RoomListener = { event, cb, refs: new WeakMap() };
    this.roomListeners.add(listener);
    for (const entry of this.rooms.values()) if (entry.channel !== undefined) this.attachRoomListener(listener, entry.roomId, entry.channel);
    return () => {
      this.roomListeners.delete(listener);
      for (const entry of this.rooms.values()) {
        const ref = entry.channel === undefined ? undefined : listener.refs.get(entry.channel);
        if (entry.channel !== undefined && ref !== undefined) entry.channel.off(event, ref);
      }
    };
  }

  /** Sets (or, with undefined, removes) what the presence channel's join sends and who hears its reply. */
  setPresenceJoin(join: PresenceJoin | undefined): void {
    this.presenceJoin = join;
  }

  private attachRoomListener(listener: RoomListener, roomId: string, channel: Channel): void {
    listener.refs.set(channel, channel.on(listener.event, (payload: unknown) => listener.cb(roomId, payload)));
  }

  // ── Binding to a socket ─────────────────────────────────────────────────────────────────────

  /** Called before every connect. Creates the channels the first time, and again for a new socket or user. */
  private bind(socket: Socket, userId: string): void {
    if (this.socket === socket && this.userId === userId) return;
    this.dropChannels();
    this.socket = socket;
    this.userId = userId;
    this.inbox = this.joinFixed(socket, "inbox", `inbox:${userId}`, {});
    this.presence = this.joinFixed(socket, "presence", `presence:${userId}`, () => ({ ...this.presenceJoin?.params(), activity: this.activity() }));
    for (const entry of this.rooms.values()) {
      this.clearEntryTimers(entry);
      if (entry.views === 0) this.rooms.delete(entry.roomId);
      else if (entry.status !== "gone") entry.status = "waiting";
    }
    this.fillSlots();
  }

  /** Leaves and forgets every channel; the entries of the rooms stay. */
  private dropChannels(): void {
    const channels: (Channel | undefined)[] = [this.inbox?.channel, this.presence?.channel];
    for (const entry of this.rooms.values()) {
      channels.push(entry.channel);
      delete entry.channel;
    }
    this.inbox = undefined;
    this.presence = undefined;
    if (this.ctx !== undefined) this.connection.reportInbox(false);
    for (const channel of channels) {
      if (channel === undefined) continue;
      try {
        channel.leave();
      } catch (err) {
        this.log?.debug("a channel could not be left", { error: err });
      }
    }
  }

  private joinFixed(socket: Socket, kind: "inbox" | "presence", topic: string, params: object): Fixed {
    const channel = socket.channel(topic, params);
    const fixed: Fixed = { channel, failed: false };
    this.attachListeners({ kind }, channel);
    // A transport error is the socket closing: the Connection already knows. Anything else (the
    // server crashed or closed the channel) means the inbox is not joined until it rejoins.
    channel.onError((reason) => {
      if (kind === "inbox" && (reason as { source?: unknown } | undefined)?.source !== "transport") this.connection.reportInbox(false);
    });
    channel.onClose(() => {
      if (kind === "inbox") this.connection.reportInbox(false);
    });
    channel
      .join()
      .receive("ok", (reply) => {
        if (kind === "inbox") this.connection.reportInbox(true);
        else this.callSafely(() => this.presenceJoin?.onJoined(reply));
      })
      .receive("error", (response) => {
        const error = replyError(response);
        this.log?.error("a join was refused", { topic: kind, code: error.code });
        if (kind === "inbox") this.connection.reportInbox(false);
        if (FINAL_JOIN_CODES.has(error.code)) {
          fixed.failed = true;
          channel.leave();
        }
      });
    return fixed;
  }

  private activity(): "active" | "idle" {
    return this.ctx?.adapter.appState.get() === "background" ? "idle" : "active";
  }

  /** In the background the client sends `activity:set idle`; in the foreground, `active` (the join params carry it for a rejoin). */
  private reportActivity(): void {
    const presence = this.presence;
    if (presence === undefined || presence.failed || presence.channel.state !== "joined") return;
    this.push({ kind: "presence" }, "activity:set", { activity: this.activity() }).catch((err: unknown) => {
      this.log?.debug("the activity could not be sent", { error: err });
    });
  }

  private channelOf(target: Target): Channel | undefined {
    if (target.kind === "inbox") return this.inbox?.channel;
    if (target.kind === "presence") return this.presence?.channel;
    return this.rooms.get(target.roomId)?.channel;
  }

  private attachListeners(target: Target, channel: Channel): void {
    for (const listener of this.listeners.get(targetKey(target)) ?? []) {
      listener.ref = channel.on(listener.event, listener.cb);
    }
  }

  // ── Room channels ───────────────────────────────────────────────────────────────────────────

  private cap(): number {
    const max = this.ctx?.server()?.limits.socket_max_channels;
    return max === undefined ? Number.POSITIVE_INFINITY : Math.max(0, max - RESERVED_CHANNELS);
  }

  private usedSlots(): number {
    let used = 0;
    for (const entry of this.rooms.values()) if (entry.channel !== undefined) used += 1;
    return used;
  }

  private waiting(): RoomEntry[] {
    return [...this.rooms.values()]
      .filter((e) => e.views > 0 && e.status === "waiting" && e.channel === undefined && e.retryTimer === undefined)
      .sort((a, b) => b.mountedAt - a.mountedAt);
  }

  /** Joins waiting rooms, the most recently mounted first, while a slot is free. */
  private fillSlots(): void {
    if (this.socket === undefined) return;
    const cap = this.cap();
    for (const entry of this.waiting()) {
      if (this.usedSlots() >= cap) return;
      this.joinRoom(entry);
    }
  }

  private joinRoom(entry: RoomEntry): void {
    const socket = this.socket;
    if (socket === undefined) return;
    const channel = socket.channel(`room:${entry.roomId}`, {});
    entry.channel = channel;
    entry.status = "joining";
    this.attachListeners({ kind: "room", roomId: entry.roomId }, channel);
    for (const listener of this.roomListeners) this.attachRoomListener(listener, entry.roomId, channel);
    channel.onError(() => {
      if (entry.channel === channel && entry.status === "joined") entry.status = "joining"; // phoenix.js rejoins when the socket opens
    });
    channel.onClose(() => {
      this.onRoomChannelClosed(entry, channel);
    });
    channel
      .join()
      .receive("ok", (reply) => {
        if (entry.channel !== channel) return;
        entry.status = "joined";
        for (const handlers of [...entry.handlers]) this.callSafely(() => handlers.onJoined?.(reply));
      })
      .receive("error", (response) => {
        if (entry.channel !== channel) return;
        const error = replyError(response);
        if (error.code === "room_not_found" || error.code === "forbidden") {
          this.roomGone(entry, error);
        } else {
          // phoenix.js tries the join again by itself (rejoin after 1 s, 2 s, 5 s, 10 s).
          this.log?.warn("a room join was refused", { code: error.code });
        }
      });
  }

  /** `room_not_found` or `forbidden`: leave the channel (phoenix.js would retry forever) and tell the views. */
  private roomGone(entry: RoomEntry, error: NaradaError): void {
    const channel = entry.channel;
    delete entry.channel;
    entry.status = "gone";
    channel?.leave();
    this.log?.info("a room is gone for this user", { code: error.code });
    for (const handlers of [...entry.handlers]) this.callSafely(() => handlers.onGone?.(error));
    if (entry.views === 0) this.rooms.delete(entry.roomId);
    this.fillSlots();
  }

  /** The channel closed, by our leave (the entry is already done with it) or by the server (the member left, or a drain). */
  private onRoomChannelClosed(entry: RoomEntry, channel: Channel): void {
    if (entry.channel !== channel) return; // we left it
    delete entry.channel;
    if (entry.views === 0) {
      this.clearEntryTimers(entry);
      this.rooms.delete(entry.roomId);
      this.fillSlots();
      return;
    }
    // Join it again after a pause: a room the member left answers `room_not_found`, which ends it.
    entry.status = "waiting";
    const ctx = this.ctx;
    if (ctx === undefined) return;
    entry.retryTimer = ctx.timers.setTimeout(() => {
      delete entry.retryTimer;
      this.fillSlots();
    }, REJOIN_AFTER_CLOSE_MS);
    this.fillSlots();
  }

  private release(entry: RoomEntry): void {
    entry.views = Math.max(0, entry.views - 1);
    if (entry.views > 0) return;
    if (entry.channel === undefined) {
      // waiting, gone or not started: nothing to keep
      this.clearEntryTimers(entry);
      if (this.rooms.get(entry.roomId) === entry) this.rooms.delete(entry.roomId);
      return;
    }
    const ctx = this.ctx;
    if (ctx === undefined) {
      this.leaveRoom(entry);
      return;
    }
    this.clearTimer(entry, "lingerTimer");
    entry.lingerTimer = ctx.timers.setTimeout(() => {
      delete entry.lingerTimer;
      if (entry.views === 0) this.leaveRoom(entry);
    }, LINGER_MS);
  }

  private leaveRoom(entry: RoomEntry): void {
    const channel = entry.channel;
    delete entry.channel;
    this.clearEntryTimers(entry);
    if (this.rooms.get(entry.roomId) === entry) this.rooms.delete(entry.roomId);
    channel?.leave();
    this.fillSlots(); // the freed slot goes to the most recently mounted waiting view
  }

  private clearTimer(entry: RoomEntry, name: "lingerTimer" | "retryTimer"): void {
    const handle = entry[name];
    if (handle !== undefined) this.ctx?.timers.clearTimeout(handle);
    delete entry[name];
  }

  private clearEntryTimers(entry: RoomEntry): void {
    this.clearTimer(entry, "lingerTimer");
    this.clearTimer(entry, "retryTimer");
  }

  private callSafely(fn: () => void): void {
    try {
      fn();
    } catch (err) {
      this.log?.error("a room handler threw", { error: err });
    }
  }
}

/** A channel reply or join error is the error object without its `error` wrapper (docs/protocol/errors.md). */
function replyError(response: unknown): NaradaError {
  const status = typeof (response as { status?: unknown } | null)?.status === "number" ? (response as { status: number }).status : 400;
  return errorFromReply({ status, body: { error: response } });
}
