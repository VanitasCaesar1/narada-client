// The runner's transport (design, Testing → "Hosts" and Group 12). It listens on port 7357 for
//   - HTTP: `GET /token?subject=` (what every host's `getToken` calls; the admin key stays here) and
//     `GET /health`;
//   - WebSocket: hosts connect to `/host`, say hello, and then answer the runner's steps one at a time.
//
// `Runner` is the listener and the registry of connected hosts; `RunnerHost` is one connection. The
// scenarios (context.ts) drive hosts through them. The same `RunnerHost` serves a Node host, a
// browser page and (later) a native app: they differ only in who connects.

import http from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";
import type { RawData, WebSocket } from "ws";
import { handleTokenRequest } from "./node-deps.ts";
import type { TokenResult } from "./node-deps.ts";
import { parseHello, parseStepReply } from "./protocol.ts";
import type { ActionArgs, ActionName, ActionValues, HostCapabilities } from "./protocol.ts";

export const RUNNER_PORT = 7357;
const DEFAULT_STEP_TIMEOUT_MS = 30_000;

/** What a host is, as its hello said. */
export interface HostInfo {
  id: string;
  kind: string;
  capabilities: HostCapabilities;
}

/** The connection of one host. A step is one request, answered once; steps of one host run one at a time. */
export class RunnerHost {
  readonly info: HostInfo;
  closed = false;
  private readonly socket: WebSocket;
  private readonly nextStep: () => number;
  private pending: { step: number; action: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(info: HostInfo, socket: WebSocket, nextStep: () => number) {
    this.info = info;
    this.socket = socket;
    this.nextStep = nextStep;
    socket.on("message", (data: RawData) => {
      this.onMessage(data.toString());
    });
    socket.on("close", () => {
      this.onClose();
    });
    socket.on("error", () => {
      // The close event follows and settles the pending step.
    });
  }

  get id(): string {
    return this.info.id;
  }

  /** Sends a step and resolves with the host's value; rejects with the host's error text. */
  request<A extends ActionName>(scenario: string, action: A, args: ActionArgs[A], timeoutMs = DEFAULT_STEP_TIMEOUT_MS): Promise<ActionValues[A]> {
    const run = (): Promise<ActionValues[A]> =>
      new Promise<ActionValues[A]>((resolve, reject) => {
        if (this.closed) {
          reject(new Error(`host ${this.id} is not connected (step ${action})`));
          return;
        }
        const step = this.nextStep();
        const timer = setTimeout(() => {
          this.pending = undefined;
          reject(new Error(`host ${this.id} did not answer step ${step} (${action}) in ${timeoutMs} ms`));
        }, timeoutMs);
        this.pending = { step, action, resolve: resolve as (value: unknown) => void, reject, timer };
        this.socket.send(JSON.stringify({ step, scenario, action, args }));
      });
    const result = this.queue.then(run, run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private onMessage(text: string): void {
    const pending = this.pending;
    let reply;
    try {
      reply = parseStepReply(text);
    } catch {
      return; // not a reply
    }
    if (pending === undefined || reply.step !== pending.step) return; // a late answer to a step that timed out
    clearTimeout(pending.timer);
    this.pending = undefined;
    if (reply.ok) pending.resolve(reply.value ?? null);
    else pending.reject(new Error(`host ${this.id}, ${pending.action}: ${reply.error ?? "failed"}`));
  }

  private onClose(): void {
    this.closed = true;
    const pending = this.pending;
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.pending = undefined;
    pending.reject(new Error(`host ${this.id} disconnected during step ${pending.step} (${pending.action})`));
  }

  /** Hangs up (the end of a run). */
  disconnect(): void {
    this.socket.close();
  }
}

export interface RunnerOptions {
  /** 0 picks a free port (the unit tests). Default 7357. */
  port?: number;
  /** Default 127.0.0.1: the token route mints a token for any subject, so it stays on the loopback address. */
  host?: string;
  /** Mints the token of `GET /token`. */
  mint: (subject: string) => Promise<TokenResult>;
  log?: (line: string) => void;
}

export class Runner {
  readonly port: number;
  private readonly server: Server;
  private readonly sockets: WebSocketServer;
  private readonly hosts = new Map<string, RunnerHost>();
  private readonly waiters = new Set<() => void>();
  private readonly log: (line: string) => void;
  private step = 0;

  private constructor(server: Server, sockets: WebSocketServer, port: number, log: (line: string) => void) {
    this.server = server;
    this.sockets = sockets;
    this.port = port;
    this.log = log;
  }

  static async start(options: RunnerOptions): Promise<Runner> {
    const log = options.log ?? (() => undefined);
    const server = http.createServer((req, res) => {
      void route(req, res, options.mint);
    });
    const sockets = new WebSocketServer({ noServer: true });
    const bind = options.host ?? "127.0.0.1";
    const port = await new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? RUNNER_PORT, bind, () => {
        server.off("error", reject);
        resolve((server.address() as AddressInfo).port);
      });
    });
    const runner = new Runner(server, sockets, port, log);
    server.on("upgrade", (req, socket, head) => {
      const path = (req.url ?? "").split("?")[0];
      if (path !== "/host") {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(req, socket, head, (ws) => {
        runner.accept(ws);
      });
    });
    return runner;
  }

  /** `http://127.0.0.1:<port>`: the token route. */
  get httpUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** `ws://127.0.0.1:<port>/host`: where hosts connect. */
  get hostUrl(): string {
    return `ws://127.0.0.1:${this.port}/host`;
  }

  private accept(ws: WebSocket): void {
    const timer = setTimeout(() => ws.close(), 10_000); // a connection that never says hello
    ws.once("message", (data: RawData) => {
      clearTimeout(timer);
      let hello;
      try {
        hello = parseHello(data.toString()).hello;
      } catch (error) {
        this.log(`runner: refused a host: ${error instanceof Error ? error.message : String(error)}`);
        ws.close();
        return;
      }
      const host = new RunnerHost({ id: hello.id, kind: hello.kind, capabilities: hello.capabilities }, ws, () => (this.step += 1));
      const previous = this.hosts.get(hello.id);
      if (previous !== undefined && !previous.closed) previous.disconnect();
      this.hosts.set(hello.id, host);
      this.log(`runner: host ${hello.id} (${hello.kind}) connected`);
      ws.on("close", () => {
        this.log(`runner: host ${hello.id} disconnected`);
        for (const wake of [...this.waiters]) wake();
      });
      for (const wake of [...this.waiters]) wake();
    });
  }

  /** The connected host named `id`, if any. */
  host(id: string): RunnerHost | undefined {
    const host = this.hosts.get(id);
    return host !== undefined && !host.closed ? host : undefined;
  }

  /** The ids of the hosts that are connected now. */
  connected(): string[] {
    return [...this.hosts.values()].filter((h) => !h.closed).map((h) => h.id);
  }

  /** Waits for a host named `id` to be connected; `not` excludes a connection that is being replaced (a restart). */
  waitForHost(id: string, timeoutMs: number, not?: RunnerHost): Promise<RunnerHost> {
    return new Promise((resolve, reject) => {
      const check = (): boolean => {
        const host = this.host(id);
        if (host === undefined || host === not) return false;
        cleanup();
        resolve(host);
        return true;
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`host "${id}" did not connect to the runner within ${timeoutMs} ms (connected: ${this.connected().join(", ") || "none"})`));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        this.waiters.delete(check);
      };
      if (!check()) this.waiters.add(check);
    });
  }

  async close(): Promise<void> {
    for (const host of this.hosts.values()) host.disconnect();
    for (const client of this.sockets.clients) client.terminate();
    await new Promise<void>((resolve) => {
      this.sockets.close(() => {
        resolve();
      });
    });
    await new Promise<void>((resolve) => {
      this.server.close(() => {
        resolve();
      });
      this.server.closeAllConnections();
    });
  }
}

async function route(req: IncomingMessage, res: ServerResponse, mint: RunnerOptions["mint"]): Promise<void> {
  if (await handleTokenRequest(req, res, mint)) return;
  const path = (req.url ?? "/").split("?")[0];
  if (path === "/health") {
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" }).end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
}
