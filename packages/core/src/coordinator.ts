// The Coordinator service (see the design, "Web: leader tab"). One tab holds the leader lock and runs
// the subsystems that own the socket: the Connection, Channels, the sync engine, the uploads and the
// outbox scheduler. The other tabs (followers) read the same store, write their own outbox entries
// and ask the leader, over the bus, for what needs the socket.
//
//   - Leadership starts the leader services and the network phase (ticket, then the socket), and the
//     loss of it stops them again. Without tabs, or with `singleTab`, the tab leads from the start.
//   - The leader tells the others its connection state (and whether its tab is visible) on every
//     change and on `state?`; a follower shows that state, so every `useConnection()` agrees.
//   - `outbox:kick` runs the scheduler; `room:view` keeps a room's channel joined for 15 s;
//     `request` runs a socket operation that a service registered with `handle` and answers it.
//   - A message with a higher `v` than this SDK's ends the run with `reload`.
//
// Taking the lock from a hidden or frozen leader (`takeover?`, then a steal after 5 s) is the web
// adapter's: the core only sees `lost` abort.

import { BUS_VERSION } from "./adapter";
import type { TabMessage, TabMessageBody } from "./adapter";
import type { OutboxControl } from "./actions";
import type { ClientContext, ClientState, Service, StateReason } from "./client";
import { fromBusError, sdkError, toBusError, toNaradaError } from "./errors";
import { Follower } from "./follower";
import type { Outbox } from "./outbox/scheduler";
import type { Timelines } from "./timeline/timeline";

/** A follower's `room:view` keeps the room joined for this long; the 10 s linger of the channel follows. */
export const VIEW_TTL_MS = 15_000;

type Handler = (payload: unknown) => Promise<unknown>;
interface View {
  release(): void;
  timer: unknown;
}

export class Coordinator implements Service {
  readonly startsNetwork = true;
  private ctx: ClientContext | undefined;
  private leading = false;
  private warned = false;
  private follower: Follower | undefined;
  private stopQueue: (() => void) | undefined;
  /** The run of the current leadership; `stop` waits for it to end. */
  private run: Promise<void> = Promise.resolve();
  private live: Service[] = [];
  private unsubscribers: (() => void)[] = [];
  private readonly handlers = new Map<string, Handler>();
  private readonly views = new Map<string, View>();

  private readonly leaderServices: Service[];
  private readonly outbox: Outbox;
  private readonly timelines: Timelines;

  constructor(leaderServices: Service[], outbox: Outbox, timelines: Timelines) {
    this.leaderServices = leaderServices;
    this.outbox = outbox;
    this.timelines = timelines;
  }

  /** What Actions uses: the scheduler in the leader tab, an `outbox:kick` to the leader otherwise. */
  readonly control: OutboxControl = {
    kick: () => {
      if (this.leading) this.outbox.kick();
      else this.post({ type: "outbox:kick" });
    },
    // A follower's removal reaches the leader as that kick: the scheduler stops the calls of entries that are gone.
    cancel: (opId) => {
      if (this.leading) this.outbox.cancel(opId);
    },
    collect: () => {
      if (this.leading) this.outbox.collect();
    },
  };

  // ── Service ─────────────────────────────────────────────────────────────────────────────────

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    const tabs = ctx.adapter.tabs;
    if (tabs === undefined || tabs.singleTab) {
      if (tabs !== undefined && !this.warned) {
        this.warned = true;
        ctx.log("coordinator").warn("no Web Locks or BroadcastChannel: every tab runs its own connection");
      }
      const abort = new AbortController();
      this.stopQueue = () => abort.abort();
      void this.lead(ctx, abort.signal);
      return;
    }
    this.follower = new Follower(ctx, (msg) => tabs.post(msg), () => !this.leading);
    this.follower.start();
    this.unsubscribers = [
      tabs.subscribe((msg) => {
        this.onMessage(ctx, msg);
      }),
      ctx.connection.subscribe(() => {
        this.announce();
      }),
      ctx.adapter.appState.subscribe(() => {
        this.announce();
      }),
    ];
    this.stopQueue = tabs.runAsLeader((lost) => this.lead(ctx, lost));
    tabs.post({ type: "state?" });
  }

  async stop(): Promise<void> {
    for (const off of this.unsubscribers.splice(0)) off();
    this.stopQueue?.();
    this.stopQueue = undefined;
    await this.run;
    this.follower?.stop();
    this.follower = undefined;
    this.ctx = undefined;
  }

  async onCacheReset(phase: "before" | "after"): Promise<void> {
    for (const service of this.live) await service.onCacheReset?.(phase);
  }

  // ── Roles ───────────────────────────────────────────────────────────────────────────────────

  /** Runs for as long as this tab leads: starts the leader services and the network phase, stops them when `lost` aborts. */
  private lead(ctx: ClientContext, lost: AbortSignal): Promise<void> {
    this.run = this.leadUntil(ctx, lost);
    return this.run;
  }

  private async leadUntil(ctx: ClientContext, lost: AbortSignal): Promise<void> {
    this.leading = true;
    const log = ctx.log("coordinator");
    const started: Service[] = [];
    for (const service of this.leaderServices) {
      try {
        service.start(ctx);
        started.push(service);
      } catch (err) {
        log.error("a service failed to start", { error: err });
      }
    }
    this.live = started;
    ctx.setState("connecting"); // not "online" on the word of the leader before
    const stopNetwork = ctx.startNetwork();
    this.announce();
    if (!lost.aborted) await new Promise<void>((resolve) => lost.addEventListener("abort", () => resolve(), { once: true }));
    stopNetwork();
    this.leading = false;
    this.live = [];
    for (const roomId of [...this.views.keys()]) this.dropView(roomId);
    for (const service of started.reverse()) {
      try {
        await service.stop();
      } catch (err) {
        log.error("a service failed to stop", { error: err });
      }
    }
    // The lock went to another tab but this client goes on: Timelines start over as a follower's
    // (no running replay), and the new leader's state is asked for.
    if (ctx.isActive() && this.ctx === ctx) {
      await this.timelines.stop();
      this.timelines.start(ctx);
      this.post({ type: "state?" });
    }
  }

  // ── Socket operations ───────────────────────────────────────────────────────────────────────

  /** Registers what a socket operation `kind` does; the leader's services call it from `start` (and undo it from `stop`). */
  handle(kind: string, handler: Handler): () => void {
    this.handlers.set(kind, handler);
    return () => {
      if (this.handlers.get(kind) === handler) this.handlers.delete(kind);
    };
  }

  /** Runs a socket operation where the socket is: here in the leader, through the leader in a follower (`leader_unavailable` after 5 s). */
  call(kind: string, payload: unknown): Promise<unknown> {
    if (!this.leading && this.follower !== undefined) return this.follower.request(kind, payload);
    const handler = this.handlers.get(kind);
    return handler === undefined ? Promise.reject(sdkError("not_supported")) : handler(payload);
  }

  /**
   * A view of the room is mounted on this tab: the leader's own channel, or a `room:view` to the
   * leader while this tab is a visible follower. Returns the unmount function.
   */
  mountRoom(roomId: string): () => void {
    const releaseTimeline = this.timelines.mount(roomId);
    const releaseView = this.follower?.view(roomId);
    return () => {
      releaseTimeline();
      releaseView?.();
    };
  }

  // ── The bus ─────────────────────────────────────────────────────────────────────────────────

  private post(msg: TabMessageBody): void {
    const tabs = this.ctx?.adapter.tabs;
    if (tabs !== undefined && !tabs.singleTab) tabs.post(msg);
  }

  /** The leader's connection state, and whether its tab is visible, to every other tab. */
  private announce(): void {
    const ctx = this.ctx;
    if (ctx === undefined || !this.leading) return;
    const { state, reason, error } = ctx.connection.get();
    this.post({
      type: "state",
      connection: { state, reason, error: error && toBusError(error) },
      visible: ctx.adapter.appState.get() === "active",
    });
  }

  private onMessage(ctx: ClientContext, msg: TabMessage): void {
    if (msg.v > BUS_VERSION) {
      ctx.log("coordinator").warn("a newer SDK sent a message: reload", { v: msg.v });
      ctx.reload();
      return;
    }
    switch (msg.type) {
      case "state":
        if (!this.leading) {
          const { state, reason, error } = msg.connection;
          ctx.setState(state as ClientState, reason as StateReason | undefined, error && fromBusError(error));
        }
        break;
      case "response":
        this.follower?.answer(msg);
        break;
      case "state?":
        this.announce();
        break;
      case "outbox:kick":
        if (this.leading) {
          this.outbox.kick();
          this.outbox.collect();
        }
        break;
      case "room:view":
        if (this.leading) this.keepView(ctx, msg.roomId);
        break;
      case "request":
        if (this.leading) void this.serve(msg);
        break;
    }
  }

  /** The leader keeps a follower's room mounted, and lets go 15 s after the last `room:view`. */
  private keepView(ctx: ClientContext, roomId: string): void {
    const view = this.views.get(roomId) ?? { release: this.timelines.mount(roomId), timer: undefined };
    ctx.timers.clearTimeout(view.timer);
    view.timer = ctx.timers.setTimeout(() => {
      this.dropView(roomId);
    }, VIEW_TTL_MS);
    this.views.set(roomId, view);
  }

  private dropView(roomId: string): void {
    const view = this.views.get(roomId);
    if (view === undefined) return;
    this.ctx?.timers.clearTimeout(view.timer);
    this.views.delete(roomId);
    view.release();
  }

  private async serve(msg: Extract<TabMessage, { type: "request" }>): Promise<void> {
    try {
      const result = await this.call(msg.kind, msg.payload);
      this.post({ type: "response", id: msg.id, ok: true, result });
    } catch (err) {
      this.post({ type: "response", id: msg.id, ok: false, error: toBusError(toNaradaError(err)) });
    }
  }
}
