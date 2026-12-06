import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type WebSocket from "ws";
import { createProxyControl } from "../src/control.ts";
import {
  CONTROL_URL,
  PROXY_URL,
  SERVER_URL,
  adminPostText,
  api,
  getTicket,
  openSocket,
  pause,
  readSeed,
  registerDevice,
  tokenFor,
  until,
} from "./stack.ts";
import type { Seed } from "./stack.ts";

// The rules against the real server, through the running proxy (see proxy.test.ts for the same
// rules against a fake upstream, which runs on every `pnpm test`).

const control = createProxyControl(CONTROL_URL);
let seed: Seed;
let token: string;
let deviceId: string;
const sockets: WebSocket[] = [];

beforeAll(async () => {
  seed = readSeed();
  token = await tokenFor(seed.users.alice);
  deviceId = await registerDevice(token, `proxy-${seed.prefix}`);
});

afterEach(async () => {
  await control.clear();
  for (const socket of sockets.splice(0)) socket.terminate();
});

describe("through the real server", () => {
  it("forwards a request", async () => {
    expect((await fetch(`${PROXY_URL}/health`)).status).toBe(200);
  });

  it("respond: answers the next matching request itself, once", async () => {
    await control.add({
      type: "respond",
      match: { method: "GET", path: "/health" },
      status: 409,
      body: { error: { code: "sync_cursor_expired", message: "Expired.", status: 409, details: {} } },
    });
    const first = await fetch(`${PROXY_URL}/health`);
    expect(first.status).toBe(409);
    expect(await first.json()).toMatchObject({ error: { code: "sync_cursor_expired" } });
    expect((await fetch(`${PROXY_URL}/health`)).status).toBe(200);
  });

  it("delay: holds a route back until the rule is removed", async () => {
    const id = await control.add({ type: "delay", match: { path: "/health" }, ms: 400 });
    const started = Date.now();
    await fetch(`${PROXY_URL}/health`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(380);
    await control.remove(id);
    const free = Date.now();
    await fetch(`${PROXY_URL}/health`);
    expect(Date.now() - free).toBeLessThan(380);
  });

  it("drop_response: the server handles the send, the client never sees the answer", async () => {
    const text = `sent through a dropped response ${crypto.randomUUID()}`;
    await control.add({ type: "drop_response", match: { method: "POST", path: `/api/v1/rooms/${seed.rooms.group}/messages` } });
    await expect(
      api(PROXY_URL, "POST", `/rooms/${seed.rooms.group}/messages`, token, { type: "text", body: text, client_message_id: crypto.randomUUID() }),
    ).rejects.toThrow();
    const history = await api<{ data: { body: string }[] }>(SERVER_URL, "GET", `/rooms/${seed.rooms.group}/history`, token);
    expect(history.status).toBe(200);
    expect(history.json.data.map((m) => m.body)).toContain(text);
  });

  it("fail_ticket: fails the next ticket call with the catalog status, then the server's own ticket comes through the proxy", async () => {
    await control.add({ type: "fail_ticket", code: "device_revoked" });
    const failed = await api<{ error: unknown }>(PROXY_URL, "POST", "/socket-ticket", token, { device_id: deviceId });
    expect(failed.status).toBe(403);
    expect(failed.json.error).toMatchObject({ code: "device_revoked", status: 403 });

    const ticket = await getTicket(token, deviceId, PROXY_URL);
    // The Compose override sets NARADA_PUBLIC_URL to the proxy: sockets go through it.
    expect(ticket.socket_url.startsWith(PROXY_URL.replace(/^http/, "ws"))).toBe(true);
  });

  it("refuse_upgrade: refuses the socket, and lets it through again once removed", async () => {
    const id = await control.add({ type: "refuse_upgrade" });
    const ticket = await getTicket(token, deviceId);
    await expect(openSocket(ticket)).rejects.toThrow("status 403");
    await control.remove(id);

    const before = (await control.stats()).upgrades;
    sockets.push(await openSocket(await getTicket(token, deviceId)));
    expect((await control.stats()).upgrades).toBe(before + 1);
  });

  it("hold_events: holds the room's events, and drops the held ones when the rule is removed", async () => {
    const socket = await openSocket(await getTicket(token, deviceId));
    sockets.push(socket);
    const frames: string[] = [];
    socket.on("message", (data) => frames.push(data.toString()));
    const topic = `room:${seed.rooms.group}`;
    socket.send(JSON.stringify(["1", "1", topic, "phx_join", {}]));
    await until(() => frames.some((f) => f.includes('"phx_reply"') && f.includes('"ok"')), "the join reply");

    const id = await control.add({ type: "hold_events", roomId: seed.rooms.group });
    await adminPostText(seed.rooms.group, seed.users.bob, "held-by-the-proxy");
    await pause(1500);
    expect(frames.some((f) => f.includes("held-by-the-proxy"))).toBe(false);

    await control.remove(id);
    await adminPostText(seed.rooms.group, seed.users.bob, "after-the-release");
    await until(() => frames.some((f) => f.includes("after-the-release")), "the event after the release");
    expect(frames.some((f) => f.includes("held-by-the-proxy"))).toBe(false);
  });
});
