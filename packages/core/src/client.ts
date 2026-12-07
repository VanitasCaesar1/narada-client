// createClient and the client's lifecycle (see the design, "Client lifecycle"): the state machine,
// the two-phase start, stop, logout and resetLocalData.
//
// The network phase ends with the ticket call. The Connection takes over from there: it opens the
// socket with that ticket and sets `online` once the inbox channel is joined. Every subsystem is a
// Service: it is registered in createServices below, started in registration order when the local
// phase ends, and stopped in reverse order.

import type { RuntimeAdapter, Subscribable } from "./adapter";
import { retryWaitMs } from "./backoff";
import { ensureInstallationId, obtainTicket } from "./device";
import type { DeviceDeps, SocketTicket } from "./device";
import type { NaradaError } from "./errors";
import { fromStoreError, toNaradaError } from "./errors";
import { Http, defaultTimers } from "./http";
import type { HttpFatal, Timers, TokenProvider } from "./http";
import { checkTicketSubject, recordUserId } from "./identity";
import { Channels } from "./channels";
import { Connection } from "./connection";
import { Sync } from "./sync";
import { Timelines } from "./timeline/timeline";
import { Actions } from "./actions";
import { Coordinator } from "./coordinator";
import { Attachments } from "./attachments";
import { inspect } from "./inspector";
import type { Inspection } from "./inspector";
import { LiveBus } from "./live/bus";
import { Live } from "./live/queries";
import type { LiveApi } from "./live/queries";
import { PresenceLeader, PresenceState } from "./presence";
import { identityCodec } from "./codec";
import type { Codec } from "./codec";
import { Outbox } from "./outbox/scheduler";
import { Uploads } from "./outbox/uploads";
import { createLogFactory } from "./log";
import type { LogLevel, LogSink, Logger } from "./log";
import { getMeta } from "./meta";
import { checkFeatureLevel, fetchServerInfo, loadCachedServerInfo, saveServerInfo } from "./server-info";
import type { ServerInfo } from "./server-info";
import { ALL_TABLES, CACHE_META_KEYS, CACHE_TABLES, STORE_SCHEMA } from "./store/schema";
import { StoreError } from "./store/types";
import type { Store, StoreSchema } from "./store/types";
import { openStoreWithRollback } from "./store/upgrade";
import { normalizeServerUrl, storageKey } from "./storage-key";

// ── Public types ──────────────────────────────────────────────────────────────────────────────

export type ClientState =
  | "starting"
  | "connecting"
  | "online"
  | "offline"
  | "stopped"
  | "signed_out"
  | "blocked"
  | "reload";

export type StateReason =
  | "unauthorized"
  | "device_revoked"
  | "user_mismatch"
  | "logged_out"
  | "account_suspended"
  | "server_too_old"
  | "versionchange";

/**
 * What `useConnection()` returns. `reason` goes with `signed_out`, `blocked` and `reload`. `error`
 * is the last failure: why the client is `offline`, or what stopped it. A `blocked` state without a
 * `reason` means the local store could not be opened (`error.code` is `store_too_new` or
 * `store_blocked`).
 */
export interface ConnectionStatus {
  state: ClientState;
  reason?: StateReason;
  error?: NaradaError;
}

export interface ClientOptions {
  /** The server's origin (and path prefix, if any); the API is under `/api/v1`. */
  serverUrl: string;
  /** The host's subject, the same value as the JWT `sub`. */
  user: string;
  getToken(opts: { forceRefresh: boolean }): Promise<string>;
  adapter: RuntimeAdapter;
  /** Encodes the text of every outgoing message and decodes every incoming body. Default: the identity codec. */
  codec?: Codec;
  /** Default "warn". */
  logLevel?: LogLevel;
  /** Replaces the console output. */
  logger?: LogSink;
}

/** What `logout()` resolves to: whether the revoke worked, whether the local data is gone, and how many queued writes were discarded. */
export interface LogoutResult {
  revoked: boolean;
  wiped: boolean;
  discardedWrites: number;
}

export interface Client extends LiveApi {
  /**
   * Opens the store and resolves when the local phase is done (cached data can be read); the network
   * phase continues in the background. Calling it on a started client does nothing; after
   * `signed_out`, `blocked` or `stopped` it starts again.
   */
  start(): Promise<void>;
  /** Stops the services and sets `stopped`. The store stays open and the cache stays readable. */
  stop(): Promise<void>;
  /** Revokes this device (5 s limit), deletes the local data, and sets `signed_out` with reason `logged_out`. */
  logout(): Promise<LogoutResult>;
  /** Drops the cache group only. The outbox and the hidden messages stay. */
  resetLocalData(): Promise<void>;
  /** A plain object for debugging (its shape is not a stable API). Needs a started client. */
  inspect(): Promise<Inspection>;
  /** The connection state; `get()` returns a new object on every change. */
  readonly connection: Subscribable<ConnectionStatus>;
}

// ── Services ──────────────────────────────────────────────────────────────────────────────────

/** What a Service sees of the client. */
export interface ClientContext {
  readonly store: Store;
  readonly http: Http;
  /** A logger for a namespace, for example `ctx.log("sync")`. */
  readonly log: (namespace: string) => Logger;
  readonly adapter: RuntimeAdapter;
  /** The text codec of `ClientOptions.codec` (the identity codec by default). */
  readonly codec: Codec;
  /** The client's timers (tests replace them). */
  readonly timers: Timers;
  /** The random source of the backoff (tests replace it); returns [0, 1). */
  random(): number;
  /** The storage key: the store's name, and the base of the leader lock and the bus channel. */
  readonly storageKey: string;
  /** The client's connection state (what `useConnection()` shows). */
  readonly connection: Subscribable<ConnectionStatus>;
  /** Change notices (every commit of this tab, every `changed` message of another) and the relay of ephemeral state. */
  readonly bus: LiveBus;
  /** The `/server` reply: the cached one until the live one arrives; undefined on a first, offline run. */
  server(): ServerInfo | undefined;
  now(): number;
  /** False once the run this context belongs to has ended (stopped, signed out, blocked, reload). */
  isActive(): boolean;
  /** Ignored once the run has ended, so a late socket event cannot overwrite `signed_out`. */
  setState(state: ClientState, reason?: StateReason, error?: NaradaError): void;
  /**
   * Calls `cb` after every successful ticket call of the network phase (step 6): the Connection
   * and the Scheduler start from it. Returns the unsubscribe function.
   */
  onTicket(cb: (ticket: SocketTicket) => void): () => void;
  /**
   * A new socket ticket for a reconnect: the same steps as the network phase (device registration
   * when needed, the `device_revoked` check, the identity checks, the user id record). Resolves
   * undefined when the call ended the run (a revoked device, a token for another user); a
   * `unauthorized` or `account_suspended` failure ends the run too and is thrown. Every other
   * failure is thrown for the caller to retry with backoff.
   */
  fetchTicket(): Promise<SocketTicket | undefined>;
  /**
   * Runs the network phase (steps 4 to 6, retried with backoff) and calls the `onTicket` listeners
   * with the ticket. Returns the function that cancels it. The client starts it by itself, except
   * when a service has `startsNetwork`: that service starts it while its tab leads.
   */
  startNetwork(): () => void;
  /** Ends the run with the state `reload` (a bus message from a newer SDK). */
  reload(): void;
}

/** A subsystem. The client starts services in registration order and stops them in reverse. */
export interface Service {
  /** The service starts the network phase itself (`ctx.startNetwork`): the Coordinator, which does it only in the leader tab. */
  readonly startsNetwork?: boolean;
  start(ctx: ClientContext): void;
  stop(): Promise<void>;
  /**
   * Called around `resetLocalData()`. `before`: the cache is still there; stop whatever writes to it
   * (a running sync, a timeline's replay). `after`: the cache and its cursors are gone; start over.
   */
  onCacheReset?(phase: "before" | "after"): void | Promise<void>;
}

/**
 * The services of a client, in registration order. The Coordinator owns the ones that only the
 * leader tab runs (the socket, the sync engine, the uploads, the scheduler and the leader half of
 * presence). Timelines run in every tab, so that a follower can load older history; Actions run in
 * every tab too, because a follower writes its own outbox entries. The live queries run in every
 * tab and start first, so the presence state is ready before the leader's services feed it.
 */
function createServices(bus: LiveBus): { services: Service[]; live: Live } {
  const connection = new Connection();
  const channels = new Channels(connection);
  const sync = new Sync(channels, connection);
  const timelines = new Timelines(channels, sync);
  const uploads = new Uploads();
  const outbox = new Outbox(timelines, uploads);
  const leaderServices: Service[] = [connection, channels, sync, uploads, outbox];
  const coordinator = new Coordinator(leaderServices, outbox, timelines);
  const presence = new PresenceState(coordinator);
  leaderServices.push(new PresenceLeader(channels, coordinator, presence));
  const actions = new Actions(coordinator.control);
  const live = new Live({ bus, coordinator, timelines, actions, uploads, presence, attachments: new Attachments() });
  return { services: [live, coordinator, timelines, actions], live };
}

/** What tests replace: the services, the timers, and the random source of the backoff. */
export interface ClientInternals {
  services?: Service[];
  /** The change bus; tests that build their own live queries share it with the client. */
  bus?: LiveBus;
  timers?: Timers;
  random?: () => number;
  /** The store schema to open; default `STORE_SCHEMA`. Only `@narada/core/testing` sets it (scenarios open a test-only version 2 with it). */
  schema?: StoreSchema;
}

// ── createClient ──────────────────────────────────────────────────────────────────────────────

/** How long `logout()` waits for `DELETE /devices/current`. */
const REVOKE_TIMEOUT_MS = 5000;

export function createClient(options: ClientOptions): Client {
  return createClientWith(options, {});
}

/** `createClient` with the internals replaced; the tests use it. */
export function createClientWith(options: ClientOptions, internals: ClientInternals): Client {
  return new ClientImpl(options, internals);
}

class ClientImpl implements Client {
  readonly connection: Subscribable<ConnectionStatus>;

  private readonly options: ClientOptions;
  private readonly adapter: RuntimeAdapter;
  private readonly serverUrl: string;
  private readonly key: string;
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly schema: StoreSchema;
  private readonly services: Service[];
  private readonly live: Live | undefined;
  private readonly bus: LiveBus;
  private readonly makeLog: (namespace: string) => Logger;
  private readonly log: Logger;
  private readonly http: Http;

  private status: ConnectionStatus = { state: "stopped" };
  private readonly listeners = new Set<() => void>();
  private readonly ticketListeners = new Set<(ticket: SocketTicket) => void>();

  private store: Store | undefined;
  private unsubscribeVersion: (() => void) | undefined;
  private unsubscribeTabs: (() => void) | undefined;
  private installationId = "";
  private serverInfo: ServerInfo | undefined;

  /** Changes whenever a run is cancelled, so work of an earlier run can tell it is stale. */
  private generation = 0;
  private running = false;
  private networkAbort: AbortController | undefined;
  private started: Service[] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: ClientOptions, internals: ClientInternals) {
    if (typeof options.user !== "string" || options.user === "") throw new TypeError("user is required");
    if (typeof options.getToken !== "function") throw new TypeError("getToken is required");
    if (typeof options.adapter !== "object" || options.adapter === null) throw new TypeError("adapter is required");
    this.options = options;
    this.adapter = options.adapter;
    this.serverUrl = normalizeServerUrl(options.serverUrl);
    this.key = storageKey(options.serverUrl, options.user);
    this.timers = internals.timers ?? defaultTimers;
    this.random = internals.random ?? Math.random;
    this.schema = internals.schema ?? STORE_SCHEMA;
    this.bus = internals.bus ?? new LiveBus(options.adapter);
    const built = internals.services === undefined ? createServices(this.bus) : undefined;
    this.services = internals.services ?? (built as { services: Service[] }).services;
    this.live = built?.live;
    this.makeLog = createLogFactory({
      ...(options.logLevel === undefined ? {} : { logLevel: options.logLevel }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    });
    this.log = this.makeLog("client");
    const getToken: TokenProvider = (opts) => options.getToken(opts);
    this.http = new Http({
      serverUrl: this.serverUrl,
      user: options.user,
      adapter: this.adapter,
      getToken,
      log: this.makeLog("http"),
      timers: this.timers,
      onFatal: (event) => this.onFatal(event),
    });
    this.connection = {
      get: () => this.status,
      subscribe: (cb) => {
        this.listeners.add(cb);
        return () => {
          this.listeners.delete(cb);
        };
      },
    };
  }

  // ── Public API ──────────────────────────────────────────────────────────────────────────────

  start(): Promise<void> {
    return this.enqueue(() => this.doStart());
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.doStop());
  }

  logout(): Promise<LogoutResult> {
    return this.enqueue(() => this.doLogout());
  }

  resetLocalData(): Promise<void> {
    return this.enqueue(async () => {
      const store = this.store;
      if (store === undefined) throw new Error("resetLocalData() needs a started client");
      // The services of the running client (none after stop) hear about it: before, so that nothing
      // of theirs writes to the cache once it is cleared; after, so that they start over.
      const services = [...this.started];
      await this.notifyReset(services, "before");
      try {
        await store.write(["meta", ...CACHE_TABLES], async (tx) => {
          for (const table of CACHE_TABLES) await tx.clear(table);
          for (const name of CACHE_META_KEYS) await tx.delete("meta", name);
        });
      } finally {
        await this.notifyReset(services, "after");
      }
    });
  }

  inspect(): Promise<Inspection> {
    const store = this.store;
    return store === undefined ? Promise.reject(new Error("inspect() needs a started client")) : inspect(store, this.status);
  }

  // ── The live queries and the actions (live/queries.ts) ──────────────────────────────────────

  private api(): LiveApi {
    if (this.live === undefined) throw new Error("this client has no live queries");
    return this.live;
  }

  inbox: LiveApi["inbox"] = (opts) => this.api().inbox(opts);
  room: LiveApi["room"] = (roomId) => this.api().room(roomId);
  messages: LiveApi["messages"] = (roomId) => this.api().messages(roomId);
  message: LiveApi["message"] = (roomId, key) => this.api().message(roomId, key);
  typing: LiveApi["typing"] = (roomId) => this.api().typing(roomId);
  presence: LiveApi["presence"] = (userIds) => this.api().presence(userIds);
  attachment: LiveApi["attachment"] = (id) => this.api().attachment(id);
  mountRoom: LiveApi["mountRoom"] = (roomId) => this.api().mountRoom(roomId);
  loadOlder: LiveApi["loadOlder"] = (roomId) => this.api().loadOlder(roomId);
  send: LiveApi["send"] = (roomId, text, opts) => this.api().send(roomId, text, opts);
  edit: LiveApi["edit"] = (roomId, key, text) => this.api().edit(roomId, key, text);
  remove: LiveApi["remove"] = (roomId, key) => this.api().remove(roomId, key);
  react: LiveApi["react"] = (roomId, key, emoji, on) => this.api().react(roomId, key, emoji, on);
  hideMessage: LiveApi["hideMessage"] = (roomId, key) => this.api().hideMessage(roomId, key);
  markRead: LiveApi["markRead"] = (roomId, key) => this.api().markRead(roomId, key);
  setMuted: LiveApi["setMuted"] = (roomId, muted) => this.api().setMuted(roomId, muted);
  setArchived: LiveApi["setArchived"] = (roomId, archived) => this.api().setArchived(roomId, archived);
  hide: LiveApi["hide"] = (roomId) => this.api().hide(roomId);
  setTyping: LiveApi["setTyping"] = (roomId, typing) => this.api().setTyping(roomId, typing);
  setIntent: LiveApi["setIntent"] = (intent) => this.api().setIntent(intent);

  private async notifyReset(services: Service[], phase: "before" | "after"): Promise<void> {
    for (const service of services) {
      try {
        await service.onCacheReset?.(phase);
      } catch (err) {
        this.log.error("a service failed to handle the cache reset", { phase, error: err });
      }
    }
  }

  // ── State ───────────────────────────────────────────────────────────────────────────────────

  private setStatus(next: ConnectionStatus): void {
    const prev = this.status;
    if (prev.state === next.state && prev.reason === next.reason && prev.error === next.error) return;
    this.status = next;
    for (const cb of [...this.listeners]) {
      try {
        cb();
      } catch (err) {
        this.log.error("a connection listener threw", { error: err });
      }
    }
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private isCurrent(generation: number): boolean {
    return this.running && generation === this.generation;
  }

  private now(): number {
    return this.adapter.now?.() ?? Date.now();
  }

  // ── Start: the local phase ──────────────────────────────────────────────────────────────────

  private async doStart(): Promise<void> {
    // `reload` ends only with a page reload. A running client has nothing to do.
    if (this.status.state === "reload" || this.running) return;
    const generation = ++this.generation;
    this.running = true;
    this.setStatus({ state: "starting" });
    try {
      await this.openLocal();
    } catch (err) {
      this.running = false;
      if (err instanceof StoreError) {
        // The store cannot be used, and a retry changes nothing until the app or the user acts:
        // `blocked`, with the cause in `error`. start() resolves; the state tells the story.
        const error = fromStoreError(err);
        this.log.error("the local store cannot be opened", { error });
        this.setStatus({ state: "blocked", error });
        return;
      }
      this.setStatus({ state: "stopped" });
      throw err;
    }
    if (generation !== this.generation) return; // a versionchange ended this run while it opened

    this.http.resetToken();
    const abort = new AbortController();
    this.networkAbort = abort;
    this.startServices(generation, abort.signal);
    this.setStatus({ state: "connecting" });
  }

  /** Steps 1 and 2: open the store (applying the upgrade steps and the rollback rule), read `meta`. */
  private async openLocal(): Promise<void> {
    this.openTabs();
    if (this.store === undefined) {
      const store = this.bus.wrap(await openStoreWithRollback(this.adapter, this.key, this.schema));
      this.store = store;
      this.unsubscribeVersion = store.onVersionChange?.(() => this.onVersionChange(store));
    }
    this.installationId = await ensureInstallationId(this.store, this.adapter);
    this.serverInfo = await loadCachedServerInfo(this.store);
  }

  /** Gives the tab coordinator the storage key (once), and listens for another tab's `logout`. */
  private openTabs(): void {
    const tabs = this.adapter.tabs;
    if (tabs === undefined || tabs.singleTab) return;
    tabs.open(this.key);
    this.unsubscribeTabs ??= tabs.subscribe((msg) => {
      if (msg.type === "logout") this.onRemoteLogout();
      else this.bus.receive(msg);
    });
  }

  private startServices(generation: number, signal: AbortSignal): void {
    const store = this.store;
    if (store === undefined) return;
    const ticketListeners = this.ticketListeners;
    const ctx: ClientContext = {
      store,
      http: this.http,
      log: this.makeLog,
      adapter: this.adapter,
      codec: this.options.codec ?? identityCodec,
      timers: this.timers,
      random: this.random,
      storageKey: this.key,
      connection: this.connection,
      bus: this.bus,
      server: () => this.serverInfo,
      now: () => this.now(),
      isActive: () => this.isCurrent(generation),
      setState: (state, reason, error) => {
        if (!this.isCurrent(generation)) return;
        this.setStatus({
          state,
          ...(reason === undefined ? {} : { reason }),
          ...(error === undefined ? {} : { error }),
        });
      },
      onTicket: (cb) => {
        ticketListeners.add(cb);
        return () => {
          ticketListeners.delete(cb);
        };
      },
      fetchTicket: () => this.ticketStep(generation, signal),
      startNetwork: () => this.startNetwork(generation, signal),
      reload: () => {
        if (this.isCurrent(generation)) this.stopRun({ state: "reload", reason: "versionchange" });
      },
    };
    for (const service of this.services) {
      try {
        service.start(ctx);
        this.started.push(service);
      } catch (err) {
        this.log.error("a service failed to start", { error: err });
      }
    }
    if (!this.services.some((s) => s.startsNetwork === true)) this.startNetwork(generation, signal);
  }

  /** Runs the network phase until the returned function cancels it (or the run ends). */
  private startNetwork(generation: number, runSignal: AbortSignal): () => void {
    const abort = new AbortController();
    const cancel = (): void => abort.abort();
    runSignal.addEventListener("abort", cancel, { once: true });
    this.runNetwork(generation, abort.signal)
      .catch((err: unknown) => {
        this.log.error("the network phase failed", { error: err });
      })
      .finally(() => {
        runSignal.removeEventListener("abort", cancel);
      });
    return cancel;
  }

  // ── Start: the network phase ────────────────────────────────────────────────────────────────

  /** Steps 4 to 6, retried with the connection backoff until the ticket call succeeds. */
  private async runNetwork(generation: number, signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (this.isCurrent(generation)) {
      try {
        await this.networkPhase(generation, signal);
        return;
      } catch (err) {
        // A fatal failure (unauthorized, suspended, user mismatch) has already ended this run; a
        // cancelled one (the tab lost the leadership) has nothing left to do.
        if (!this.isCurrent(generation) || signal.aborted) return;
        const error = toNaradaError(err);
        attempt += 1;
        // Every other failure is retried with backoff: the error decides how long to wait (a
        // rate limit names its wait), not whether to keep trying; the state shows it as `offline`.
        const wait = retryWaitMs(attempt, this.random, error);
        this.log.warn("the network phase failed; retrying", {
          attempt,
          code: error.code,
          status: error.status,
          waitMs: wait,
          requestId: error.requestId,
        });
        this.setStatus({ state: "offline", error });
        await this.sleep(wait, signal);
        if (!this.isCurrent(generation) || signal.aborted) return;
        this.setStatus({ state: "connecting" });
      }
    }
  }

  private async networkPhase(generation: number, signal: AbortSignal): Promise<void> {
    const store = this.store;
    if (store === undefined) return;

    // 4. GET /server. Until it answers, limits and features come from meta.server.
    const info = await fetchServerInfo(this.http, { signal });
    if (!this.isCurrent(generation)) return;
    this.serverInfo = info;
    const tooOld = checkFeatureLevel(info);
    if (tooOld !== undefined) {
      this.log.error("the server is too old for this SDK", { featureLevel: info.feature_level });
      this.stopRun({ state: "blocked", reason: "server_too_old", error: tooOld });
      return;
    }
    await saveServerInfo(store, info);

    // 5 and 6. Register the device when needed, then ask for the ticket.
    const ticket = await this.ticketStep(generation, signal);
    if (ticket === undefined) return;
    for (const cb of [...this.ticketListeners]) {
      try {
        cb(ticket);
      } catch (err) {
        this.log.error("a ticket listener threw", { error: err });
      }
    }
  }

  /**
   * Steps 5 and 6, also used for the ticket of every reconnect: registers the device when needed,
   * asks for the ticket, checks the identity and records the user id. Undefined when the run ended.
   */
  private async ticketStep(generation: number, signal: AbortSignal): Promise<SocketTicket | undefined> {
    const store = this.store;
    if (store === undefined || !this.isCurrent(generation)) return undefined;
    const deps: DeviceDeps = { http: this.http, store, adapter: this.adapter, log: this.makeLog("device") };
    const outcome = await obtainTicket(deps, this.installationId, { signal });
    if (!this.isCurrent(generation)) return undefined;
    if (outcome.kind === "revoked") {
      this.log.warn("the server revoked this device; the local data is deleted");
      this.revokedWipe();
      return undefined;
    }
    const { ticket } = outcome;
    try {
      checkTicketSubject(ticket.subject, this.options.user);
    } catch (err) {
      const error = toNaradaError(err);
      this.stopRun({ state: "signed_out", reason: "user_mismatch", error });
      return undefined;
    }
    await recordUserId(store, ticket.user_id, this.makeLog("identity"));
    if (!this.isCurrent(generation)) return undefined;
    return ticket;
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const done = (): void => {
        this.timers.clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = this.timers.setTimeout(done, ms);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  // ── Ending a run ────────────────────────────────────────────────────────────────────────────

  /**
   * Cancels the current run at once (so late replies and the retry loop see it is over) and
   * returns the services to stop, last started first.
   */
  private cancelRun(next?: ConnectionStatus): Service[] {
    this.generation += 1;
    this.running = false;
    this.networkAbort?.abort();
    this.networkAbort = undefined;
    if (next !== undefined) this.setStatus(next);
    const started = this.started.reverse();
    this.started = [];
    return started;
  }

  private async stopAll(started: Service[]): Promise<void> {
    for (const service of started) {
      try {
        await service.stop();
      } catch (err) {
        this.log.error("a service failed to stop", { error: err });
      }
    }
  }

  /** Ends the run with `next` as the state, stopping the services in the background. */
  private stopRun(next: ConnectionStatus): void {
    const started = this.cancelRun(next);
    void this.enqueue(() => this.stopAll(started));
  }

  /** Account suspended, unauthorized after the one refresh, or a token for another user. */
  private onFatal(event: HttpFatal): void {
    if (!this.running) return; // the run is already over (a late reply, or logout's own call)
    this.stopRun({
      state: event.reason === "account_suspended" ? "blocked" : "signed_out",
      reason: event.reason,
      error: event.error,
    });
  }

  /** Another tab opened a newer store version; the store is already closed. */
  private onVersionChange(store: Store): void {
    if (this.store !== store) return;
    this.store = undefined;
    this.unsubscribeVersion = undefined;
    this.stopRun({ state: "reload", reason: "versionchange" });
  }

  /** Another tab ran `logout()` (it deletes the data): this tab ends its run and closes the store so the deletion can go through. */
  private onRemoteLogout(): void {
    const started = this.cancelRun({ state: "signed_out", reason: "logged_out" });
    void this.enqueue(async () => {
      await this.stopAll(started);
      await this.closeStore();
    });
  }

  private async closeStore(): Promise<void> {
    const store = this.store;
    this.unsubscribeVersion?.();
    this.unsubscribeVersion = undefined;
    this.store = undefined;
    this.serverInfo = undefined;
    this.installationId = "";
    try {
      await store?.close();
    } catch (err) {
      this.log.warn("the store could not be closed", { error: err });
    }
  }

  // ── Stop ────────────────────────────────────────────────────────────────────────────────────

  private async doStop(): Promise<void> {
    await this.stopAll(this.cancelRun());
    // signed_out, blocked and reload say more than stopped; they stay until start() is called again.
    const { state } = this.status;
    if (state === "signed_out" || state === "blocked" || state === "reload") return;
    this.setStatus({ state: "stopped" });
  }

  // ── Revocation, logout and the wipe ─────────────────────────────────────────────────────────

  /** The server refused the device twice: discard queued writes, delete the local data, `signed_out`. */
  private revokedWipe(): void {
    const started = this.cancelRun({ state: "signed_out", reason: "device_revoked" });
    void this.enqueue(async () => {
      await this.stopAll(started);
      this.broadcastLogout();
      const result = await this.wipeLocalData();
      this.log.info("local data deleted after a device revocation", result);
    });
  }

  /** Queued writes that a wipe would discard: everything in the outbox that is not `done`. */
  private async countPendingWrites(store: Store): Promise<number> {
    return store.read(["outbox"], async (tx) => {
      let count = 0;
      for (const status of ["queued", "sending", "failed"]) count += await tx.count("outbox", "by_status", { prefix: [status] });
      return count;
    });
  }

  /**
   * Clears every table in one transaction, closes the store, deletes the database and, on native,
   * the media cache. `wiped` is true only when the adapter then finds no store (`probeStore` is
   * null): a web deletion that another tab blocks leaves the store behind, to be finished on the
   * next start.
   */
  private async wipeLocalData(): Promise<{ wiped: boolean; discardedWrites: number }> {
    const store = this.store;
    let discardedWrites = 0;
    if (store !== undefined) {
      try {
        discardedWrites = await this.countPendingWrites(store);
      } catch (err) {
        this.log.warn("the queued writes could not be counted", { error: err });
      }
      try {
        await store.write([...ALL_TABLES], async (tx) => {
          for (const table of ALL_TABLES) await tx.clear(table);
        });
      } catch (err) {
        this.log.warn("the tables could not be cleared", { error: err });
      }
    }
    await this.closeStore();
    try {
      await this.adapter.deleteStore(this.key);
    } catch (err) {
      this.log.warn("the store could not be deleted", { error: err });
    }
    try {
      await this.adapter.clearMediaCache?.();
    } catch (err) {
      this.log.warn("the media cache could not be cleared", { error: err });
    }
    let wiped = false;
    try {
      wiped = (await this.adapter.probeStore(this.key)) === null;
    } catch (err) {
      this.log.warn("the store could not be probed after the wipe", { error: err });
    }
    return { wiped, discardedWrites };
  }

  /** Tells the other tabs to close the store before it is deleted (logout, and a revoked device). */
  private broadcastLogout(): void {
    try {
      if (this.adapter.tabs?.singleTab === false) this.adapter.tabs.post({ type: "logout" });
    } catch (err) {
      this.log.warn("the logout message could not be sent to the other tabs", { error: err });
    }
  }

  private async doLogout(): Promise<LogoutResult> {
    await this.stopAll(this.cancelRun());
    this.openTabs();

    // The revoke needs the installation id, which lives in the store: open it if the client never started.
    let store = this.store;
    if (store === undefined) {
      try {
        store = this.bus.wrap(await openStoreWithRollback(this.adapter, this.key, this.schema));
        this.store = store;
        const opened = store;
        this.unsubscribeVersion = store.onVersionChange?.(() => this.onVersionChange(opened));
      } catch (err) {
        this.log.warn("the store could not be opened for logout; deleting it without a revoke", { error: err });
      }
    }

    let revoked = false;
    if (store !== undefined) {
      const ids = await store
        .read(["meta"], async (tx) => ({
          installationId: await getMeta<string>(tx, "installation_id"),
          deviceId: await getMeta<string>(tx, "device_id"),
        }))
        .catch((err: unknown) => {
          this.log.warn("the device ids could not be read; skipping the revoke", { error: err });
          return undefined;
        });
      if (ids === undefined) {
        revoked = false;
      } else if (typeof ids.installationId !== "string" || typeof ids.deviceId !== "string") {
        revoked = true; // this installation never registered: nothing is left on the server
      } else {
        try {
          await this.http.delete("/devices/current", {
            body: { installation_id: ids.installationId },
            timeoutMs: REVOKE_TIMEOUT_MS,
          });
          revoked = true;
        } catch (err) {
          // A device the server does not know, or has already revoked, is no longer registered.
          const error = toNaradaError(err);
          revoked = error.code === "device_not_found" || error.code === "device_revoked";
          if (!revoked) this.log.warn("the device could not be revoked; it stays registered on the server", { code: error.code });
        }
      }
    }

    this.broadcastLogout();
    const { wiped, discardedWrites } = await this.wipeLocalData();
    this.http.resetToken();
    this.setStatus({ state: "signed_out", reason: "logged_out" });
    return { revoked, wiped, discardedWrites };
  }
}
