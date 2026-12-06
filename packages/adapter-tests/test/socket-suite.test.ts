import { describe, expect, it } from "vitest";
import type { CloseEventLike, WebSocketConnection, WebSocketLike } from "@narada/core/adapter";
import { SOCKET_SUITE_TESTS, socketSuite } from "../src/index";
import type { ProxyControl, Rule } from "../src/index";
import { plainRunner } from "../src/plain";

// The real run needs the server and the test proxy (Group 6's integration job). Here the suite
// runs against an in-memory stand-in for both, which checks the suite's own logic: that it
// registers the expected tests, that a conforming adapter passes, and that each rule it states
// fails an adapter that breaks it.

const TICKET = "SFMyNTY.good.ticket";
const MAX_FRAME = 1000;

interface Behavior {
  /** Deliver binary frames to the core instead of dropping them. */
  deliverBinary?: boolean;
  /** Report 1005 for every close, like an adapter that cannot see the code. */
  hideCloseCode?: boolean;
  /** Ignore `protocols`, so the ticket never reaches the server. */
  dropProtocols?: boolean;
}

function world(behavior: Behavior = {}): { WebSocket: WebSocketLike; proxy: ProxyControl; rules: Rule[] } {
  const sockets = new Set<Socket>();
  const rules: Rule[] = [];

  class Socket implements WebSocketConnection {
    onopen: WebSocketConnection["onopen"] = null;
    onmessage: WebSocketConnection["onmessage"] = null;
    onclose: WebSocketConnection["onclose"] = null;
    onerror: WebSocketConnection["onerror"] = null;
    binaryType = "";
    readyState = 0;

    constructor(_url: string, protocols?: string | string[]) {
      const list = behavior.dropProtocols === true || protocols === undefined ? [] : [protocols].flat();
      const accepted = list[1] === `base64url.bearer.phx.${btoa(TICKET).replace(/=/g, "")}`;
      queueMicrotask(() => {
        if (!accepted) {
          this.readyState = 3;
          this.onerror?.({});
          this.finish(1006, false);
          return;
        }
        sockets.add(this);
        this.readyState = 1;
        this.onopen?.();
      });
    }

    private finish(code: number, wasClean: boolean): void {
      this.readyState = 3;
      sockets.delete(this);
      const event: CloseEventLike = { code: behavior.hideCloseCode === true ? 1005 : code, reason: "", wasClean };
      this.onclose?.(event);
    }

    send(data: string): void {
      if (data.length > MAX_FRAME) {
        queueMicrotask(() => {
          this.finish(1009, true);
        });
        return;
      }
      const [joinRef, ref, topic, event] = JSON.parse(data) as [null, string, string, string];
      if (event === "heartbeat") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify([joinRef, ref, topic, "phx_reply", { status: "ok", response: {} }]) }));
      }
    }

    close(code?: number): void {
      queueMicrotask(() => {
        this.finish(code ?? 1005, true);
      });
    }

    serverCut(code: number | undefined): void {
      this.finish(code ?? 1006, code !== undefined);
    }

    inject(): void {
      if (behavior.deliverBinary === true) this.onmessage?.({ data: new ArrayBuffer(4) });
    }
  }

  let nextId = 1;
  const proxy: ProxyControl = {
    add(rule) {
      rules.push(rule);
      if (rule.type === "cut") for (const socket of [...sockets]) socket.serverCut(rule.code);
      if (rule.type === "inject_binary") for (const socket of sockets) socket.inject();
      return Promise.resolve(`rule-${nextId++}`);
    },
    remove: () => Promise.resolve(),
    clear: () => {
      rules.length = 0;
      return Promise.resolve();
    },
    stats: () => Promise.resolve({ upgrades: sockets.size }),
  };
  return { WebSocket: Socket, proxy, rules };
}

async function run(behavior?: Behavior): Promise<Map<string, string | undefined>> {
  const w = world(behavior);
  const runner = plainRunner();
  socketSuite(runner.host, {
    WebSocket: w.WebSocket,
    proxy: w.proxy,
    getTicket: () => Promise.resolve({ ticket: TICKET, socket_url: "ws://fake.example.com/socket" }),
    maxFrameBytes: MAX_FRAME - 100,
  });
  const results = await runner.run();
  return new Map(results.map((r) => [r.name, r.ok ? undefined : (r.error ?? "failed")]));
}

const [accepted, clean, abnormal, tooBig, ordered, binary] = SOCKET_SUITE_TESTS;

describe("socketSuite", () => {
  it("registers the tests the design lists, in order", async () => {
    const names: string[] = [];
    socketSuite(
      {
        test(name) {
          names.push(name);
        },
      },
      { WebSocket: world().WebSocket, proxy: world().proxy, getTicket: () => Promise.reject(new Error("unused")) },
    );
    expect(names).toEqual([...SOCKET_SUITE_TESTS]);
    expect(names).toHaveLength(6);
    expect(names.join("\n")).toMatch(/ticket[\s\S]*1000[\s\S]*1006[\s\S]*1009[\s\S]*order[\s\S]*binary/);
  });

  it("a conforming adapter passes every test", async () => {
    const results = await run();
    expect([...results.values()]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it("an adapter that does not pass protocols fails the ticket test (and so every test that opens a socket)", async () => {
    const results = await run({ dropProtocols: true });
    expect(results.get(accepted as string)).toBeDefined();
  });

  it("an adapter that hides the close code fails the 1000, 1006 and 1009 tests", async () => {
    const results = await run({ hideCloseCode: true });
    for (const name of [clean, abnormal, tooBig]) expect(results.get(name as string), name).toMatch(/close code/);
    expect(results.get(ordered as string)).toBeUndefined();
  });

  it("an adapter that delivers binary frames fails the binary test only", async () => {
    const results = await run({ deliverBinary: true });
    expect(results.get(binary as string)).toMatch(/binary frame/);
    expect([...results].filter(([, error]) => error !== undefined).map(([name]) => name)).toEqual([binary]);
  });
});
