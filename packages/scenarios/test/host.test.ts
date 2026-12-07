import { beforeEach, describe, expect, it } from "vitest";
import type { RuntimeAdapter } from "@narada/core/adapter";
import { FAKE_SERVER_URL, FakeNaradaServer, RefusingSocket, fakeJwt } from "../src/fake-server.ts";
import { Host, NetworkSwitch, waitForSource } from "../src/host.ts";
import type { HostEnv } from "../src/host.ts";
import { nodeAdapter } from "../src/node-host.ts";
import type { StepRequest } from "../src/protocol.ts";

let stepNumber = 0;
const step = (action: StepRequest["action"], args: unknown = {}): StepRequest => ({ step: (stepNumber += 1), scenario: "unit", action, args });

describe("NetworkSwitch", () => {
  class StubSocket {
    static opened: StubSocket[] = [];
    onopen: ((ev?: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
    onerror: ((ev?: unknown) => void) | null = null;
    readyState = 1;
    sent: string[] = [];
    closed = false;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      StubSocket.opened.push(this);
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.closed = true;
    }
  }
  const adapter = (): RuntimeAdapter => ({
    ...nodeAdapter(),
    fetch: () => Promise.resolve(new Response("{}")),
    WebSocket: StubSocket as unknown as RuntimeAdapter["WebSocket"],
    upload: () => Promise.resolve({ status: 200 }),
  });

  it("passes everything through while online", async () => {
    const wrapped = new NetworkSwitch().wrap(adapter());
    expect(((await wrapped.fetch("https://chat.example.com/x")) as Response).status).toBe(200);
    expect(await wrapped.upload({ url: "https://files.example.com/u", headers: {} } as never, new Blob(["x"]), () => undefined, new AbortController().signal)).toEqual({ status: 200 });
    const socket = new wrapped.WebSocket("wss://chat.example.com/socket");
    expect(StubSocket.opened.at(-1)?.url).toBe("wss://chat.example.com/socket");
    socket.send("hello");
    expect(StubSocket.opened.at(-1)?.sent).toEqual(["hello"]);
  });

  it("rejects fetch and uploads, and fails new sockets at once, while offline", async () => {
    const net = new NetworkSwitch();
    const wrapped = net.wrap(adapter());
    net.setOnline(false);
    await expect(wrapped.fetch("https://chat.example.com/x")).rejects.toThrow("the network is off");
    await expect(wrapped.upload({ url: "https://files.example.com/u", headers: {} } as never, new Blob(["x"]), () => undefined, new AbortController().signal)).rejects.toThrow("the network is off");
    const before = StubSocket.opened.length;
    const socket = new wrapped.WebSocket("wss://chat.example.com/socket");
    const closed = new Promise<number>((resolve) => {
      socket.onclose = (ev) => resolve(ev.code);
    });
    expect(await closed).toBe(1006);
    expect(StubSocket.opened.length).toBe(before);
    expect(socket.readyState).toBe(3);
  });

  it("closes the open sockets with code 1006 when the network goes off, and works again after it is back", async () => {
    const net = new NetworkSwitch();
    const wrapped = net.wrap(adapter());
    const socket = new wrapped.WebSocket("wss://chat.example.com/socket");
    const codes: number[] = [];
    socket.onclose = (ev) => codes.push(ev.code);
    net.setOnline(false);
    expect(codes).toEqual([1006]);
    expect(StubSocket.opened.at(-1)?.closed).toBe(true);
    net.setOnline(true);
    expect(((await wrapped.fetch("https://chat.example.com/x")) as Response).status).toBe(200);
  });
});

describe("waitForSource", () => {
  const source = (initial: unknown, settleMs = 0) => {
    let value = initial;
    const listeners = new Set<() => void>();
    return {
      set(next: unknown): void {
        value = next;
        for (const cb of [...listeners]) cb();
      },
      source: {
        settleMs,
        read: () => value,
        subscribe(cb: () => void) {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
      },
      listeners,
    };
  };

  it("resolves at once with a value that already satisfies the predicate", async () => {
    const s = source(5);
    expect(await waitForSource(s.source, (v) => v === 5, 1000, "five")).toBe(5);
    expect(s.listeners.size).toBe(0);
  });

  it("resolves when the value changes to one that satisfies it", async () => {
    const s = source(1);
    const waiting = waitForSource(s.source, (v) => v === 3, 1000, "three");
    s.set(2);
    s.set(3);
    expect(await waiting).toBe(3);
    expect(s.listeners.size).toBe(0);
  });

  it("does not look at the first value before it settled, unless it changes", async () => {
    const s = source("loading", 60);
    let reads = 0;
    const waiting = waitForSource(s.source, (v) => (reads += 1) > 0 && v === "loading", 1000, "loading");
    expect(reads).toBe(0);
    expect(await waiting).toBe("loading");
    expect(reads).toBe(1);
  });

  it("rejects with the last value and what it waited for on a timeout", async () => {
    const s = source({ state: "connecting" });
    await expect(waitForSource(s.source, () => false, 50, "the connection until online")).rejects.toThrow(
      /timed out after 50 ms waiting for the connection until online; the last value was .*connecting/,
    );
    expect(s.listeners.size).toBe(0);
  });
});

describe("Host", () => {
  // Each test has its own user: the store is named after it and fake-indexeddb keeps stores for the whole run.
  let users = 0;
  let user = "user1";
  beforeEach(() => {
    user = `user${(users += 1)}`;
  });
  function newHost(server = new FakeNaradaServer(user)): { host: Host; server: FakeNaradaServer } {
    const env: HostEnv = {
      id: "a",
      kind: "unit",
      serverUrl: FAKE_SERVER_URL,
      tokenUrl: "https://token.example.com",
      newAdapter: () => ({ ...nodeAdapter(), fetch: server.fetch, WebSocket: RefusingSocket as unknown as RuntimeAdapter["WebSocket"] }),
      capabilities: { tabs: false, selfRestart: true },
      fetch: () => Promise.resolve(new Response(JSON.stringify({ token: fakeJwt(user) }), { status: 200 })),
    };
    return { host: new Host(env), server };
  }
  const ok = async (host: Host, action: StepRequest["action"], args: unknown = {}): Promise<unknown> => {
    const reply = await host.handle(step(action, args));
    expect(reply.error).toBeUndefined();
    expect(reply.ok).toBe(true);
    return reply.value;
  };

  it("refuses an action before a client exists, and says so in the reply", async () => {
    const { host } = newHost();
    const reply = await host.handle(step("start"));
    expect(reply).toMatchObject({ ok: false, error: "no client: send `create` first" });
    expect(await ok(host, "logs")).toEqual(expect.arrayContaining([expect.stringContaining("failed: no client")]));
  });

  it("refuses a second create, and a query it does not know", async () => {
    const { host } = newHost();
    await ok(host, "create", { user });
    expect((await host.handle(step("create", { user }))).error).toContain("a client exists already");
    expect((await host.handle(step("read", { query: "nope" }))).ok).toBe(false);
    await ok(host, "close");
  });

  it("starts a client, shows a queued send as pending, and reports the entry in the outbox", async () => {
    const { host } = newHost();
    await ok(host, "create", { user });
    await ok(host, "start");
    const { key } = (await ok(host, "send", { room: "room1", text: "message1" })) as { key: string };
    expect(key).toMatch(/^c:/);
    const messages = (await ok(host, "waitFor", { query: "messages", args: { room: "room1" }, until: "has_text", params: { text: "message1" }, timeoutMs: 5000 })) as { messages: { key: string; text: string }[] };
    expect(messages.messages.find((m) => m.text === "message1")?.key).toBe(key);
    const outbox = (await ok(host, "waitFor", { query: "outbox", until: "outbox_has", params: { kind: "send", status: "queued" }, timeoutMs: 5000 })) as { kind: string }[];
    expect(outbox[0]?.kind).toBe("send");
    await ok(host, "close");
  });

  it("turns a wait that never ends into an error that names the query and the predicate", async () => {
    const { host } = newHost();
    await ok(host, "create", { user });
    await ok(host, "start");
    const reply = await host.handle(step("waitFor", { query: "messages", args: { room: "room1" }, until: "has_text", params: { text: "message9" }, timeoutMs: 600 }));
    expect(reply.ok).toBe(false);
    expect(reply.error).toMatch(/timed out after 600 ms waiting for messages .*room1.* until has_text .*message9/);
    await ok(host, "close");
  });

  it("keeps the store when the client is closed, so a new client on it still has the queued send", async () => {
    const { host } = newHost();
    await ok(host, "create", { user });
    await ok(host, "start");
    await ok(host, "send", { room: "room1", text: "message1" });
    await ok(host, "waitFor", { query: "outbox", until: "outbox_has", params: { kind: "send", status: "queued" }, timeoutMs: 5000 });
    await ok(host, "restart", {});
    await ok(host, "start");
    const outbox = (await ok(host, "read", { query: "outbox" })) as { kind: string }[];
    expect(outbox.map((e) => e.kind)).toEqual(["send"]);
    await ok(host, "close");
  });

  it("answers a read of the connection with a view that has a state", async () => {
    const { host } = newHost();
    await ok(host, "create", { user });
    await ok(host, "start");
    const connection = (await ok(host, "read", { query: "connection" })) as { state: string };
    expect(typeof connection.state).toBe("string");
    await ok(host, "close");
  });
});
