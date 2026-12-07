import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createProxyControl } from "../src/control.ts";
import { startProxy } from "../src/proxy.ts";
import type { RunningProxy } from "../src/proxy.ts";
import { INJECTED_BINARY } from "../src/ws.ts";
import { startFakeUpstream } from "./fake-upstream.ts";
import type { FakeUpstream } from "./fake-upstream.ts";

// Each rule of `@narada/adapter-tests` (proxy.ts) against a fake upstream server. The same rules
// run against the real server in the `integration` job (proxy.integration.test.ts).

let upstream: FakeUpstream;
let proxy: RunningProxy;
const control = (): ReturnType<typeof createProxyControl> => createProxyControl(proxy.controlUrl);

beforeAll(async () => {
  upstream = await startFakeUpstream();
  proxy = await startProxy({ upstream: upstream.url, port: 0, controlPort: 0 });
});

afterAll(async () => {
  await proxy.close();
  await upstream.close();
});

afterEach(async () => {
  await control().clear();
  for (const client of clients.splice(0)) client.terminate();
  // Let the proxy and the fake server see the closed sockets before the next test counts anything.
  await pause(50);
  upstream.requests.length = 0;
  upstream.upgrades.length = 0;
  upstream.frames.length = 0;
  upstream.closed.length = 0;
});

// ── helpers ──────────────────────────────────────────────────────────────────────────────────

interface Received {
  data: string | Buffer;
  binary: boolean;
}
interface Client {
  ws: WebSocket;
  received: Received[];
  closed: Promise<{ code: number; reason: string }>;
}
const clients: WebSocket[] = [];

const wsUrl = (): string => `${proxy.url.replace("http:", "ws:")}/socket/websocket?vsn=2.0.0`;
const PROTOCOLS = ["phoenix", "base64url.bearer.phx.dGlja2V0"];

function openSocket(url = wsUrl(), options: WebSocket.ClientOptions = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, PROTOCOLS, options);
    clients.push(ws);
    const received: Received[] = [];
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      ws.on("close", (code, reason) => {
        done({ code, reason: reason.toString() });
      });
    });
    ws.on("message", (data, binary) => {
      received.push({ data: binary ? (data as Buffer) : data.toString(), binary });
    });
    ws.once("open", () => {
      resolve({ ws, received, closed });
    });
    ws.once("error", reject);
    ws.once("unexpected-response", (_request, response) => {
      reject(new Error(`status ${response.statusCode}`));
    });
  });
}

async function until(condition: () => boolean, what: string, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const frame = (topic: string, event: string, sequence: number): string => JSON.stringify([null, null, topic, event, { sequence }]);

// ── HTTP forwarding ──────────────────────────────────────────────────────────────────────────

describe("forwarding", () => {
  it("passes a request, its body and the answer through unchanged", async () => {
    const response = await fetch(`${proxy.url}/api/v1/echo?x=1`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer token1" },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("x-upstream")).toBe("yes");
    expect(await response.json()).toEqual({ method: "POST", url: "/api/v1/echo?x=1", body: '{"hello":"world"}' });
    const [seen] = upstream.requests;
    expect(seen?.headers.authorization).toBe("Bearer token1");
    expect(seen?.headers["content-type"]).toBe("application/json");
  });

  it("answers 502 when the upstream server is not there", async () => {
    const lonely = await startProxy({ upstream: "http://127.0.0.1:1", port: 0, controlPort: 0 });
    try {
      const response = await fetch(`${lonely.url}/anything`);
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({ error: { code: "bad_gateway", status: 502 } });
    } finally {
      await lonely.close();
    }
  });
});

describe("WebSocket forwarding", () => {
  it("passes the subprotocols and the origin and answers with the server's protocol", async () => {
    const client = await openSocket(wsUrl(), { origin: "http://localhost:4173" });
    expect(client.ws.protocol).toBe("phoenix");
    expect(upstream.upgrades).toEqual([
      { url: "/socket/websocket?vsn=2.0.0", protocols: PROTOCOLS.join(","), origin: "http://localhost:4173" },
    ]);
  });

  it("keeps the order of frames and passes binary frames both ways", async () => {
    const client = await openSocket();
    for (let i = 1; i <= 20; i++) client.ws.send(`frame${i}`);
    client.ws.send(Buffer.from([9, 8, 7]), { binary: true });
    await until(() => client.received.length === 21, "the echoes");
    expect(client.received.slice(0, 20).map((r) => r.data)).toEqual(Array.from({ length: 20 }, (_, i) => `echo:frame${i + 1}`));
    expect(client.received[20]).toEqual({ data: Buffer.from([9, 8, 7]), binary: true });
    expect(upstream.frames[20]).toEqual(Buffer.from([9, 8, 7]));
  });

  it("passes the close code and reason of the server to the client", async () => {
    const client = await openSocket();
    client.ws.send("close:1009");
    expect(await client.closed).toEqual({ code: 1009, reason: "asked to" });
  });

  it("passes the close code of the client to the server", async () => {
    const client = await openSocket();
    client.ws.close(4001, "bye");
    await client.closed;
    await until(() => upstream.closed.length >= 1, "the server to see the close");
    expect(upstream.closed).toEqual([4001]);
  });

  it("hands the status of a refused upgrade to the client", async () => {
    await expect(openSocket(`${wsUrl()}&deny=1`)).rejects.toThrow("status 401");
  });

  it("counts the sockets that went through", async () => {
    const before = (await control().stats()).upgrades;
    await openSocket();
    await openSocket();
    expect((await control().stats()).upgrades).toBe(before + 2);
  });
});

// ── rules ────────────────────────────────────────────────────────────────────────────────────

describe("drop_response", () => {
  it("lets the server handle the request and hangs up on the client, once", async () => {
    await control().add({ type: "drop_response", match: { method: "POST", path: "/api/v1/rooms/room1/messages" } });
    await expect(fetch(`${proxy.url}/api/v1/rooms/room1/messages`, { method: "POST", body: "{}" })).rejects.toThrow();
    expect(upstream.requests.map((r) => `${r.method} ${r.url}`)).toEqual(["POST /api/v1/rooms/room1/messages"]);

    const again = await fetch(`${proxy.url}/api/v1/rooms/room1/messages`, { method: "POST", body: "{}" });
    expect(again.status).toBe(200);
  });

  it("leaves requests that do not match alone", async () => {
    await control().add({ type: "drop_response", match: { method: "POST", path: "/api/v1/rooms/room1/messages" } });
    expect((await fetch(`${proxy.url}/api/v1/rooms/room1/messages`)).status).toBe(200); // a GET
    expect((await fetch(`${proxy.url}/api/v1/rooms/room2/messages`, { method: "POST", body: "{}" })).status).toBe(200);
  });
});

describe("delay", () => {
  it("delays every matching request until the rule is removed", async () => {
    const id = await control().add({ type: "delay", match: { path: "/api/v1/rooms" }, ms: 300 });
    for (let i = 0; i < 2; i++) {
      const started = Date.now();
      const response = await fetch(`${proxy.url}/api/v1/rooms/room1/messages`, { method: "POST", body: "{}" });
      expect(response.status).toBe(200);
      expect(Date.now() - started).toBeGreaterThanOrEqual(280);
    }
    const started = Date.now();
    await fetch(`${proxy.url}/api/v1/inbox`);
    expect(Date.now() - started).toBeLessThan(250);

    await control().remove(id);
    const free = Date.now();
    await fetch(`${proxy.url}/api/v1/rooms/room1/messages`);
    expect(Date.now() - free).toBeLessThan(250);
  });
});

describe("respond", () => {
  it("answers the next matching request without forwarding it, once", async () => {
    await control().add({
      type: "respond",
      match: { method: "GET", path: "/api/v1/sync" },
      status: 409,
      body: { error: { code: "sync_cursor_expired", message: "Expired.", status: 409, details: {} } },
    });
    const first = await fetch(`${proxy.url}/api/v1/sync?cursor=abc`);
    expect(first.status).toBe(409);
    expect(first.headers.get("content-type")).toBe("application/json");
    expect(await first.json()).toEqual({ error: { code: "sync_cursor_expired", message: "Expired.", status: 409, details: {} } });
    expect(upstream.requests).toEqual([]);

    expect((await fetch(`${proxy.url}/api/v1/sync`)).status).toBe(200);
    expect(upstream.requests).toHaveLength(1);
  });

  it("is not used up by a request of another method or path", async () => {
    await control().add({ type: "respond", match: { method: "GET", path: "/api/v1/sync" }, status: 503, body: {} });
    expect((await fetch(`${proxy.url}/api/v1/sync`, { method: "POST", body: "{}" })).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/v1/inbox`)).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/v1/sync`)).status).toBe(503);
  });

  it("sends no body with a 204", async () => {
    await control().add({ type: "respond", match: { path: "/api/v1/sync" }, status: 204, body: undefined });
    const response = await fetch(`${proxy.url}/api/v1/sync`);
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
  });
});

describe("answers the proxy makes up, for a page on another origin", () => {
  const origin = "http://localhost:4173";

  it("carry the server's CORS headers when the request has an origin, so the page can read the status", async () => {
    await control().add({ type: "respond", match: { method: "POST", path: "/api/v1/rooms/room1/messages" }, status: 403, body: { error: { code: "send_blocked" } } });
    const response = await fetch(`${proxy.url}/api/v1/rooms/room1/messages`, { method: "POST", headers: { origin }, body: "{}" });
    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    expect(response.headers.get("access-control-expose-headers")).toBe("retry-after, x-request-id");
    expect(response.headers.get("vary")).toBe("origin");
    expect(response.headers.get("content-type")).toBe("application/json");

    await control().add({ type: "fail_ticket", code: "rate_limited" });
    const ticket = await fetch(`${proxy.url}/api/v1/socket-ticket`, { method: "POST", headers: { origin }, body: "{}" });
    expect(ticket.status).toBe(429);
    expect(ticket.headers.get("access-control-allow-origin")).toBe(origin);
    expect(ticket.headers.get("retry-after")).toBe("1");
  });

  it("carry the CORS headers on a 502 when the upstream server is not there", async () => {
    const lonely = await startProxy({ upstream: "http://127.0.0.1:1", port: 0, controlPort: 0 });
    try {
      const response = await fetch(`${lonely.url}/anything`, { headers: { origin } });
      expect(response.status).toBe(502);
      expect(response.headers.get("access-control-allow-origin")).toBe(origin);
    } finally {
      await lonely.close();
    }
  });

  it("have none when the request has no origin (a Node client)", async () => {
    await control().add({ type: "respond", match: { path: "/api/v1/sync" }, status: 503, body: {} });
    const response = await fetch(`${proxy.url}/api/v1/sync`);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("fail_ticket", () => {
  it("answers the next ticket call with the catalog status and the server's error body, once", async () => {
    await control().add({ type: "fail_ticket", code: "device_revoked" });
    // Only the ticket call is affected.
    expect((await fetch(`${proxy.url}/api/v1/socket-ticket`)).status).toBe(200);
    expect((await fetch(`${proxy.url}/api/v1/inbox`, { method: "POST", body: "{}" })).status).toBe(200);
    upstream.requests.length = 0;

    const failed = await fetch(`${proxy.url}/api/v1/socket-ticket`, { method: "POST", body: '{"device_id":"device1"}' });
    expect(failed.status).toBe(403);
    expect(await failed.json()).toEqual({
      error: { code: "device_revoked", message: "Injected by the test proxy.", status: 403, details: {} },
    });
    expect(upstream.requests).toEqual([]);

    const next = await fetch(`${proxy.url}/api/v1/socket-ticket`, { method: "POST", body: '{"device_id":"device1"}' });
    expect(next.status).toBe(200);
  });

  it("uses the status of the code: 403 for account_suspended, 401 for unauthorized", async () => {
    for (const [code, status] of [
      ["account_suspended", 403],
      ["unauthorized", 401],
    ] as const) {
      await control().add({ type: "fail_ticket", code });
      const response = await fetch(`${proxy.url}/api/v1/socket-ticket`, { method: "POST", body: "{}" });
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ error: { code, status } });
    }
  });
});

describe("fail_ticket with a rate limit", () => {
  it("sends Retry-After and details.retry_after with a 429", async () => {
    await control().add({ type: "fail_ticket", code: "rate_limited" });
    const response = await fetch(`${proxy.url}/api/v1/socket-ticket`, { method: "POST", body: "{}" });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("1");
    expect(await response.json()).toMatchObject({ error: { code: "rate_limited", status: 429, details: { retry_after: 1 } } });
  });
});

describe("refuse_upgrade", () => {
  it("refuses WebSocket upgrades until the rule is removed, and HTTP still works", async () => {
    const id = await control().add({ type: "refuse_upgrade" });
    const before = (await control().stats()).upgrades;
    await expect(openSocket()).rejects.toThrow("status 403");
    expect(upstream.upgrades).toEqual([]);
    expect((await fetch(`${proxy.url}/api/v1/inbox`)).status).toBe(200);
    expect((await control().stats()).upgrades).toBe(before);

    await control().remove(id);
    await openSocket();
    expect((await control().stats()).upgrades).toBe(before + 1);
  });
});

describe("cut", () => {
  it("with a code closes every open socket with a close frame of that code", async () => {
    const [a, b] = await Promise.all([openSocket(), openSocket()]);
    await control().add({ type: "cut", code: 1000 });
    expect(await a.closed).toMatchObject({ code: 1000 });
    expect(await b.closed).toMatchObject({ code: 1000 });
    await until(() => upstream.closed.length >= 2, "the server sockets to close");
  });

  it("with no code closes the connections without a close frame (1006)", async () => {
    const client = await openSocket();
    await control().add({ type: "cut" });
    expect((await client.closed).code).toBe(1006);
    await until(() => upstream.closed.length >= 1, "the server socket to close");
  });

  it("stays active: a new socket is cut at once, until the rule is removed", async () => {
    const id = await control().add({ type: "cut" });
    await expect(openSocket()).rejects.toThrow();

    await control().remove(id);
    const client = await openSocket();
    client.ws.send("hello");
    await until(() => client.received.length === 1, "an echo");
  });

  it("stays active with a code: a new socket opens and is closed with that code", async () => {
    await control().add({ type: "cut", code: 4000 });
    const client = await openSocket();
    expect(await client.closed).toMatchObject({ code: 4000 });
  });

  it("does not touch HTTP requests", async () => {
    await control().add({ type: "cut" });
    expect((await fetch(`${proxy.url}/api/v1/inbox`)).status).toBe(200);
  });
});

describe("inject_binary", () => {
  it("sends one binary frame to each open client socket and nothing to the server", async () => {
    const [a, b] = await Promise.all([openSocket(), openSocket()]);
    await control().add({ type: "inject_binary" });
    await until(() => a.received.length === 1 && b.received.length === 1, "the injected frames");
    expect(a.received[0]).toEqual({ data: INJECTED_BINARY, binary: true });
    expect(b.received[0]).toEqual({ data: INJECTED_BINARY, binary: true });
    expect(upstream.frames).toEqual([]);

    // Once only: a later heartbeat-like frame sees no second injection.
    a.ws.send("ping1");
    await until(() => a.received.length === 2, "an echo");
    expect(a.received[1]).toEqual({ data: "echo:ping1", binary: false });
  });
});

describe("hold_events", () => {
  it("holds the room.event frames of one room, and drops them when the rule is removed", async () => {
    const client = await openSocket();
    const id = await control().add({ type: "hold_events", roomId: "room1" });

    upstream.push(frame("room:room1", "room.event", 1));
    upstream.push(frame("room:room2", "room.event", 1));
    upstream.push(frame("room:room1", "typing", 0));
    upstream.push("not json but mentions \"room.event\"");
    await until(() => client.received.length === 3, "the frames that pass");
    await pause(100);
    expect(client.received.map((r) => r.data)).toEqual([
      frame("room:room2", "room.event", 1),
      frame("room:room1", "typing", 0),
      "not json but mentions \"room.event\"",
    ]);

    await control().remove(id);
    upstream.push(frame("room:room1", "room.event", 3));
    await until(() => client.received.length === 4, "the frame after release");
    await pause(100);
    expect(client.received).toHaveLength(4);
    expect(client.received[3]?.data).toBe(frame("room:room1", "room.event", 3));
  });
});

// ── the control API ──────────────────────────────────────────────────────────────────────────

describe("control API", () => {
  const post = (body: string): Promise<Response> =>
    fetch(`${proxy.controlUrl}/rules`, { method: "POST", headers: { "content-type": "application/json" }, body });

  it("answers /health and /stats", async () => {
    const health = await fetch(`${proxy.controlUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    expect(await (await fetch(`${proxy.controlUrl}/stats`)).json()).toEqual({ upgrades: expect.any(Number) as number });
  });

  it("returns an id for a rule, and the id removes it", async () => {
    const response = await post(JSON.stringify({ type: "respond", match: { path: "/api/v1/sync" }, status: 500, body: null }));
    expect(response.status).toBe(201);
    const { id } = (await response.json()) as { id: string };
    expect(id).toEqual(expect.any(String));
    expect((await fetch(`${proxy.controlUrl}/rules/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${proxy.url}/api/v1/sync`)).status).toBe(200);
  });

  it("removes an id that is gone without an error", async () => {
    expect((await fetch(`${proxy.controlUrl}/rules/rule999`, { method: "DELETE" })).status).toBe(204);
  });

  it("clears every rule with DELETE /rules", async () => {
    await control().add({ type: "respond", match: { path: "/api/v1/sync" }, status: 500, body: null });
    await control().add({ type: "refuse_upgrade" });
    await control().clear();
    expect((await fetch(`${proxy.url}/api/v1/sync`)).status).toBe(200);
    await openSocket();
  });

  it("refuses a rule it does not understand with 400", async () => {
    for (const body of [
      "not json",
      "[]",
      JSON.stringify({ type: "explode" }),
      JSON.stringify({ type: "cut", code: 1006 }),
      JSON.stringify({ type: "cut", code: "1000" }),
      JSON.stringify({ type: "delay", match: { path: "/api" }, ms: -1 }),
      JSON.stringify({ type: "delay", match: { path: "api" }, ms: 5 }),
      JSON.stringify({ type: "respond", match: { path: "/api" }, status: 99 }),
      JSON.stringify({ type: "fail_ticket", code: "no_such_code" }),
      JSON.stringify({ type: "hold_events", roomId: "" }),
      JSON.stringify({ type: "drop_response" }),
    ]) {
      const response = await post(body);
      expect(response.status, body).toBe(400);
      expect(await response.json()).toEqual({ error: expect.any(String) as string });
    }
  });

  it("answers 404 for an unknown route", async () => {
    expect((await fetch(`${proxy.controlUrl}/nothing`)).status).toBe(404);
  });

  it("has a client that reports a refused rule as an error", async () => {
    await expect(control().add({ type: "fail_ticket", code: "no_such_code" })).rejects.toThrow(/400/);
  });
});
