// The host: what runs next to the client under test and answers the runner's steps (design, Testing
// → "Hosts"). It does not know whether it lives in Node or in a browser page: the environment
// (`HostEnv`) hands it an adapter factory and the addresses, and the transport (a WebSocket to the
// runner, or an in-process pair in the unit tests) feeds it requests.
//
// Everything a scenario does to the client goes through here, so every step logs what it did (the
// lines are kept and `logs` returns them). The client's own log lines are kept too.

import { createClient } from "@narada/core";
import type { Client, ClientOptions, PickedFile, Subscribable } from "@narada/core";
import { createTestClient } from "@narada/core/testing";
import type { CloseEventLike, RuntimeAdapter, Store, WebSocketConnection, WebSocketLike } from "@narada/core/adapter";
import { predicate } from "./predicates.ts";
import { argsOf } from "./protocol.ts";
import type { ActionArgs, ActionName, AttachmentSpec, HostCapabilities, QueryArgs, QueryName, SchemaName, StepReply, StepRequest } from "./protocol.ts";
import { SCHEMA_V2 } from "./schema-v2.ts";
import { brief, connectionView, inboxView, messageView, messagesView } from "./views.ts";
import type { OutboxView } from "./views.ts";

export interface HostEnv {
  /** The host's name (`a`, `b`, `c` for tabs) and what it is. */
  id: string;
  kind: string;
  /** The server address the client uses: the test proxy. */
  serverUrl: string;
  /** The runner's HTTP address, which serves `GET /token?subject=`. */
  tokenUrl: string;
  /** A new adapter for each client (the tab bus of an adapter is bound to one storage key). */
  newAdapter(): RuntimeAdapter;
  capabilities: HostCapabilities;
  /** For the token call; default `globalThis.fetch`. */
  fetch?: typeof fetch;
}

// ── The network switch ────────────────────────────────────────────────────────────────────────

/** A socket that can be dropped on command, and that cannot be opened while the host is offline. */
interface Guarded extends WebSocketConnection {
  drop(): void;
}

/**
 * The host's own network: when it is off, `fetch` and uploads reject like a lost connection, new
 * sockets fail at once, and open sockets are closed the way a lost connection closes them (code 1006).
 */
export class NetworkSwitch {
  online = true;
  private readonly sockets = new Set<Guarded>();

  setOnline(online: boolean): void {
    this.online = online;
    if (!online) for (const socket of [...this.sockets]) socket.drop();
  }

  wrap(adapter: RuntimeAdapter): RuntimeAdapter {
    const isOnline = (): boolean => this.online;
    const sockets = this.sockets;
    const Native = adapter.WebSocket;
    const offline = (): TypeError => new TypeError("the network is off (scenario host)");
    class GuardedSocket implements Guarded {
      onopen: ((ev?: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: CloseEventLike) => void) | null = null;
      onerror: ((ev?: unknown) => void) | null = null;
      /** phoenix.js sets these two on every transport. */
      binaryType = "arraybuffer";
      timeout = 0;
      private native: WebSocketConnection | undefined;
      private ended = false;

      constructor(url: string, protocols?: string | string[]) {
        if (!isOnline()) {
          this.ended = true;
          setTimeout(() => {
            this.onerror?.();
            this.onclose?.({ code: 1006, reason: "", wasClean: false });
          }, 0);
          return;
        }
        const native = protocols === undefined ? new Native(url) : new Native(url, protocols);
        this.native = native;
        sockets.add(this);
        native.onopen = (ev) => this.onopen?.(ev);
        native.onmessage = (ev) => this.onmessage?.(ev);
        native.onerror = (ev) => {
          if (!this.ended) this.onerror?.(ev);
        };
        native.onclose = (ev) => {
          sockets.delete(this);
          if (this.ended) return;
          this.ended = true;
          this.onclose?.(ev);
        };
      }

      get readyState(): number {
        return this.native === undefined || this.ended ? 3 : this.native.readyState;
      }
      send(data: string): void {
        if (this.native === undefined || this.ended) throw new Error("the socket is closed");
        this.native.send(data);
      }
      close(code?: number, reason?: string): void {
        this.native?.close(code, reason);
      }
      drop(): void {
        if (this.ended) return;
        this.ended = true;
        sockets.delete(this);
        try {
          this.native?.close();
        } catch {
          // already gone
        }
        this.onclose?.({ code: 1006, reason: "", wasClean: false });
      }
    }
    return {
      ...adapter,
      fetch: (input, init) => (isOnline() ? adapter.fetch(input, init) : Promise.reject(offline())),
      WebSocket: GuardedSocket as unknown as WebSocketLike,
      upload: (target, body, onProgress, signal) => (isOnline() ? adapter.upload(target, body, onProgress, signal) : Promise.reject(offline())),
    };
  }
}

// ── Waiting on a query ────────────────────────────────────────────────────────────────────────

/** A query as the host sees it: a value that changes, already projected to the JSON views. */
interface Source {
  subscribe(cb: () => void): () => void;
  read(): unknown;
  /** Predicates run only after the first change, or after this many ms (a query that never changes from its first value is read by then). */
  settleMs: number;
}

const SETTLE_MS = 400;
const OUTBOX_POLL_MS = 100;

function project<T>(sub: Subscribable<T>, view: (value: T) => unknown, settleMs = SETTLE_MS): Source {
  return { subscribe: (cb) => sub.subscribe(cb), read: () => view(sub.get()), settleMs };
}

/** The outbox is read from `inspect()`, which is a call, not a subscription: poll it. */
function pollOutbox(client: Client): Source {
  let value: OutboxView | undefined;
  return {
    settleMs: 0,
    read: () => value,
    subscribe(cb) {
      let alive = true;
      const tick = (): void => {
        client.inspect().then(
          (inspection) => {
            if (!alive) return;
            const changed = JSON.stringify(value) !== JSON.stringify(inspection.outbox);
            value = inspection.outbox;
            if (changed) cb();
          },
          () => undefined,
        );
      };
      tick();
      const timer = setInterval(tick, OUTBOX_POLL_MS);
      return () => {
        alive = false;
        clearInterval(timer);
      };
    },
  };
}

/** Resolves with the value that satisfies `until`; rejects, with the last value in the message, on a timeout. */
export function waitForSource(source: Source, until: (value: unknown) => boolean, timeoutMs: number, what: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let ready = source.settleMs === 0;
    let last: unknown;
    const subscription: { off?: () => void } = {};
    let done = false;
    const finish = (settle: () => void): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(settleTimer);
      subscription.off?.();
      settle();
    };
    const evaluate = (): void => {
      if (!ready || done) return;
      last = source.read();
      if (last !== undefined && until(last)) finish(() => resolve(last));
    };
    const timer = setTimeout(() => {
      finish(() => reject(new Error(`timed out after ${timeoutMs} ms waiting for ${what}; the last value was ${brief(last ?? source.read())}`)));
    }, timeoutMs);
    const settleTimer = setTimeout(() => {
      ready = true;
      evaluate();
    }, source.settleMs);
    subscription.off = source.subscribe(() => {
      ready = true;
      evaluate();
    });
    if (done) subscription.off();
    evaluate();
  });
}

// ── The host ──────────────────────────────────────────────────────────────────────────────────

const MAX_LOG_LINES = 600;
const stamp = (): string => new Date().toISOString().slice(11, 23);

function requireString(args: QueryArgs | undefined, name: string): string {
  const value = args?.[name];
  if (typeof value !== "string" || value === "") throw new Error(`the query needs a string arg "${name}"`);
  return value;
}

function pattern(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + 7) & 0xff;
  return bytes;
}

function pickedFile(spec: AttachmentSpec): PickedFile {
  return { name: spec.name, type: spec.type, size: spec.size, blob: new Blob([pattern(spec.size) as BlobPart], { type: spec.type }) };
}

export class Host {
  private readonly env: HostEnv;
  private readonly net = new NetworkSwitch();
  private readonly lines: string[] = [];
  private client: Client | undefined;
  private user: string | undefined;
  private schema: SchemaName = "v1";
  private started = false;
  private stores: Store[] = [];
  /** The rooms a scenario has looked at or acted in; they stay open (mounted) while the client runs. */
  private readonly desired = new Set<string>();
  private readonly mounted = new Map<string, () => void>();

  constructor(env: HostEnv) {
    this.env = env;
  }

  get id(): string {
    return this.env.id;
  }

  log(line: string): void {
    this.lines.push(`${stamp()} ${line}`);
    if (this.lines.length > MAX_LOG_LINES) this.lines.splice(0, this.lines.length - MAX_LOG_LINES);
  }

  // ── Requests ──────────────────────────────────────────────────────────────────────────────

  async handle(request: StepRequest): Promise<StepReply> {
    this.log(`step ${request.step} ${request.scenario} ${request.action} ${brief(request.args, 300)}`);
    try {
      const value = await this.dispatch(request);
      return { step: request.step, ok: true, value: value === undefined ? null : value };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`step ${request.step} failed: ${message}`);
      return { step: request.step, ok: false, error: message };
    }
  }

  private async dispatch(request: StepRequest): Promise<unknown> {
    const action: ActionName = request.action;
    switch (action) {
      case "create": {
        const { user, schema } = argsOf(request, "create");
        return this.create(user, schema ?? "v1");
      }
      case "start":
        return this.start();
      case "stop":
        return this.stop();
      case "close":
        return this.dispose();
      case "restart": {
        const { schema } = argsOf(request, "restart");
        return this.restart(schema);
      }
      case "send":
        return this.send(argsOf(request, "send"));
      case "edit": {
        const { room, key, text } = argsOf(request, "edit");
        this.open(room);
        return this.need().edit(room, key, text);
      }
      case "remove": {
        const { room, key } = argsOf(request, "remove");
        this.open(room);
        return this.need().remove(room, key);
      }
      case "react": {
        const { room, key, emoji, on } = argsOf(request, "react");
        this.open(room);
        return this.need().react(room, key, emoji, on);
      }
      case "retry":
      case "discard": {
        const { room, key } = argsOf(request, action);
        return this.settleFailed(room, key, action);
      }
      case "markRead": {
        const { room } = argsOf(request, "markRead");
        this.open(room);
        return this.need().markRead(room);
      }
      case "loadOlder": {
        const { room } = argsOf(request, "loadOlder");
        this.open(room);
        return this.need().loadOlder(room);
      }
      case "network": {
        const { online } = argsOf(request, "network");
        this.net.setOnline(online);
        return null;
      }
      case "read": {
        const { query, args } = argsOf(request, "read");
        return this.read(query, args);
      }
      case "waitFor": {
        const a = argsOf(request, "waitFor");
        const test = predicate(a.until);
        const params = a.params ?? {};
        const source = this.source(a.query, a.args);
        return waitForSource(source, (value) => test(value, params), a.timeoutMs, `${a.query} ${brief(a.args ?? {}, 120)} until ${a.until} ${brief(params, 200)}`);
      }
      case "inspect":
        return this.need().inspect();
      case "logs":
        return [...this.lines];
    }
  }

  // ── The client ────────────────────────────────────────────────────────────────────────────

  private need(): Client {
    if (this.client === undefined) throw new Error("no client: send `create` first");
    return this.client;
  }

  private async token(user: string): Promise<string> {
    const doFetch = this.env.fetch ?? globalThis.fetch;
    const response = await doFetch(`${this.env.tokenUrl}/token?subject=${encodeURIComponent(user)}`);
    if (!response.ok) throw new Error(`the token route answered ${response.status} for ${user}`);
    return ((await response.json()) as { token: string }).token;
  }

  private create(user: string, schema: SchemaName): null {
    if (this.client !== undefined) throw new Error("a client exists already: `close` or `restart` it first");
    const base = this.net.wrap(this.env.newAdapter());
    const openStore = base.openStore.bind(base);
    const adapter: RuntimeAdapter = {
      ...base,
      openStore: async (name, storeSchema) => {
        const store = await openStore(name, storeSchema);
        this.stores.push(store);
        return store;
      },
    };
    const options: ClientOptions = {
      serverUrl: this.env.serverUrl,
      user,
      getToken: () => this.token(user),
      adapter,
      logLevel: "info",
      logger: (level, namespace, message, fields) => {
        this.log(`client ${level} ${namespace}: ${message} ${brief(fields, 400)}`);
      },
    };
    this.client = schema === "v2" ? createTestClient(options, { schema: SCHEMA_V2 }) : createClient(options);
    this.user = user;
    this.schema = schema;
    this.log(`created a client for ${user} with store schema ${schema}`);
    return null;
  }

  private async start(): Promise<null> {
    await this.need().start();
    this.started = true;
    for (const room of this.desired) this.mount(room);
    return null;
  }

  private unmountAll(): void {
    for (const off of this.mounted.values()) off();
    this.mounted.clear();
  }

  private async stop(): Promise<null> {
    this.unmountAll();
    this.started = false;
    await this.need().stop();
    return null;
  }

  /** Ends the client: stops it, closes its store connections, forgets the rooms. The store itself stays on disk. */
  private async dispose(): Promise<null> {
    const client = this.client;
    this.unmountAll();
    this.desired.clear();
    this.started = false;
    this.client = undefined;
    if (client !== undefined) {
      try {
        await client.stop();
      } catch (error) {
        this.log(`stop failed while closing: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const store of this.stores.splice(0)) {
      try {
        await store.close();
      } catch {
        // already closed
      }
    }
    return null;
  }

  private async restart(schema: SchemaName | undefined): Promise<null> {
    const user = this.user;
    if (user === undefined) throw new Error("restart needs a client that was created");
    const next = schema ?? this.schema;
    await this.dispose();
    this.create(user, next);
    this.log(`restarted on the same store, schema ${next}`);
    return null;
  }

  // ── Rooms ─────────────────────────────────────────────────────────────────────────────────

  /** A room a scenario acts in or reads is open, like a screen that shows it. */
  private open(room: string): void {
    this.desired.add(room);
    if (this.started) this.mount(room);
  }

  private mount(room: string): void {
    if (this.mounted.has(room)) return;
    this.mounted.set(room, this.need().mountRoom(room));
  }

  private async send(args: ActionArgs["send"]): Promise<{ key: string }> {
    const client = this.need();
    this.open(args.room);
    const sends = async (): Promise<Set<string>> => {
      const { outbox } = await client.inspect();
      return new Set(outbox.filter((e) => e.kind === "send" && e.roomId === args.room).map((e) => e.opId));
    };
    const before = await sends();
    const files = args.attachments?.map(pickedFile);
    await client.send(args.room, args.text, files === undefined ? undefined : { attachments: files });
    const added = [...(await sends())].filter((id) => !before.has(id));
    const [opId] = added;
    if (added.length !== 1 || opId === undefined) throw new Error(`expected one new send entry in the outbox, found ${added.length}`);
    return { key: `c:${opId}` };
  }

  /** `retry()` and `discard()` are methods of the failed message. */
  private async settleFailed(room: string, key: string, action: "retry" | "discard"): Promise<null> {
    const client = this.need();
    this.open(room);
    const sub = client.message(room, key);
    const message = await new Promise<NonNullable<ReturnType<typeof sub.get>>>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`message ${key} was not found in room ${room}`));
      }, 3000);
      const check = (): void => {
        const found = sub.get();
        if (found === undefined) return;
        clearTimeout(timer);
        off();
        resolve(found);
      };
      const off = sub.subscribe(check);
      check();
    });
    if (message.status !== "failed") throw new Error(`${action}: message ${key} is ${message.status}, not failed`);
    if (action === "retry") message.retry();
    else message.discard();
    return null;
  }

  // ── Queries ───────────────────────────────────────────────────────────────────────────────

  private source(query: QueryName, args: QueryArgs | undefined): Source {
    const client = this.need();
    switch (query) {
      case "inbox": {
        const archived = args?.["archived"];
        return project(client.inbox(typeof archived === "boolean" ? { archived } : undefined), inboxView);
      }
      case "messages": {
        const room = requireString(args, "room");
        this.open(room);
        return project(client.messages(room), messagesView);
      }
      case "message": {
        const room = requireString(args, "room");
        this.open(room);
        return project(client.message(room, requireString(args, "key")), (m) => (m === undefined ? null : messageView(m)));
      }
      case "connection":
        return project(client.connection, connectionView, 0);
      case "outbox":
        return pollOutbox(client);
    }
  }

  private async read(query: QueryName, args: QueryArgs | undefined): Promise<unknown> {
    if (query === "outbox") return (await this.need().inspect()).outbox;
    const source = this.source(query, args);
    // Subscribe, give the first read its settle time (or its first change), and answer with what is there.
    return waitForSource(source, () => true, SETTLE_MS + 5000, `a first value of ${query}`);
  }
}
