// The Connection service (see the design, "Connection"): one phoenix.js Socket per run, with the
// adapter's WebSocket as its transport, and the core's own reconnect.
//
// phoenix.js is told never to reconnect on its own: `reconnectAfterMs` returns the longest delay a
// timer takes, and the core calls `disconnect()` on every close it did not ask for. `disconnect()`
// clears phoenix.js's reconnect timer (`reconnectTimer.reset()`), marks the connection ended and
// bumps its connect clock, which also cancels a teardown-and-reconnect that phoenix.js had begun
// (its heartbeat timeout, its visibility handler, the `pageshow` reconnect). The core then waits
// its own backoff, fetches a fresh ticket (an error of that call decides whether to keep trying)
// and calls `connect()` again. The ticket is read by phoenix.js synchronously inside `connect()`,
// so it is fetched first and handed over through `authToken: () => currentTicket`.

import { Socket } from "phoenix";
import { retryWaitMs } from "./backoff";
import type { ClientContext, Service } from "./client";
import type { SocketTicket } from "./device";
import { networkError, toNaradaError } from "./errors";
import type { NaradaError } from "./errors";
import type { Logger } from "./log";

/** The longest delay a timer takes (a 32-bit signed millisecond count): phoenix.js never reconnects by itself. */
const NEVER_MS = 2 ** 31 - 1;
/** A connection that stays open this long counts as healthy: the backoff starts over. */
export const HEALTHY_AFTER_MS = 30_000;

type SocketState = "idle" | "connecting" | "open";

/** Called before every connect: `socket` is the one in use, `userId` the Narada user id of the ticket. */
export type SocketListener = (socket: Socket, userId: string) => void;

/** Called whenever the inbox channel is joined (true) or lost (false): a socket close, a rejected rejoin, a closed channel. */
export type InboxListener = (joined: boolean) => void;

export class Connection implements Service {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private socket: Socket | undefined;
  private socketUrl = "";
  private ticket: SocketTicket | undefined;
  /** What the core knows about the transport: idle (no socket open or opening), connecting or open. */
  private sock: SocketState = "idle";
  private running = false;
  /** Changes whenever the pending work (a backoff wait, a ticket call) is cancelled or replaced. */
  private epoch = 0;
  private attempt = 0;
  private waitTimer: unknown;
  private healthyTimer: unknown;
  private backgroundTimer: unknown;
  /** The app was in the background for `backgroundSocketCloseMs` and the socket was closed for it. */
  private backgroundClosed = false;
  private inboxJoined = false;
  /** A sync engine is registered: the client is `online` only after it has started (see `reportSyncStarted`). */
  private syncRequired = false;
  private syncStarted = false;
  private reported: "online" | "other" = "other";
  private readonly listeners = new Set<SocketListener>();
  private readonly inboxListeners = new Set<InboxListener>();
  private unsubscribers: (() => void)[] = [];

  /** The phoenix.js Socket of this run (undefined before the first ticket and after `stop()`). */
  get current(): Socket | undefined {
    return this.socket;
  }

  /**
   * Calls `cb` before every connect, with the Socket and the user id of the ticket about to be
   * used, and right away when a Socket already exists. Channels bind to it.
   */
  onSocket(cb: SocketListener): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Channels reports whether the inbox channel is joined; the client is `online` when it is, the socket is open and the sync engine has started. */
  reportInbox(joined: boolean): void {
    this.setInbox(joined);
    this.syncState();
  }

  /**
   * Calls `cb` every time the inbox channel is joined or lost, and right away when it is joined
   * now. The sync engine runs from it. Returns the unsubscribe function.
   */
  onInbox(cb: InboxListener): () => void {
    this.inboxListeners.add(cb);
    if (this.inboxJoined) cb(true);
    return () => {
      this.inboxListeners.delete(cb);
    };
  }

  /**
   * The sync engine registers itself (from its `start`): from then on the client is `online` only
   * while it has started, so that `online` means the inbox is being brought up to date.
   */
  requireSync(): void {
    this.syncRequired = true;
    this.syncState();
  }

  /** The sync engine has begun a run after the inbox join (not: finished it). Reset whenever the inbox channel is lost. */
  reportSyncStarted(): void {
    if (this.syncStarted) return;
    this.syncStarted = true;
    this.syncState();
  }

  /** Records whether the inbox is joined and tells the listeners (the sync engine) about a change. */
  private setInbox(joined: boolean): void {
    if (this.inboxJoined === joined) return;
    this.inboxJoined = joined;
    if (!joined) this.syncStarted = false;
    for (const cb of [...this.inboxListeners]) {
      try {
        cb(joined);
      } catch (err) {
        this.log?.error("an inbox listener threw", { error: err });
      }
    }
  }

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("connection");
    this.running = true;
    this.epoch += 1;
    this.attempt = 0;
    this.sock = "idle";
    this.backgroundClosed = false;
    this.inboxJoined = false;
    this.syncRequired = false;
    this.syncStarted = false;
    this.reported = "other";
    this.unsubscribers = [
      ctx.onTicket((ticket) => {
        this.connectWith(ticket);
      }),
      ctx.adapter.appState.subscribe(() => {
        this.onAppState();
      }),
    ];
  }

  stop(): Promise<void> {
    this.running = false;
    this.epoch += 1;
    for (const off of this.unsubscribers.splice(0)) off();
    this.clearTimers();
    const socket = this.socket;
    this.socket = undefined;
    this.socketUrl = "";
    this.ticket = undefined;
    this.sock = "idle";
    this.inboxJoined = false;
    this.syncRequired = false;
    this.syncStarted = false;
    this.reported = "other";
    socket?.disconnect();
    return Promise.resolve();
  }

  // ── Connecting ──────────────────────────────────────────────────────────────────────────────

  private alive(epoch: number): boolean {
    return this.running && epoch === this.epoch && this.ctx !== undefined && this.ctx.isActive();
  }

  /** Opens the socket with a ticket that was just issued. */
  private connectWith(ticket: SocketTicket): void {
    const ctx = this.ctx;
    if (!this.running || ctx === undefined) return;
    this.epoch += 1;
    this.ticket = ticket;
    this.armBackgroundTimer();
    if (this.backgroundClosed) return; // the app is away: foreground opens it
    let socket = this.socket;
    if (socket !== undefined && this.socketUrl !== ticket.socket_url) {
      // A different address (the server moved): the old socket and its channels are dropped.
      this.log?.info("the socket address changed; opening a new socket");
      socket.disconnect();
      socket = undefined;
    }
    if (socket === undefined) {
      socket = this.createSocket(ticket.socket_url);
      this.socket = socket;
      this.socketUrl = ticket.socket_url;
    }
    for (const cb of [...this.listeners]) cb(socket, ticket.user_id);
    this.sock = "connecting";
    this.clearWait();
    socket.connect();
  }

  private createSocket(url: string): Socket {
    const ctx = this.ctx;
    if (ctx === undefined) throw new Error("the connection is not started");
    const socket = new Socket(url, {
      transport: ctx.adapter.WebSocket,
      vsn: "2.0.0",
      authToken: () => this.ticket?.ticket ?? "",
      reconnectAfterMs: () => NEVER_MS,
    });
    socket.onOpen(() => {
      if (this.socket === socket) this.onOpen(socket);
    });
    socket.onClose((event) => {
      if (this.socket === socket) this.onClose(socket, event);
    });
    socket.onError((error) => {
      if (this.socket === socket) this.log?.debug("socket error", { error: describeError(error) });
    });
    return socket;
  }

  private onOpen(socket: Socket): void {
    if (this.sock === "idle") {
      // Not an attempt of the core (phoenix.js reconnected on its own, for example on `pageshow`):
      // close it; the core's own attempt follows.
      socket.disconnect();
      return;
    }
    this.sock = "open";
    this.clearWait();
    this.clearHealthy();
    const ctx = this.ctx;
    if (ctx === undefined) return;
    this.healthyTimer = ctx.timers.setTimeout(() => {
      this.healthyTimer = undefined;
      this.attempt = 0;
    }, HEALTHY_AFTER_MS);
    this.log?.debug("socket open");
    this.syncState();
  }

  private onClose(socket: Socket, event: { code?: number; reason?: string; wasClean?: boolean }): void {
    if (this.sock === "idle") return; // a close the core asked for, or one it has already handled
    const wasOpen = this.sock === "open";
    this.sock = "idle";
    this.clearHealthy();
    // Stop phoenix.js from doing anything of its own with this connection.
    socket.disconnect();
    const code = typeof event.code === "number" ? event.code : 1006;
    const fields = { code, wasOpen };
    if (code === 1009) {
      // The core checks the size of every frame before sending, so this is an SDK bug. The frame is not resent.
      this.log?.error("the server closed the socket: frame too large (1009)", fields);
    } else if (code === 1007) {
      this.log?.error("the server closed the socket: invalid frame payload (1007)", fields);
    } else {
      this.log?.info("the socket closed", fields);
    }
    this.setInbox(false);
    this.scheduleReconnect(networkError("The socket closed.", { code }));
  }

  // ── Reconnecting ────────────────────────────────────────────────────────────────────────────

  /** Sets `offline`, waits the backoff, then fetches a ticket and connects. */
  private scheduleReconnect(error: NaradaError): void {
    const ctx = this.ctx;
    if (!this.running || ctx === undefined || this.backgroundClosed) return;
    this.syncState();
    this.clearWait();
    const epoch = ++this.epoch;
    this.attempt += 1;
    const wait = retryWaitMs(this.attempt, ctx.random, error);
    this.log?.debug("reconnecting after a wait", { attempt: this.attempt, waitMs: wait, code: error.code });
    ctx.setState("offline", undefined, error);
    this.reported = "other";
    this.waitTimer = ctx.timers.setTimeout(() => {
      this.waitTimer = undefined;
      void this.reconnectNow(epoch);
    }, wait);
  }

  /** Fetches a new ticket (the call's error decides whether to keep trying) and opens the socket. */
  private async reconnectNow(epoch: number): Promise<void> {
    const ctx = this.ctx;
    if (ctx === undefined || !this.alive(epoch)) return;
    ctx.setState("connecting");
    this.reported = "other";
    let ticket: SocketTicket | undefined;
    try {
      ticket = await ctx.fetchTicket();
    } catch (err) {
      if (!this.alive(epoch)) return; // the call ended the run, or the connection was stopped
      const error = toNaradaError(err);
      this.log?.warn("the socket ticket call failed", { code: error.code, status: error.status, requestId: error.requestId });
      this.scheduleReconnect(error);
      return;
    }
    if (ticket === undefined || !this.alive(epoch)) return;
    this.connectWith(ticket);
  }

  // ── State ───────────────────────────────────────────────────────────────────────────────────

  /** `online` while the socket is open and the inbox channel is joined. */
  private syncState(): void {
    const ctx = this.ctx;
    if (ctx === undefined || !this.running) return;
    const online = this.sock === "open" && this.inboxJoined && (!this.syncRequired || this.syncStarted);
    if (online && this.reported !== "online") {
      this.reported = "online";
      ctx.setState("online");
    } else if (!online && this.reported === "online") {
      // The socket closed (the caller sets `offline` next), or the inbox channel was lost on an open socket.
      this.reported = "other";
      if (this.sock !== "idle") ctx.setState("connecting");
    }
  }

  // ── App state ───────────────────────────────────────────────────────────────────────────────

  private onAppState(): void {
    const ctx = this.ctx;
    if (ctx === undefined || !this.running) return;
    if (ctx.adapter.appState.get() === "background") {
      this.armBackgroundTimer();
      return;
    }
    this.clearBackground();
    if (!this.backgroundClosed) return;
    // Back in the foreground after the socket was closed for the background: reconnect at once.
    this.backgroundClosed = false;
    this.attempt = 0;
    const epoch = ++this.epoch;
    void this.reconnectNow(epoch);
  }

  /** Native adapters close the socket after `backgroundSocketCloseMs` in the background; the web keeps it. */
  private armBackgroundTimer(): void {
    const ctx = this.ctx;
    const ms = ctx?.adapter.backgroundSocketCloseMs;
    if (ctx === undefined || ms === undefined || this.backgroundTimer !== undefined || this.backgroundClosed) return;
    if (ctx.adapter.appState.get() !== "background") return;
    this.backgroundTimer = ctx.timers.setTimeout(() => {
      this.backgroundTimer = undefined;
      this.closeForBackground();
    }, ms);
  }

  private closeForBackground(): void {
    const ctx = this.ctx;
    if (ctx === undefined || !this.running) return;
    this.log?.info("closing the socket after a time in the background");
    this.backgroundClosed = true;
    this.epoch += 1; // a pending ticket call or backoff wait is dropped
    this.clearWait();
    this.clearHealthy();
    this.sock = "idle";
    this.socket?.disconnect();
    this.setInbox(false);
    this.reported = "other";
    ctx.setState("offline");
  }

  // ── Timers ──────────────────────────────────────────────────────────────────────────────────

  private clearWait(): void {
    if (this.waitTimer !== undefined) this.ctx?.timers.clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
  }

  private clearHealthy(): void {
    if (this.healthyTimer !== undefined) this.ctx?.timers.clearTimeout(this.healthyTimer);
    this.healthyTimer = undefined;
  }

  private clearBackground(): void {
    if (this.backgroundTimer !== undefined) this.ctx?.timers.clearTimeout(this.backgroundTimer);
    this.backgroundTimer = undefined;
  }

  private clearTimers(): void {
    this.clearWait();
    this.clearHealthy();
    this.clearBackground();
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "transport error";
}
