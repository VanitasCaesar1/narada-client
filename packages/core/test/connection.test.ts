import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEALTHY_AFTER_MS } from "../src/connection";
import { failure, ok } from "./helpers";
import { flush, setupRealtime, startOnline, useFakeClock } from "./connection-setup";
import type { RealtimeSetup } from "./connection-setup";

beforeEach(() => {
  useFakeClock();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The adapters set 30,000; the tests use another number, so the 30 s health check cannot be mistaken for it. */
const BACKGROUND_MS = 20_000;

const state = (s: RealtimeSetup): string => s.client.connection.get().state;
const protocolFor = (ticket: string): string => `base64url.bearer.phx.${btoa(ticket).replace(/=/g, "")}`;

/** The client's wait before the next attempt: the manual timers other than the 30 s health check. */
const waits = (s: RealtimeSetup): number[] => s.timers.delays.filter((ms) => ms !== HEALTHY_AFTER_MS);

/** Cuts the open socket with no close frame and lets the core react. */
async function drop(s: RealtimeSetup, code = 1006): Promise<void> {
  s.rt.last.serverClose(code);
  await flush();
}

/** Fires the wait timer and lets the ticket call, the connect and the joins finish. */
async function reconnect(s: RealtimeSetup): Promise<void> {
  const [wait] = waits(s);
  expect(wait).toBeDefined();
  s.timers.fire(wait);
  await flush();
}

describe("connecting", () => {
  it("opens the ticket's socket_url with vsn 2.0.0 and the ticket in the subprotocol, then goes online once the inbox is joined", async () => {
    const s = setupRealtime();
    const seen: string[] = [];
    s.client.connection.subscribe(() => void seen.push(state(s)));
    await startOnline(s);
    expect(s.rt.sockets).toHaveLength(1);
    expect(s.rt.last.url).toBe("wss://chat.example.com/socket/websocket?vsn=2.0.0");
    expect(s.rt.last.protocols).toEqual(["phoenix", protocolFor("ticket-1")]);
    expect(s.rt.joined()).toEqual([`inbox:00000000-0000-4000-8000-000000000001`, `presence:00000000-0000-4000-8000-000000000001`]);
    expect(seen).toEqual(["starting", "connecting", "online"]);
    expect(s.client.connection.get()).toEqual({ state: "online" });
  });

  it("stays connecting while the inbox is not joined, and goes offline-free to online when it is", async () => {
    const s = setupRealtime();
    s.rt.joinReply = (topic) => (topic.startsWith("inbox:") ? { status: "error", response: { code: "rate_limited", status: 429, details: {} } } : { status: "ok", response: {} });
    await startOnline(s);
    expect(state(s)).toBe("connecting");
    s.rt.joinReply = () => ({ status: "ok", response: {} });
    await vi.advanceTimersByTimeAsync(1000); // phoenix.js joins again by itself while the socket is open
    await flush();
    expect(state(s)).toBe("online");
  });

  it("asks for the ticket once and never again while the socket stays open", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.server.count("POST /socket-ticket")).toBe(1);
    expect(s.rt.sockets).toHaveLength(1);
  });
});

describe("reconnecting", () => {
  it("goes offline on an unrequested close, waits the backoff, fetches a new ticket and reconnects", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s);
    expect(state(s)).toBe("offline");
    expect(s.client.connection.get().error?.code).toBe("network_error");
    expect(waits(s)).toEqual([500]);
    expect(s.server.count("POST /socket-ticket")).toBe(1);
    await reconnect(s);
    expect(s.server.count("POST /socket-ticket")).toBe(2);
    expect(s.rt.sockets).toHaveLength(2);
    expect(s.rt.last.protocols).toEqual(["phoenix", protocolFor("ticket-2")]);
    expect(state(s)).toBe("online");
    expect(s.client.connection.get().error).toBeUndefined();
  });

  it("treats a clean close like any other (1000)", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s, 1000);
    expect(state(s)).toBe("offline");
    await reconnect(s);
    expect(state(s)).toBe("online");
  });

  it("does not use phoenix.js's own reconnect: nothing opens until the core's timer fires", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s);
    await vi.advanceTimersByTimeAsync(2 ** 31); // longer than any reconnect timer phoenix.js could hold
    expect(s.rt.sockets).toHaveLength(1);
    expect(s.server.count("POST /socket-ticket")).toBe(1);
    await reconnect(s);
    expect(s.rt.sockets).toHaveLength(2);
  });

  it("does not use phoenix.js's own reconnect after its heartbeat timeout either", async () => {
    const s = setupRealtime();
    s.rt.replyToHeartbeats = false;
    await startOnline(s);
    await vi.advanceTimersByTimeAsync(30_000); // the heartbeat is sent
    await vi.advanceTimersByTimeAsync(30_000); // no reply: phoenix.js closes the socket
    await flush();
    expect(s.rt.last.readyState).toBe(3);
    expect(state(s)).toBe("offline");
    await vi.advanceTimersByTimeAsync(2 ** 31);
    expect(s.rt.sockets).toHaveLength(1);
    s.rt.replyToHeartbeats = true;
    await reconnect(s);
    expect(s.rt.sockets).toHaveLength(2);
    expect(state(s)).toBe("online");
  });

  it("backs off 1 s doubling to 30 s with full jitter while connects fail", async () => {
    const s = setupRealtime({ random: () => 0.5 });
    s.rt.openMode = "refuse";
    await startOnline(s);
    const seen: number[] = [];
    for (let i = 0; i < 8; i++) {
      const [wait] = waits(s);
      expect(wait).toBeDefined();
      seen.push(wait as number);
      await reconnect(s);
    }
    // half of 1 s, 2 s, 4 s, 8 s, 16 s, then half of the 30 s ceiling
    expect(seen).toEqual([500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000]);
    expect(s.rt.sockets).toHaveLength(9);
    expect(s.server.count("POST /socket-ticket")).toBe(9);
  });

  it("draws every wait between 0 and the current backoff", async () => {
    const lows = setupRealtime({ random: () => 0 });
    lows.rt.openMode = "refuse";
    await startOnline(lows);
    expect(waits(lows)).toEqual([0]);
    const highs = setupRealtime({ random: () => 0.999999 });
    highs.rt.openMode = "refuse";
    await startOnline(highs);
    expect(waits(highs)[0]).toBeLessThan(1000);
    expect(waits(highs)[0]).toBeGreaterThan(990);
  });

  it("resets the backoff after the socket stayed open for 30 s", async () => {
    const s = setupRealtime();
    s.rt.openMode = "refuse";
    await startOnline(s);
    await reconnect(s);
    await reconnect(s); // two failed attempts: the next wait is 2 s * 0.5 ... attempt 3
    expect(waits(s)).toEqual([2000]);
    s.rt.openMode = "open";
    await reconnect(s);
    expect(state(s)).toBe("online");
    s.timers.fire(HEALTHY_AFTER_MS); // 30 s open: healthy
    await drop(s);
    expect(waits(s)).toEqual([500]);
  });

  it("does not reset the backoff when the socket closes before 30 s", async () => {
    const s = setupRealtime();
    s.rt.openMode = "refuse";
    await startOnline(s);
    await reconnect(s);
    await reconnect(s);
    s.rt.openMode = "open";
    await reconnect(s);
    expect(state(s)).toBe("online");
    await drop(s); // open for less than 30 s
    expect(waits(s)).toEqual([4000]); // the fourth attempt: half of 8 s
  });

  it("keeps trying when the ticket call fails, and a rate limit names its own wait", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.queue("POST /socket-ticket", failure(429, "rate_limited", { retry_after: 20 }), failure(503, "unavailable"));
    await drop(s);
    await reconnect(s);
    expect(state(s)).toBe("offline");
    expect(s.client.connection.get().error?.code).toBe("rate_limited");
    expect(waits(s)).toEqual([20_000]); // longer than the 1 s of backoff
    await reconnect(s);
    expect(s.client.connection.get().error?.status).toBe(503);
    expect(s.rt.sockets).toHaveLength(1);
    await reconnect(s);
    expect(state(s)).toBe("online");
    expect(s.rt.sockets).toHaveLength(2);
  });

  it("a ticket call that never reaches the server is a network error, retried", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.queue("POST /socket-ticket", () => Promise.reject(new TypeError("offline")));
    await drop(s);
    await reconnect(s);
    expect(state(s)).toBe("offline");
    expect(s.client.connection.get().error?.code).toBe("network_error");
    await reconnect(s);
    expect(state(s)).toBe("online");
  });
});

describe("close codes", () => {
  it("logs 1009 (frame too large) at error level and reconnects", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s, 1009);
    const line = s.logs.find((l) => l.message.includes("1009"));
    expect(line).toMatchObject({ level: "error", namespace: "connection" });
    expect(state(s)).toBe("offline");
    await reconnect(s);
    expect(state(s)).toBe("online");
  });

  it("logs 1007 (invalid frame payload) at error level and reconnects", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s, 1007);
    expect(s.logs.find((l) => l.message.includes("1007"))).toMatchObject({ level: "error" });
    await reconnect(s);
    expect(state(s)).toBe("online");
  });

  it("logs other closes below error level", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s, 1001);
    expect(s.logs.filter((l) => l.namespace === "connection" && l.level === "error")).toEqual([]);
  });

  it("does not put the ticket in a log line", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s);
    expect(JSON.stringify(s.logs)).not.toContain("ticket-1");
  });
});

describe("ending the connection", () => {
  it("stops and does not reconnect when the ticket call says device_revoked twice (the wipe)", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    s.server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    await drop(s);
    await reconnect(s);
    expect(s.client.connection.get()).toMatchObject({ state: "signed_out", reason: "device_revoked" });
    expect(s.rt.sockets).toHaveLength(1);
    expect(s.timers.pending.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.rt.sockets).toHaveLength(1);
    expect(await s.adapter.probeStore(s.key)).toBeNull();
  });

  it("continues with a new device id when the confirming PUT succeeds", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.queue("POST /socket-ticket", failure(403, "device_revoked"));
    await drop(s);
    await reconnect(s);
    expect(s.server.count("PUT /devices/current")).toBe(2);
    expect(state(s)).toBe("online");
    expect(s.rt.sockets).toHaveLength(2);
  });

  it("stops for good on account_suspended", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.on("POST /socket-ticket", () => failure(403, "account_suspended"));
    await drop(s);
    await reconnect(s);
    expect(s.client.connection.get()).toMatchObject({ state: "blocked", reason: "account_suspended" });
    expect(s.timers.pending.size).toBe(0);
    expect(s.rt.sockets).toHaveLength(1);
  });

  it("goes signed_out on unauthorized after the one forced refresh, and stops", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.on("POST /socket-ticket", () => failure(401, "unauthorized"));
    await drop(s);
    await reconnect(s);
    expect(s.client.connection.get()).toMatchObject({ state: "signed_out", reason: "unauthorized" });
    expect(s.timers.pending.size).toBe(0);
  });

  it("goes signed_out with user_mismatch when the ticket is for another subject", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.server.on("POST /socket-ticket", () =>
      ok({ ticket: "t", expires_at: "2030-01-01T00:00:00Z", device_id: "00000000-0000-4000-8000-0000000000d1", socket_url: "wss://chat.example.com/socket", user_id: "00000000-0000-4000-8000-000000000009", subject: "someone-else" }),
    );
    await drop(s);
    await reconnect(s);
    expect(s.client.connection.get()).toMatchObject({ state: "signed_out", reason: "user_mismatch" });
    expect(s.rt.sockets).toHaveLength(1);
  });

  it("stop() closes the socket and the state is stopped", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await s.client.stop();
    await flush();
    expect(state(s)).toBe("stopped");
    expect(s.rt.last.readyState).toBe(3);
    expect(s.rt.last.closedByClient).toBeDefined();
    expect(s.timers.pending.size).toBe(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.rt.sockets).toHaveLength(1);
    expect(state(s)).toBe("stopped");
  });

  it("stop() while waiting for a reconnect cancels it", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await drop(s);
    await s.client.stop();
    expect(s.timers.pending.size).toBe(0);
    await flush();
    expect(s.server.count("POST /socket-ticket")).toBe(1);
    expect(state(s)).toBe("stopped");
  });

  it("a close that the core asked for does not start a reconnect", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await s.client.stop();
    await flush();
    expect(s.logs.some((l) => l.message === "the socket closed")).toBe(false);
  });

  it("start() after stop() connects again with a new ticket", async () => {
    const s = setupRealtime();
    await startOnline(s);
    await s.client.stop();
    await startOnline(s);
    expect(s.rt.sockets).toHaveLength(2);
    expect(state(s)).toBe("online");
    expect(s.rt.last.protocols).toEqual(["phoenix", protocolFor("ticket-2")]);
  });

  it("a late socket event cannot overwrite signed_out", async () => {
    const s = setupRealtime();
    await startOnline(s);
    const socket = s.rt.last;
    s.server.on("POST /socket-ticket", () => failure(401, "unauthorized"));
    await drop(s);
    await reconnect(s);
    expect(state(s)).toBe("signed_out");
    socket.serverClose(1006); // already closed: nothing happens
    await flush();
    expect(state(s)).toBe("signed_out");
  });
});

describe("app state", () => {
  it("closes the socket after backgroundSocketCloseMs in the background and reconnects at once in the foreground", async () => {
    const s = setupRealtime({ backgroundSocketCloseMs: BACKGROUND_MS });
    await startOnline(s);
    s.appState.set("background");
    expect(s.timers.delays).toContain(BACKGROUND_MS);
    s.timers.fire(BACKGROUND_MS);
    await flush();
    expect(s.rt.last.readyState).toBe(3);
    expect(s.client.connection.get()).toEqual({ state: "offline" });
    expect(waits(s)).toEqual([]); // no backoff wait: the close was on purpose
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.rt.sockets).toHaveLength(1);
    s.appState.set("active");
    await flush();
    expect(s.rt.sockets).toHaveLength(2);
    expect(s.server.count("POST /socket-ticket")).toBe(2);
    expect(state(s)).toBe("online");
  });

  it("keeps the socket when the app returns before backgroundSocketCloseMs", async () => {
    const s = setupRealtime({ backgroundSocketCloseMs: BACKGROUND_MS });
    await startOnline(s);
    s.appState.set("background");
    s.appState.set("active");
    expect(s.timers.delays).not.toContain(BACKGROUND_MS);
    await flush();
    expect(s.rt.sockets).toHaveLength(1);
    expect(state(s)).toBe("online");
  });

  it("keeps the socket in the background when the adapter sets no backgroundSocketCloseMs (the web)", async () => {
    const s = setupRealtime();
    await startOnline(s);
    s.appState.set("background");
    expect(s.timers.delays).not.toContain(BACKGROUND_MS);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(state(s)).toBe("online");
    expect(s.rt.sockets).toHaveLength(1);
  });

  it("a backoff wait pending when the app goes away is dropped; foreground connects at once", async () => {
    const s = setupRealtime({ backgroundSocketCloseMs: BACKGROUND_MS });
    await startOnline(s);
    await drop(s);
    s.appState.set("background");
    s.timers.fire(BACKGROUND_MS);
    await flush();
    expect(waits(s)).toEqual([]);
    s.appState.set("active");
    await flush();
    expect(state(s)).toBe("online");
    expect(s.rt.sockets).toHaveLength(2);
  });
});
