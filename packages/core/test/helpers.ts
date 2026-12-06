// Test doubles for the client shell: a fake fetch with routes, a runtime adapter over the memory
// store, manual timers and a log collector. No network, no real timers.

import { vi } from "vitest";
import type { Mock } from "vitest";
import type { RuntimeAdapter, TabMessage, WebSocketLike } from "../src/adapter";
import type { Codec } from "../src/codec";
import type { ClientInternals, ClientOptions, Service } from "../src/client";
import { createClientWith } from "../src/client";
import type { Client } from "../src/client";
import type { Timers } from "../src/http";
import { LiveBus } from "../src/live/bus";
import type { LogLevel } from "../src/log";
import { storageKey } from "../src/storage-key";
import { deleteMemoryStore, openMemoryStore, probeMemoryStore } from "../src/store/memory";
import { STORE_SCHEMA } from "../src/store/schema";
import type { Row, Store } from "../src/store/types";
import { TabHub } from "./tabs";

export const SERVER = "https://chat.example.com";
export const USER_ID = "00000000-0000-4000-8000-000000000001";
export const DEVICE_ID = "00000000-0000-4000-8000-0000000000d1";

let counter = 0;
/** A user name no other test uses, so the memory stores of two tests never meet. */
export function uniqueUser(): string {
  counter += 1;
  return `user-${counter}`;
}

// ── Tokens ────────────────────────────────────────────────────────────────────────────────────

const b64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

/** An unsigned JWT with the given claims. */
export function jwt(sub: string, claims: Record<string, unknown> = {}): string {
  return `${b64url('{"alg":"none","typ":"JWT"}')}.${b64url(JSON.stringify({ sub, ...claims }))}.c2lnbmF0dXJl`;
}

// ── Fake fetch ────────────────────────────────────────────────────────────────────────────────

export interface Call {
  method: string;
  /** The path after `/api/v1`, with the query. */
  path: string;
  headers: Headers;
  body: unknown;
}

export type Handler = (call: Call) => Response | Promise<Response>;

export function reply(status: number, body?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: typeof body === "string" ? headers : { "content-type": "application/json", ...headers },
  });
}

export function ok(data: unknown, headers: Record<string, string> = {}): Response {
  return reply(200, { data }, headers);
}

export function failure(
  status: number,
  code: string,
  details: unknown = {},
  headers: Record<string, string> = {},
): Response {
  return reply(status, { error: { code, message: `fixed message for ${code}`, status, details } }, headers);
}

/** Never answers (until the call is aborted). */
export const hang: Handler = () => new Promise<Response>(() => undefined);

export class FakeServer {
  readonly calls: Call[] = [];
  private readonly handlers = new Map<string, Handler>();
  private readonly queues = new Map<string, Handler[]>();

  on(route: string, handler: Handler): void {
    this.handlers.set(route, handler);
  }

  /** One-shot replies for a route, used before its handler. Each is a Response or a Handler. */
  queue(route: string, ...replies: (Response | Handler)[]): void {
    const list = this.queues.get(route) ?? [];
    list.push(...replies.map((r): Handler => (typeof r === "function" ? r : () => r.clone())));
    this.queues.set(route, list);
  }

  count(route: string): number {
    return this.calls.filter((c) => `${c.method} ${c.path.split("?")[0]}` === route).length;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const prefix = `${SERVER}/api/v1`;
    if (!url.startsWith(prefix)) throw new TypeError(`unexpected URL ${url}`);
    const path = url.slice(prefix.length);
    const method = init?.method ?? "GET";
    const rawBody = init?.body;
    const call: Call = {
      method,
      path,
      headers: new Headers(init?.headers),
      body: typeof rawBody === "string" ? JSON.parse(rawBody) : undefined,
    };
    this.calls.push(call);
    const route = `${method} ${path.split("?")[0]}`;
    const queued = this.queues.get(route)?.shift();
    const handler = queued ?? this.handlers.get(route);
    if (handler === undefined) return failure(404, "not_found");
    const pending = Promise.resolve(handler(call));
    const signal = init?.signal;
    if (signal === undefined || signal === null) return pending;
    return Promise.race([
      pending,
      new Promise<Response>((_, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      }),
    ]);
  };
}

// ── Timers ────────────────────────────────────────────────────────────────────────────────────

export class ManualTimers implements Timers {
  readonly pending = new Map<number, { fn: () => void; ms: number }>();
  private nextId = 1;

  setTimeout(fn: () => void, ms: number): number {
    const id = this.nextId++;
    this.pending.set(id, { fn, ms });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** The delays of the timers that are waiting, oldest first. */
  get delays(): number[] {
    return [...this.pending.values()].map((t) => t.ms);
  }

  /** Fires the oldest waiting timer that has `ms` as its delay (any timer when `ms` is omitted). */
  fire(ms?: number): void {
    for (const [id, timer] of this.pending) {
      if (ms === undefined || timer.ms === ms) {
        this.pending.delete(id);
        timer.fn();
        return;
      }
    }
    throw new Error(`no timer waiting${ms === undefined ? "" : ` with delay ${ms}`}; waiting: [${this.delays.join(", ")}]`);
  }
}

/** Lets every promise chain that is not waiting for a timer or a server finish. */
export async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

// ── Adapter ───────────────────────────────────────────────────────────────────────────────────

export interface TestAdapter extends RuntimeAdapter {
  posted: TabMessage[];
  mediaCleared: number;
  clock: { now: number };
}

class NoSocket {
  constructor() {
    throw new Error("no socket in these tests");
  }
}

export function makeAdapter(server: FakeServer, over: Partial<RuntimeAdapter> = {}): TestAdapter {
  let uuids = 0;
  const tabs = new TabHub().tab();
  const clock = { now: 1_700_000_000_000 };
  const adapter: TestAdapter = {
    name: "web",
    platform: "web",
    fetch: server.fetch,
    WebSocket: NoSocket as unknown as WebSocketLike,
    openStore: openMemoryStore,
    probeStore: probeMemoryStore,
    deleteStore: deleteMemoryStore,
    randomUUID: () => `00000000-0000-4000-8000-${String(++uuids).padStart(12, "0")}`,
    appState: { get: () => "active", subscribe: () => () => undefined },
    tabs,
    files: {
      keep: () => Promise.reject(new Error("unused")),
      open: () => Promise.reject(new Error("unused")),
      hash: () => Promise.reject(new Error("unused")),
      remove: () => Promise.reject(new Error("unused")),
    },
    upload: () => Promise.reject(new Error("unused")),
    clearMediaCache: () => {
      adapter.mediaCleared += 1;
      return Promise.resolve();
    },
    now: () => clock.now,
    ...over,
    posted: tabs.posted,
    mediaCleared: 0,
    clock,
  };
  return adapter;
}

// ── A whole client ────────────────────────────────────────────────────────────────────────────

export function serverInfo(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    api_version: 1,
    protocol_versions: [2],
    feature_level: 5,
    server_version: "test",
    features: { attachments: { enabled: true } },
    limits: {
      upload_max_bytes: 1000,
      upload_allowed_types: ["*"],
      message_body_max: 4000,
      message_custom_max_bytes: 1000,
      http_body_max_bytes: 100000,
      max_room_members: 50,
      presence_query_max_user_ids: 100,
      history_limit_max: 100,
      socket_max_frame_bytes: 65536,
      socket_max_channels: 100,
      rate_limits: { send: 60, reaction: 60, upload: 60, typing: 60, read: 60, write: 60, sync: 60, socket_ticket: 60, receipt: 60, presence: 60 },
    },
    ...over,
  };
}

export interface LogLine {
  level: LogLevel;
  namespace: string;
  message: string;
  fields: unknown;
}

export interface Setup {
  client: Client;
  server: FakeServer;
  adapter: TestAdapter;
  timers: ManualTimers;
  /** The client's change bus (a new one per client). */
  bus: LiveBus;
  logs: LogLine[];
  user: string;
  key: string;
  getToken: Mock<ClientOptions["getToken"]>;
  /** A second connection to the client's memory store, for seeding and for reading `meta`. */
  openStore(): Promise<Store>;
}

export function setup(
  opts: {
    user?: string;
    /** The services, or a function of the client's bus (live queries need it). */
    services?: Service[] | ((bus: LiveBus) => Service[]);
    random?: () => number;
    getToken?: ClientOptions["getToken"];
    adapter?: Partial<RuntimeAdapter>;
    routes?: boolean;
    codec?: Codec;
  } = {},
): Setup {
  const user = opts.user ?? uniqueUser();
  const server = new FakeServer();
  if (opts.routes !== false) {
    server.on("GET /server", () => ok(serverInfo()));
    server.on("PUT /devices/current", () => ok({ id: DEVICE_ID, installation_id: "x", platform: "web", active: true }));
    server.on("POST /socket-ticket", () =>
      ok({
        ticket: "ticket-1",
        expires_at: "2030-01-01T00:00:00Z",
        device_id: DEVICE_ID,
        socket_url: "wss://chat.example.com/socket",
        user_id: USER_ID,
        subject: user,
      }),
    );
    server.on("DELETE /devices/current", () => reply(204));
  }
  const adapter = makeAdapter(server, opts.adapter);
  const bus = new LiveBus(adapter);
  const timers = new ManualTimers();
  const logs: LogLine[] = [];
  const getToken = vi.fn<ClientOptions["getToken"]>(opts.getToken ?? (async () => jwt(user)));
  const internals: ClientInternals = {
    timers,
    random: opts.random ?? (() => 0.5),
    // The client shell tests run without a Connection (their adapter has no socket).
    services: typeof opts.services === "function" ? opts.services(bus) : (opts.services ?? []),
    bus,
  };
  const client = createClientWith(
    {
      serverUrl: SERVER,
      user,
      getToken,
      adapter,
      ...(opts.codec === undefined ? {} : { codec: opts.codec }),
      logLevel: "debug",
      logger: (level, namespace, message, fields) => {
        logs.push({ level, namespace, message, fields });
      },
    },
    internals,
  );
  const key = storageKey(SERVER, user);
  return { client, server, adapter, timers, bus, logs, user, key, getToken, openStore: () => openMemoryStore(key, STORE_SCHEMA) };
}

/** Puts rows into a table of the client's memory store before it starts. */
export async function seed(s: Setup, table: string, rows: Row[]): Promise<void> {
  const store = await s.openStore();
  await store.write([table], async (tx) => {
    for (const row of rows) await tx.put(table, row);
  });
  await store.close();
}

export function outboxRow(op_id: string, status: string): Row {
  return {
    op_id,
    room_id: "room-1",
    kind: "send",
    status,
    depends_on: [],
    payload: { body: "queued text" },
    attempts: 0,
    server_failures: 0,
    next_attempt_at: 0,
    created_at: 1,
  };
}

export async function metaOf(s: Setup): Promise<Record<string, unknown>> {
  const store = await s.openStore();
  const rows = await store.read(["meta"], (tx) => tx.getAll("meta", null));
  await store.close();
  return Object.fromEntries(rows.map((r) => [String(r["name"]), r["value"]]));
}
