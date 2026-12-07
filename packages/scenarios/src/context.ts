// What a scenario sees: a typed handle on each host, the peer, the proxy and the admin API, and
// a log that says what it did. Checks are written against this file only (checks/*, extra/*).
//
// Every call logs one line, with the elapsed time, so a failed scenario reads like a transcript in
// the CI log: what the scenario did, and (from the host's own log) what the client saw.

import type { AdminClient } from "../../../tools/server/admin.ts";
import type { ProxyControl, Rule } from "@narada/adapter-tests";
import { Peer } from "./peer.ts";
import { brief } from "./views.ts";
import type { InboxView, MessagesView, OutboxView } from "./views.ts";
import type { ActionArgs, AttachmentSpec, QueryArgs, QueryName, SchemaName } from "./protocol.ts";
import type { Runner, RunnerHost } from "./runner.ts";

/** What can only be done to a host from outside it: a page is reloaded or closed by the browser driver, not by itself. */
export interface HostController {
  /** Reloads the page of host `id`; resolves once it has loaded (the host says hello again by itself). */
  restart?(id: string): Promise<void>;
  /** Closes the page of host `id` (a closed tab). */
  close?(id: string): Promise<void>;
  /** Kills the page of host `id` without letting it clean up (Chromium: a crashed renderer; elsewhere a close). */
  crash?(id: string): Promise<void>;
  /** Makes the page report `document.visibilityState` hidden (or visible again). */
  setHidden?(id: string, hidden: boolean): Promise<void>;
  /** Blocks the page's main thread for `ms`, so it cannot answer anything (a frozen tab). */
  freeze?(id: string, ms: number): Promise<void>;
  /** Opens the page of host `id` (a new tab on the same store). */
  open?(id: string): Promise<void>;
}

export interface SeedFile {
  prefix: string;
  users: { alice: string; bob: string; carol: string; cold: string };
  rooms: { dm: string; group: string; coldRooms: string[] };
}

/** Everything a scenario run needs from outside. */
export interface ScenarioEnv {
  runner: Runner;
  proxy: ProxyControl;
  admin: AdminClient;
  /** The server itself; the peer and the admin calls use it, never the proxy. */
  serverUrl: string;
  /** A prefix for the subjects and room keys of this run (`scn-<8 hex>-`). */
  prefix: string;
  /** The hosts this run drives (`a`; `a`, `b`, `c` for tabs). */
  hostIds: string[];
  /** Whether two hosts can share a store and a leader lock. */
  tabs: boolean;
  controller?: HostController;
  /** The seed's users and rooms (the cold-start scenario needs the 1,000-room user). */
  seed?: () => SeedFile;
}

/** What a scenario needs from the host it runs on; one that lacks it is skipped, with the reason. */
export type Need = "tabs" | "restart";

export interface Scenario {
  /** `offline-send`: the name in the logs and the report. */
  name: string;
  title: string;
  needs: Need[];
  /** The scenario's own time limit. */
  timeoutMs: number;
  run(t: ScenarioContext): Promise<void>;
}

export interface World {
  alice: string;
  bob: string;
  carol: string;
  /** The direct room of alice and bob. */
  dm: string;
  /** The group of alice (admin), bob and carol. */
  group: string;
}

export interface WaitOptions {
  args?: QueryArgs;
  params?: Record<string, unknown>;
  timeoutMs?: number;
}

const DEFAULT_WAIT_MS = 20_000;

/** A scenario's handle on one host. */
export class HostHandle {
  readonly id: string;
  private conn: RunnerHost;
  private readonly t: ScenarioContext;
  private user: string | undefined;
  private schema: SchemaName = "v1";
  private online = true;
  gone = false;

  constructor(t: ScenarioContext, conn: RunnerHost) {
    this.t = t;
    this.conn = conn;
    this.id = conn.id;
  }

  private call<A extends keyof ActionArgs>(action: A, args: ActionArgs[A], label: string, timeoutMs?: number): Promise<unknown> {
    this.t.log(`${this.id}: ${label}`);
    return this.conn.request(this.t.name, action, args, timeoutMs);
  }

  async create(user: string, schema: SchemaName = "v1"): Promise<void> {
    await this.call("create", { user, schema }, `create a client for ${user} (store ${schema})`);
    this.user = user;
    this.schema = schema;
  }
  async start(): Promise<void> {
    await this.call("start", {}, "start");
  }
  async stop(): Promise<void> {
    await this.call("stop", {}, "stop");
  }
  async close(): Promise<void> {
    await this.call("close", {}, "close the client");
  }

  /**
   * Disposes the client and creates a new one on the same store, as a restart of the app does. The
   * new client is not started. The host's network state survives (an app that restarts offline is still offline).
   */
  async restart(schema?: SchemaName): Promise<void> {
    const next = schema ?? this.schema;
    if (this.conn.info.capabilities.selfRestart) {
      await this.call("restart", { schema: next }, `restart (store ${next})`);
      this.schema = next;
      await this.reapplyNetwork();
      return;
    }
    const controller = this.t.env.controller;
    const user = this.user;
    if (controller?.restart === undefined || user === undefined) throw new Error(`host ${this.id} cannot restart: no controller, or no client was created`);
    this.t.log(`${this.id}: restart through the controller (page reload)`);
    const before = this.conn;
    await controller.restart(this.id);
    this.conn = await this.t.env.runner.waitForHost(this.id, 30_000, before);
    await this.create(user, next);
    await this.reapplyNetwork();
  }

  private async reapplyNetwork(): Promise<void> {
    if (!this.online) await this.call("network", { online: false }, "network off (kept across the restart)");
  }

  async send(room: string, text: string, attachments?: AttachmentSpec[]): Promise<string> {
    const { key } = (await this.call("send", { room, text, ...(attachments === undefined ? {} : { attachments }) }, `send "${text}" to ${room}`)) as { key: string };
    this.t.log(`${this.id}: the send is ${key}`);
    return key;
  }
  async edit(room: string, key: string, text: string): Promise<void> {
    await this.call("edit", { room, key, text }, `edit ${key} to "${text}"`);
  }
  async remove(room: string, key: string): Promise<void> {
    await this.call("remove", { room, key }, `delete ${key}`);
  }
  async react(room: string, key: string, emoji: string, on = true): Promise<void> {
    await this.call("react", { room, key, emoji, on }, `${on ? "add" : "remove"} reaction ${emoji} on ${key}`);
  }
  async retry(room: string, key: string): Promise<void> {
    await this.call("retry", { room, key }, `retry ${key}`);
  }
  async discard(room: string, key: string): Promise<void> {
    await this.call("discard", { room, key }, `discard ${key}`);
  }
  async markRead(room: string): Promise<void> {
    await this.call("markRead", { room }, `mark ${room} read`);
  }
  async loadOlder(room: string): Promise<void> {
    await this.call("loadOlder", { room }, `load older messages of ${room}`);
  }

  async network(online: boolean): Promise<void> {
    await this.call("network", { online }, `network ${online ? "on" : "off"}`);
    this.online = online;
  }

  async read<T = unknown>(query: QueryName, args?: QueryArgs): Promise<T> {
    const value = await this.call("read", { query, ...(args === undefined ? {} : { args }) }, `read ${query} ${brief(args ?? {}, 100)}`);
    return value as T;
  }
  messages(room: string): Promise<MessagesView> {
    return this.read<MessagesView>("messages", { room });
  }
  inbox(): Promise<InboxView> {
    return this.read<InboxView>("inbox");
  }
  outbox(): Promise<OutboxView> {
    return this.read<OutboxView>("outbox");
  }

  async waitFor<T = unknown>(query: QueryName, until: string, options: WaitOptions = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_WAIT_MS;
    const label = `wait for ${query} ${brief(options.args ?? {}, 100)} until ${until} ${brief(options.params ?? {}, 160)}`;
    const value = await this.call(
      "waitFor",
      { query, ...(options.args === undefined ? {} : { args: options.args }), until, ...(options.params === undefined ? {} : { params: options.params }), timeoutMs },
      label,
      timeoutMs + 10_000,
    );
    return value as T;
  }

  async inspect(): Promise<unknown> {
    return this.call("inspect", {}, "inspect");
  }

  /** The host's own log lines (empty when the host is gone). */
  async logs(): Promise<string[]> {
    if (this.gone || this.conn.closed) return [];
    return (await this.conn.request(this.t.name, "logs", {}, 10_000)) as string[];
  }
}

export class ScenarioContext {
  readonly name: string;
  readonly env: ScenarioEnv;
  readonly lines: string[] = [];
  private readonly started = Date.now();
  private readonly handles = new Map<string, HostHandle>();
  private readonly peers = new Map<string, Peer>();
  private readonly cleanups: (() => Promise<void>)[] = [];
  private worlds = 0;

  constructor(name: string, env: ScenarioEnv) {
    this.name = name;
    this.env = env;
  }

  get proxy(): ProxyControl {
    return this.env.proxy;
  }

  log(message: string): void {
    const line = `[${this.name}] +${((Date.now() - this.started) / 1000).toFixed(1)}s ${message}`;
    this.lines.push(line);
    console.log(line);
  }

  /** Runs `fn` when the scenario ends, passed or not (rules are cleared and hosts closed by the runner itself). */
  onEnd(fn: () => Promise<void>): void {
    this.cleanups.push(fn);
  }

  async finish(): Promise<void> {
    for (const fn of this.cleanups.reverse()) {
      try {
        await fn();
      } catch (error) {
        this.log(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      await this.env.proxy.clear();
    } catch (error) {
      this.log(`could not clear the proxy rules: ${error instanceof Error ? error.message : String(error)}`);
    }
    for (const handle of this.handles.values()) {
      if (handle.gone) continue;
      try {
        await handle.network(true);
        await handle.close();
      } catch {
        // the host is gone or has no client
      }
    }
  }

  /** The host `id` (default `a`), waiting for it to connect. */
  async host(id = "a"): Promise<HostHandle> {
    const known = this.handles.get(id);
    if (known !== undefined) return known;
    const conn = await this.env.runner.waitForHost(id, 30_000);
    const handle = new HostHandle(this, conn);
    this.handles.set(id, handle);
    return handle;
  }

  /**
   * Kills a tab through the controller: a crash where the controller has one, a close where it does
   * not. The methods are called on the controller: a browser driver keeps its state in `this`.
   */
  async crashTab(id: string): Promise<void> {
    const controller = this.env.controller;
    if (controller?.close === undefined) throw new Error("this scenario needs a controller that can close a tab");
    this.log(`${id}: ${controller.crash === undefined ? "close" : "crash"} the tab through the controller`);
    if (controller.crash === undefined) await controller.close(id);
    else await controller.crash(id);
  }

  /** Marks a host as closed from outside (a closed or crashed tab). */
  forget(handle: HostHandle): void {
    handle.gone = true;
  }

  /** A client of the REST API as `subject` (a member of a room, or a second device of a user). */
  peer(subject: string): Peer {
    let peer = this.peers.get(subject);
    if (peer === undefined) {
      peer = new Peer({
        serverUrl: this.env.serverUrl,
        subject,
        token: async (s) => (await this.env.admin.mintToken(s)).token,
        log: (line) => {
          this.log(line);
        },
      });
      this.peers.set(subject, peer);
    }
    return peer;
  }

  /** Fresh users and two rooms (a direct room and a group), so no scenario meets another's data. */
  async world(label: string): Promise<World> {
    this.worlds += 1;
    const tag = `${this.env.prefix}${label}${this.worlds > 1 ? `-${this.worlds}` : ""}`;
    const users = { alice: `${tag}-alice`, bob: `${tag}-bob`, carol: `${tag}-carol` };
    const dm = await this.env.admin.upsertRoom(`${tag}-dm`, { kind: "direct", members: [{ subject: users.alice }, { subject: users.bob }] });
    const group = await this.env.admin.upsertRoom(`${tag}-group`, {
      kind: "group",
      name: `Group ${label}`,
      members: [{ subject: users.alice, role: "admin" }, { subject: users.bob }, { subject: users.carol }],
    });
    this.log(`world ${tag}: users ${Object.values(users).join(", ")}; direct room ${dm.id}; group ${group.id}`);
    return { ...users, dm: dm.id, group: group.id };
  }

  /**
   * Creates the client for `user` on `host`, starts it, waits until it is online, and checks that its
   * socket went through the test proxy (the proxy counts upgrades; a server whose `socket_url` does not point at the
   * proxy would make every rule a no-op).
   */
  async startOnline(host: HostHandle, user: string, schema: SchemaName = "v1"): Promise<void> {
    const before = (await this.proxy.stats()).upgrades;
    await host.create(user, schema);
    await host.start();
    await host.waitFor("connection", "online", { timeoutMs: 40_000 });
    await this.expectViaProxy(before);
  }

  async expectViaProxy(before: number): Promise<void> {
    const after = (await this.proxy.stats()).upgrades;
    this.log(`proxy upgrades: ${before} -> ${after}`);
    if (after <= before) {
      throw new Error(`the client's socket did not pass through the test proxy (upgrades stayed at ${after}); the server's NARADA_PUBLIC_URL must point at the proxy`);
    }
  }

  async rule(rule: Rule): Promise<string> {
    const id = await this.proxy.add(rule);
    this.log(`proxy rule ${id}: ${brief(rule, 200)}`);
    return id;
  }

  async removeRule(id: string): Promise<void> {
    await this.proxy.remove(id);
    this.log(`proxy rule ${id} removed`);
  }

  /** A rule that answers the next request of `method` and `path` with the server's error body for `code`. */
  failNext(method: string, path: string, status: number, code: string): Promise<string> {
    return this.rule({
      type: "respond",
      match: { method, path },
      status,
      body: { error: { code, message: "Injected by the scenario.", status, details: {} } },
    });
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** Throws with the message when `condition` is false. */
  expect(condition: boolean, message: string): void {
    if (!condition) throw new Error(`expected: ${message}`);
  }

  expectEqual(actual: unknown, expected: unknown, what: string): void {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`expected ${what} to be ${brief(expected, 400)} but it is ${brief(actual, 400)}`);
    }
  }

  /** Calls `read` until `ok` accepts its value; fails with the last value. */
  async eventually<T>(what: string, read: () => Promise<T>, ok: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
    const end = Date.now() + timeoutMs;
    let last: T | undefined;
    for (;;) {
      last = await read();
      if (ok(last)) {
        this.log(`${what}: ${brief(last, 300)}`);
        return last;
      }
      if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}; the last value was ${brief(last, 600)}`);
      await this.sleep(250);
    }
  }
}
