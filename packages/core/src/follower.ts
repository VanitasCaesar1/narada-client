// What a follower tab does (see the design, "Web: leader tab"): it has no socket, so it asks the
// leader. Two things go through the bus:
//   - `room:view` for every room a view of this tab has mounted, while this tab is visible: once at
//     once, when the tab becomes visible, and every 5 s; the leader joins the room's channel for it;
//   - a `request` for a socket operation (typing, intent, a delivered receipt, presence ids), which
//     the leader answers with a `response`. No answer in 5 s rejects with `leader_unavailable`.
// A follower's other calls are plain HTTP and store writes of its own, which the Timelines and
// Actions services already do in every tab.

import type { TabMessage, TabMessageBody } from "./adapter";
import type { ClientContext } from "./client";
import { fromBusError, sdkError } from "./errors";

/** How long a follower waits for the leader's `response`. */
export const REQUEST_TIMEOUT_MS = 5000;
/** How often a follower repeats `room:view` for the rooms it has mounted. */
export const VIEW_INTERVAL_MS = 5000;

interface Pending {
  resolve(result: unknown): void;
  reject(error: unknown): void;
  timer: unknown;
}

export class Follower {
  private readonly pending = new Map<string, Pending>();
  private readonly views = new Map<string, number>();
  private timer: unknown;
  private unsubscribe: (() => void) | undefined;

  private readonly ctx: ClientContext;
  private readonly post: (msg: TabMessageBody) => void;
  /** False while this tab is the leader: it joins its own rooms. */
  private readonly following: () => boolean;

  constructor(ctx: ClientContext, post: (msg: TabMessageBody) => void, following: () => boolean) {
    this.ctx = ctx;
    this.post = post;
    this.following = following;
  }

  start(): void {
    // A tab that becomes visible says so at once, without waiting for the next beat.
    this.unsubscribe = this.ctx.adapter.appState.subscribe(() => {
      this.announce();
    });
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.ctx.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.views.clear();
    for (const [id, p] of [...this.pending]) this.settle(id, p, () => p.reject(sdkError("leader_unavailable")));
  }

  // ── Views ───────────────────────────────────────────────────────────────────────────────────

  /** A view of `roomId` is mounted on this tab. Returns the function that unmounts it (calling it twice does nothing). */
  view(roomId: string): () => void {
    this.views.set(roomId, (this.views.get(roomId) ?? 0) + 1);
    this.announce();
    this.beat();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.views.get(roomId) ?? 1) - 1;
      if (left > 0) this.views.set(roomId, left);
      else this.views.delete(roomId);
    };
  }

  /** Posts `room:view` for every mounted room, when this tab follows and is visible. */
  announce(): void {
    if (!this.following() || this.ctx.adapter.appState.get() !== "active") return;
    for (const roomId of this.views.keys()) this.post({ type: "room:view", roomId });
  }

  private beat(): void {
    if (this.timer !== undefined || this.views.size === 0) return;
    this.timer = this.ctx.timers.setTimeout(() => {
      this.timer = undefined;
      this.announce();
      this.beat();
    }, VIEW_INTERVAL_MS);
  }

  // ── Requests ────────────────────────────────────────────────────────────────────────────────

  /** Asks the leader to run a socket operation. Rejects with `leader_unavailable` after 5 s, and with the leader's error when it answers one. */
  request(kind: string, payload: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.ctx.adapter.randomUUID();
      const timer = this.ctx.timers.setTimeout(() => {
        const p = this.pending.get(id);
        if (p !== undefined) this.settle(id, p, () => p.reject(sdkError("leader_unavailable")));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this.post({ type: "request", id, kind, payload });
    });
  }

  /** The leader's answer to a request. */
  answer(msg: Extract<TabMessage, { type: "response" }>): void {
    const p = this.pending.get(msg.id);
    if (p === undefined) return; // not ours, or it timed out
    this.settle(msg.id, p, () => (msg.ok ? p.resolve(msg.result) : p.reject(fromBusError(msg.error ?? { code: "leader_unavailable" }))));
  }

  private settle(id: string, p: Pending, run: () => void): void {
    this.pending.delete(id);
    this.ctx.timers.clearTimeout(p.timer);
    run();
  }
}
