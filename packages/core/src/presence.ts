// Presence and typing (see the design, "Presence and typing").
//
// Two parts, because the socket belongs to the leader tab and the hooks run in every tab:
//
//   - `PresenceState` runs in every tab. It holds the typing users, the statuses and the user's own
//     intent in memory, answers the hooks, and asks the leader for every socket operation through
//     `coordinator.call` (a follower's request goes over the bus). Ephemeral state the leader
//     relays arrives through `receive`.
//   - `PresenceLeader` is a leader service. While its tab leads it registers the three operations
//     with `coordinator.handle` (undone on stop), listens to the socket's `typing`, `room.event`
//     and `presence.updated`, feeds `PresenceState` and relays what it learns.
//
// `activity:set idle` on a change of `appState` is Channels' (it already sends it).
//
// The rules: the presence join carries the union of the user ids every tab's `usePresence` has
// mounted (a follower repeats its ids every 5 s; the leader forgets a tab 15 s after its last
// word); ids over `presence_query_max_user_ids` are fetched with `query` in batches; new ids are
// queried 500 ms after the union changed. A typing entry expires 6 s after its last `typing:
// true`, or at once on `typing: false` or a message from that user; `typing: true` goes out at
// most once per 3 s.

import type { Subscribable } from "./adapter";
import type { Channels } from "./channels";
import type { ClientContext, Service } from "./client";
import type { Coordinator } from "./coordinator";
import { NaradaError } from "./errors";
import type { EphemeralKind } from "./live/bus";
import type { Logger } from "./log";
import { getMeta } from "./meta";
import { createdMessage } from "./timeline/apply";
import type { PresenceIntent, PresenceStatus } from "./types";
import type { RoomEvent } from "@narada/protocol";

export const TYPING_EXPIRY_MS = 6000;
export const TYPING_THROTTLE_MS = 3000;
export const PRESENCE_DEBOUNCE_MS = 500;
/** How often a tab tells the leader which user ids it watches. */
export const IDS_BEAT_MS = 5000;
/** The leader forgets a tab that has not said so for this long. */
export const IDS_TTL_MS = 15_000;
/** The batch size when the server does not say. */
const DEFAULT_MAX_IDS = 50;

const STATUSES: readonly string[] = ["online", "idle", "dnd", "offline"];

function asStatus(value: unknown): PresenceStatus {
  return typeof value === "string" && STATUSES.includes(value) ? (value as PresenceStatus) : "offline";
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The ephemeral payloads the leader relays (`typing` and `presence`). */
type TypingPayload = { roomId: string; userId: string; typing: boolean };
type PresencePayload = { userId: string; status: PresenceStatus } | { intent: PresenceIntent; version: number };

// ── Every tab ─────────────────────────────────────────────────────────────────────────────────

export class PresenceState {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private readonly typing = new Map<string, Map<string, unknown>>();
  private readonly statuses = new Map<string, PresenceStatus>();
  private own: { intent: PresenceIntent; version: number } | undefined;
  private readonly listeners = new Set<() => void>();
  /** The user ids this tab's hooks watch, with how many hooks watch each. */
  private readonly watched = new Map<string, number>();
  private readonly sentTyping = new Map<string, { at: number; on: boolean }>();
  private beat: unknown;
  private announced = false;
  private unsubscribeBus: (() => void) | undefined;
  /** Names this tab to the leader (`presence.ids`). */
  sourceId = "";

  private readonly coordinator: Coordinator;

  constructor(coordinator: Coordinator) {
    this.coordinator = coordinator;
  }

  attach(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("presence");
    this.sourceId = ctx.adapter.randomUUID();
    this.unsubscribeBus = ctx.bus.onEphemeral((kind, payload) => {
      this.receive(kind, payload);
    });
    if (this.watched.size > 0) this.announce();
  }

  detach(): void {
    this.unsubscribeBus?.();
    this.unsubscribeBus = undefined;
    if (this.beat !== undefined) this.ctx?.timers.clearTimeout(this.beat);
    this.beat = undefined;
    for (const users of this.typing.values()) for (const timer of users.values()) this.ctx?.timers.clearTimeout(timer);
    this.typing.clear();
    this.sentTyping.clear();
    this.announced = false;
    this.ctx = undefined;
    this.log = undefined;
  }

  /** What the queries subscribe to: it fires on any change of typing, a status or the intent. */
  readonly changes: Subscribable<number> = {
    get: () => this.version,
    subscribe: (cb) => {
      this.listeners.add(cb);
      return () => {
        this.listeners.delete(cb);
      };
    },
  };
  private version = 0;

  private changed(): void {
    this.version += 1;
    for (const cb of [...this.listeners]) cb();
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────────────────

  typingIds(roomId: string): string[] {
    return [...(this.typing.get(roomId)?.keys() ?? [])];
  }

  isTyping(roomId: string, userId: string): boolean {
    return this.typing.get(roomId)?.has(userId) === true;
  }

  statusesOf(ids: readonly string[]): Record<string, PresenceStatus> {
    return Object.fromEntries(ids.map((id) => [id, this.statuses.get(id) ?? "offline"]));
  }

  intent(): PresenceIntent | undefined {
    return this.own?.intent;
  }

  /** The ids this tab's hooks watch now. */
  watchedIds(): string[] {
    return [...this.watched.keys()];
  }

  ownVersion(): number {
    return this.own?.version ?? 0;
  }

  // ── Applying (this tab's state; the leader also relays) ─────────────────────────────────────

  applyTyping(roomId: string, userId: string, typing: boolean): void {
    const ctx = this.ctx;
    let users = this.typing.get(roomId);
    const old = users?.get(userId);
    if (old !== undefined) ctx?.timers.clearTimeout(old);
    if (typing) {
      if (ctx === undefined) return;
      if (users === undefined) {
        users = new Map();
        this.typing.set(roomId, users);
      }
      users.set(
        userId,
        ctx.timers.setTimeout(() => {
          this.applyTyping(roomId, userId, false);
        }, TYPING_EXPIRY_MS),
      );
    } else if (users !== undefined) {
      users.delete(userId);
      if (users.size === 0) this.typing.delete(roomId);
    }
    if (typing || old !== undefined) this.changed();
  }

  applyStatus(userId: string, status: PresenceStatus): void {
    if (this.statuses.get(userId) === status) return;
    this.statuses.set(userId, status);
    this.changed();
  }

  applyIntent(intent: PresenceIntent, version: number): void {
    if (this.own !== undefined && version < this.own.version) return;
    if (this.own?.intent === intent && this.own.version === version) return;
    this.own = { intent, version };
    this.changed();
  }

  /** The leader heard it on the socket: apply it here and tell the other tabs. */
  leaderTyping(roomId: string, userId: string, typing: boolean): void {
    this.applyTyping(roomId, userId, typing);
    this.ctx?.bus.relay("typing", { roomId, userId, typing } satisfies TypingPayload);
  }

  leaderStatus(userId: string, status: PresenceStatus): void {
    this.applyStatus(userId, status);
    this.ctx?.bus.relay("presence", { userId, status } satisfies PresencePayload);
  }

  leaderIntent(intent: PresenceIntent, version: number): void {
    this.applyIntent(intent, version);
    this.ctx?.bus.relay("presence", { intent, version } satisfies PresencePayload);
  }

  /** What the leader relayed over the bus. */
  receive(kind: EphemeralKind, payload: unknown): void {
    if (!isObject(payload)) return;
    if (kind === "typing") {
      const { roomId, userId, typing } = payload;
      if (typeof roomId === "string" && typeof userId === "string" && typeof typing === "boolean") this.applyTyping(roomId, userId, typing);
    } else if (kind === "presence") {
      if (typeof payload["userId"] === "string") this.applyStatus(payload["userId"], asStatus(payload["status"]));
      else if (typeof payload["intent"] === "string" && typeof payload["version"] === "number") this.applyIntent(asStatus(payload["intent"]), payload["version"]);
    }
  }

  // ── Operations (always through the leader) ──────────────────────────────────────────────────

  /** `typing: true` goes out at most once per 3 s; `false` only after a `true`. The result is not awaited: a stale `typing` is worse than none. */
  setTyping(roomId: string, typing: boolean): void {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    const sent = this.sentTyping.get(roomId);
    const now = ctx.now();
    if (typing ? sent?.on === true && now - sent.at < TYPING_THROTTLE_MS : sent?.on !== true) return;
    const mark = { at: now, on: typing };
    this.sentTyping.set(roomId, mark);
    this.coordinator.call("typing", { roomId, typing }).catch((err: unknown) => {
      this.log?.debug("typing could not be sent", { error: err });
      if (this.sentTyping.get(roomId) === mark) this.sentTyping.delete(roomId);
    });
  }

  /** Sets the user's intent. Rejects with `version_conflict` after taking the newer intent, so the app can decide again. */
  async setIntent(intent: PresenceIntent): Promise<void> {
    try {
      const reply = await this.coordinator.call("intent", { intent });
      if (isObject(reply) && typeof reply["version"] === "number") this.applyIntent(asStatus(reply["intent"]), reply["version"]);
    } catch (err) {
      if (err instanceof NaradaError && err.code === "version_conflict") {
        const details = err.details as { intent?: unknown; intent_version?: unknown } | null;
        if (typeof details?.intent === "string" && typeof details.intent_version === "number") this.applyIntent(asStatus(details.intent), details.intent_version);
      }
      throw err;
    }
  }

  /** A hook watches these users. Returns the function that stops watching. */
  watch(ids: readonly string[]): () => void {
    for (const id of ids) this.watched.set(id, (this.watched.get(id) ?? 0) + 1);
    this.announce();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const id of ids) {
        const left = (this.watched.get(id) ?? 1) - 1;
        if (left > 0) this.watched.set(id, left);
        else this.watched.delete(id);
      }
      this.announce();
    };
  }

  /** Tells the leader which ids this tab watches (now, and every 5 s while there are some). */
  private announce(): void {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    if (this.beat !== undefined) ctx.timers.clearTimeout(this.beat);
    this.beat = undefined;
    const ids = [...this.watched.keys()];
    if (ids.length === 0 && !this.announced) return;
    this.announced = ids.length > 0;
    if (ids.length > 0) {
      this.beat = ctx.timers.setTimeout(() => {
        this.beat = undefined;
        this.announce();
      }, IDS_BEAT_MS);
    }
    this.coordinator.call("presence.ids", { source: this.sourceId, ids }).then(
      (reply) => {
        const users = isObject(reply) && isObject(reply["statuses"]) ? reply["statuses"] : {};
        for (const [id, status] of Object.entries(users)) this.applyStatus(id, asStatus(status));
      },
      (err: unknown) => {
        this.log?.debug("the presence ids could not be sent", { error: err });
      },
    );
  }
}

// ── The leader ────────────────────────────────────────────────────────────────────────────────

interface Source {
  ids: Set<string>;
  at: number;
}

export class PresenceLeader implements Service {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private unsubscribers: (() => void)[] = [];
  private readonly sources = new Map<string, Source>();
  /** The ids whose status this leader has fetched since the last join. */
  private known = new Set<string>();
  /** The ids the last join asked for (its reply answers exactly these). */
  private joinIds: string[] = [];
  private queryTimer: unknown;
  private userId: string | undefined;

  private readonly channels: Channels;
  private readonly coordinator: Coordinator;
  private readonly state: PresenceState;

  constructor(channels: Channels, coordinator: Coordinator, state: PresenceState) {
    this.channels = channels;
    this.coordinator = coordinator;
    this.state = state;
  }

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("presence");
    this.userId = undefined;
    this.known = new Set();
    // This tab's own hooks may have mounted before it led: they count from the first join.
    this.sources.set(this.state.sourceId, { ids: new Set(this.state.watchedIds()), at: ctx.now() });
    ctx.store.read(["meta"], (tx) => getMeta<string>(tx, "user_id")).then(
      (id) => {
        this.userId ??= id;
      },
      () => undefined,
    );
    this.unsubscribers = [
      ctx.onTicket((ticket) => {
        this.userId = ticket.user_id;
      }),
      this.coordinator.handle("typing", (payload) => this.sendTyping(payload)),
      this.coordinator.handle("intent", (payload) => this.sendIntent(payload)),
      this.coordinator.handle("presence.ids", (payload) => this.setIds(payload)),
      this.channels.onRoomEvent("typing", (roomId, payload) => {
        this.onTyping(roomId, payload);
      }),
      this.channels.onRoomEvent("room.event", (roomId, payload) => {
        this.onRoomEvent(roomId, payload);
      }),
      this.channels.subscribe({ kind: "presence" }, "presence.updated", (payload) => {
        this.onUpdated(payload);
      }),
    ];
    this.channels.setPresenceJoin({ params: () => this.joinParams(), onJoined: (reply) => this.onJoined(reply) });
  }

  stop(): Promise<void> {
    for (const off of this.unsubscribers.splice(0)) off();
    this.channels.setPresenceJoin(undefined);
    if (this.queryTimer !== undefined) this.ctx?.timers.clearTimeout(this.queryTimer);
    this.queryTimer = undefined;
    this.sources.clear();
    this.ctx = undefined;
    this.log = undefined;
    return Promise.resolve();
  }

  // ── The ids ─────────────────────────────────────────────────────────────────────────────────

  private max(): number {
    return this.ctx?.server()?.limits.presence_query_max_user_ids ?? DEFAULT_MAX_IDS;
  }

  /** Every tab's ids; a tab other than this one that has been silent for 15 s is forgotten. */
  private union(): string[] {
    const ctx = this.ctx;
    const now = ctx?.now() ?? 0;
    const ids = new Set<string>();
    for (const [source, entry] of this.sources) {
      if (source !== this.state.sourceId && now - entry.at > IDS_TTL_MS) this.sources.delete(source);
      else for (const id of entry.ids) ids.add(id);
    }
    return [...ids];
  }

  private setIds(payload: unknown): Promise<unknown> {
    const ctx = this.ctx;
    if (ctx === undefined || !isObject(payload) || typeof payload["source"] !== "string" || !Array.isArray(payload["ids"])) return Promise.resolve({});
    const ids = (payload["ids"] as unknown[]).filter((id): id is string => typeof id === "string");
    this.sources.set(payload["source"], { ids: new Set(ids), at: ctx.now() });
    if (this.union().some((id) => !this.known.has(id))) this.scheduleQuery();
    return Promise.resolve({ statuses: this.state.statusesOf(ids.filter((id) => this.known.has(id))) });
  }

  /** The presence join carries the first ids; the rest follow with `query` once it is joined. */
  private joinParams(): object {
    this.joinIds = this.union().slice(0, this.max());
    this.known = new Set();
    return this.joinIds.length === 0 ? {} : { user_ids: this.joinIds };
  }

  private onJoined(reply: unknown): void {
    if (!isObject(reply)) return;
    if (typeof reply["intent"] === "string" && typeof reply["version"] === "number") this.state.leaderIntent(asStatus(reply["intent"]), reply["version"]);
    const users = isObject(reply["users"]) ? reply["users"] : {};
    for (const id of this.joinIds) {
      this.known.add(id);
      const entry = users[id];
      this.state.leaderStatus(id, isObject(entry) ? asStatus(entry["status"]) : "offline");
    }
    this.scheduleQuery(0);
  }

  private scheduleQuery(delay = PRESENCE_DEBOUNCE_MS): void {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    if (this.queryTimer !== undefined) ctx.timers.clearTimeout(this.queryTimer);
    this.queryTimer = ctx.timers.setTimeout(() => {
      this.queryTimer = undefined;
      void this.queryMissing();
    }, delay);
  }

  /** `query` for the ids of the union not fetched yet, in batches of `presence_query_max_user_ids`. */
  private async queryMissing(): Promise<void> {
    const missing = this.union().filter((id) => !this.known.has(id));
    const max = this.max();
    for (let i = 0; i < missing.length; i += max) {
      const batch = missing.slice(i, i + max);
      try {
        const reply = await this.channels.push({ kind: "presence" }, "query", { user_ids: batch });
        const users = isObject(reply) && isObject(reply["users"]) ? reply["users"] : {};
        for (const id of batch) {
          this.known.add(id);
          const entry = users[id];
          this.state.leaderStatus(id, isObject(entry) ? asStatus(entry["status"]) : "offline");
        }
      } catch (err) {
        this.log?.debug("the presence query failed", { error: err });
        return; // the next join or ids message tries again
      }
    }
  }

  // ── Socket operations ───────────────────────────────────────────────────────────────────────

  private async sendTyping(payload: unknown): Promise<unknown> {
    if (!isObject(payload) || typeof payload["roomId"] !== "string") return {};
    await this.channels.push({ kind: "room", roomId: payload["roomId"] }, "typing", { typing: payload["typing"] === true });
    return {};
  }

  private async sendIntent(payload: unknown): Promise<unknown> {
    if (!isObject(payload) || typeof payload["intent"] !== "string") return {};
    try {
      const reply = await this.channels.push({ kind: "presence" }, "intent:set", { intent: payload["intent"], version: this.state.ownVersion() });
      if (isObject(reply) && typeof reply["version"] === "number") this.state.leaderIntent(asStatus(reply["intent"]), reply["version"]);
      return reply;
    } catch (err) {
      if (err instanceof NaradaError && err.code === "version_conflict") {
        const details = err.details as { intent?: unknown; intent_version?: unknown } | null;
        if (typeof details?.intent === "string" && typeof details.intent_version === "number") this.state.leaderIntent(asStatus(details.intent), details.intent_version);
      }
      throw err;
    }
  }

  // ── Socket events ───────────────────────────────────────────────────────────────────────────

  private onTyping(roomId: string, payload: unknown): void {
    if (!isObject(payload) || typeof payload["user_id"] !== "string" || typeof payload["typing"] !== "boolean") return;
    this.state.leaderTyping(roomId, payload["user_id"], payload["typing"]);
  }

  /** A message from a user ends their typing. */
  private onRoomEvent(roomId: string, payload: unknown): void {
    const created = isObject(payload) ? createdMessage(payload as unknown as RoomEvent) : undefined;
    if (created !== undefined && this.state.isTyping(roomId, created.senderId)) this.state.leaderTyping(roomId, created.senderId, false);
  }

  private onUpdated(payload: unknown): void {
    if (!isObject(payload) || typeof payload["user_id"] !== "string") return;
    const id = payload["user_id"];
    if (id === this.userId && typeof payload["intent"] === "string" && typeof payload["version"] === "number") {
      this.state.leaderIntent(asStatus(payload["intent"]), payload["version"]);
    }
    if (this.union().includes(id)) {
      this.known.add(id);
      this.state.leaderStatus(id, asStatus(payload["status"]));
    }
  }
}
