import { describe, expect, it, vi } from "vitest";
import { NaradaError, retryDelaySeconds } from "../src/errors";
import { Http } from "../src/http";
import type { HttpFatal } from "../src/http";
import { createLogFactory } from "../src/log";
import { FakeServer, ManualTimers, SERVER, failure, hang, jwt, ok, reply, settle } from "./helpers";
import type { LogLine } from "./helpers";

/** The error a call rejects with. */
async function failed(call: Promise<unknown>): Promise<NaradaError> {
  try {
    await call;
  } catch (err) {
    if (err instanceof NaradaError) return err;
    throw err;
  }
  throw new Error("the call did not fail");
}

interface Rig {
  http: Http;
  server: FakeServer;
  fatal: HttpFatal[];
  logs: LogLine[];
  timers: ManualTimers;
  getToken: ReturnType<typeof vi.fn<(opts: { forceRefresh: boolean }) => Promise<string>>>;
  clock: { now: number };
}

function rig(getToken?: (opts: { forceRefresh: boolean }) => Promise<string>, user = "alice"): Rig {
  const server = new FakeServer();
  const fatal: HttpFatal[] = [];
  const logs: LogLine[] = [];
  const timers = new ManualTimers();
  const clock = { now: 1_700_000_000_000 };
  const tokenFn = vi.fn(getToken ?? (async () => jwt(user)));
  const http = new Http({
    serverUrl: SERVER,
    user,
    adapter: { fetch: server.fetch, now: () => clock.now },
    getToken: tokenFn,
    log: createLogFactory({ logLevel: "debug", logger: (level, namespace, message, fields) => void logs.push({ level, namespace, message, fields }) })("http"),
    timers,
    onFatal: (event) => void fatal.push(event),
  });
  return { http, server, fatal, logs, timers, getToken: tokenFn, clock };
}

describe("requests", () => {
  it("sends the bearer token and a JSON body to /api/v1, and returns the data", async () => {
    const r = rig();
    r.server.on("POST /rooms", () => ok({ id: "room1" }));
    const data = await r.http.post<{ id: string }>("/rooms", { body: { name: "x" }, query: { a: 1, b: undefined, c: "x y" } });
    expect(data).toEqual({ id: "room1" });
    const call = r.server.calls[0]!;
    expect(call.path).toBe("/rooms?a=1&c=x%20y");
    expect(call.headers.get("authorization")).toBe(`Bearer ${jwt("alice")}`);
    expect(call.headers.get("content-type")).toBe("application/json");
    expect(call.body).toEqual({ name: "x" });
  });

  it("returns the whole body when the call asks for the envelope (a Log response keeps its paging fields)", async () => {
    const r = rig();
    const body = { data: { rooms: [] }, full_resync: false, next_cursor: "next", has_more: true };
    r.server.on("GET /sync", () => reply(200, body));
    expect(await r.http.get("/sync", { envelope: true })).toEqual(body);
    expect(await r.http.get("/sync")).toEqual({ rooms: [] });
  });

  it("returns undefined for a 204", async () => {
    const r = rig();
    r.server.on("DELETE /devices/current", () => reply(204));
    expect(await r.http.delete("/devices/current", { body: { installation_id: "i" } })).toBeUndefined();
  });

  it("fails with invalid_response when a success reply has no data", async () => {
    const r = rig();
    r.server.on("GET /server", () => reply(200, { nope: true }));
    await expect(r.http.get("/server")).rejects.toMatchObject({ code: "invalid_response", status: 200, action: "retry_backoff" });
    r.server.on("GET /other", () => reply(200, "<html>proxy</html>"));
    await expect(r.http.get("/other")).rejects.toMatchObject({ code: "invalid_response" });
  });
});

describe("the token", () => {
  it("is single flight: concurrent callers share one getToken call and then reuse the token", async () => {
    const r = rig();
    r.server.on("GET /server", () => ok({}));
    await Promise.all([r.http.get("/server"), r.http.get("/server"), r.http.get("/server")]);
    await r.http.get("/server");
    expect(r.getToken).toHaveBeenCalledTimes(1);
    expect(r.getToken).toHaveBeenCalledWith({ forceRefresh: false });
  });

  it("is asked for again 30 s before it expires", async () => {
    const exp = Math.floor(1_700_000_000_000 / 1000) + 3600;
    let n = 0;
    const r = rig(async () => jwt("alice", { exp, n: ++n }));
    r.server.on("GET /server", () => ok({}));
    await r.http.get("/server");
    r.clock.now += 3000 * 1000;
    await r.http.get("/server");
    expect(r.getToken).toHaveBeenCalledTimes(1);
    r.clock.now += 575 * 1000; // 3575 s in: inside the 30 s margin
    await r.http.get("/server");
    expect(r.getToken).toHaveBeenCalledTimes(2);
  });

  it("is refreshed once on unauthorized, and the call is retried with the new token", async () => {
    let n = 0;
    const r = rig(async () => jwt("alice", { n: ++n }));
    r.server.queue("GET /server", failure(401, "unauthorized"));
    r.server.on("GET /server", () => ok({ fine: true }));
    expect(await r.http.get("/server")).toEqual({ fine: true });
    expect(r.getToken.mock.calls.map((c) => c[0])).toEqual([{ forceRefresh: false }, { forceRefresh: true }]);
    expect(r.server.calls.map((c) => c.headers.get("authorization"))).toEqual([`Bearer ${jwt("alice", { n: 1 })}`, `Bearer ${jwt("alice", { n: 2 })}`]);
    expect(r.fatal).toEqual([]);
  });

  it("is refreshed once for concurrent unauthorized replies", async () => {
    let n = 0;
    const r = rig(async () => jwt("alice", { n: ++n }));
    r.server.queue("GET /a", failure(401, "unauthorized"));
    r.server.queue("GET /b", failure(401, "unauthorized"));
    r.server.on("GET /a", () => ok("a"));
    r.server.on("GET /b", () => ok("b"));
    expect(await Promise.all([r.http.get("/a"), r.http.get("/b")])).toEqual(["a", "b"]);
    expect(r.getToken.mock.calls.filter((c) => c[0].forceRefresh)).toHaveLength(1);
  });

  it("makes a second unauthorized fatal: signed out, and the error is thrown", async () => {
    const r = rig();
    r.server.on("GET /server", () => failure(401, "unauthorized"));
    await expect(r.http.get("/server")).rejects.toMatchObject({ code: "unauthorized", action: "reauthenticate", status: 401 });
    expect(r.getToken).toHaveBeenCalledTimes(2);
    expect(r.server.calls).toHaveLength(2);
    expect(r.fatal.map((f) => f.reason)).toEqual(["unauthorized"]);
  });

  it("treats a 401 without an error body as unauthorized too", async () => {
    const r = rig();
    r.server.on("GET /server", () => reply(401, "<html>login</html>"));
    await expect(r.http.get("/server")).rejects.toMatchObject({ code: "http_401", action: "reauthenticate" });
    expect(r.fatal.map((f) => f.reason)).toEqual(["unauthorized"]);
  });

  it("treats a getToken rejection as a network error: no request, nothing fatal", async () => {
    const r = rig(async () => {
      throw new Error("offline");
    });
    const error = await failed(r.http.get("/server"));
    expect(error).toBeInstanceOf(NaradaError);
    expect(error).toMatchObject({ code: "network_error", action: "retry_backoff" });
    expect(r.server.calls).toHaveLength(0);
    expect(r.fatal).toEqual([]);
  });

  it("treats a failed forced refresh as a network error too", async () => {
    let n = 0;
    const r = rig(async (opts) => {
      if (opts.forceRefresh) throw new Error("auth backend down");
      return jwt("alice", { n: ++n });
    });
    r.server.on("GET /server", () => failure(401, "unauthorized"));
    await expect(r.http.get("/server")).rejects.toMatchObject({ code: "network_error" });
    expect(r.fatal).toEqual([]);
  });

  it("raises user_mismatch when the token's sub is another user, before any request", async () => {
    const r = rig(async () => jwt("mallory"));
    const error = await failed(r.http.get("/server"));
    expect([error.code, error.details]).toEqual(["user_mismatch", { expected: "alice", actual: "mallory" }]);
    expect(r.fatal.map((f) => f.reason)).toEqual(["user_mismatch"]);
    expect(r.server.calls).toHaveLength(0);
  });

  it("checks the sub of the token a forced refresh returns", async () => {
    let first = true;
    const r = rig(async () => {
      if (first) {
        first = false;
        return jwt("alice");
      }
      return jwt("mallory");
    });
    r.server.on("GET /server", () => failure(401, "unauthorized"));
    await expect(r.http.get("/server")).rejects.toMatchObject({ code: "user_mismatch" });
    expect(r.fatal.map((f) => f.reason)).toEqual(["user_mismatch"]);
  });

  it("treats a token that cannot be decoded as a sign-in failure (unauthorized)", async () => {
    const r = rig(async () => "opaque-token");
    await expect(r.http.get("/server")).rejects.toMatchObject({ code: "unauthorized", action: "reauthenticate" });
    expect(r.fatal.map((f) => f.reason)).toEqual(["unauthorized"]);
    expect(r.server.calls).toHaveLength(0);
  });

  it("is forgotten by resetToken, so the next call asks the app again", async () => {
    const r = rig();
    r.server.on("GET /server", () => ok({}));
    await r.http.get("/server");
    r.http.resetToken();
    await r.http.get("/server");
    expect(r.getToken).toHaveBeenCalledTimes(2);
  });
});

describe("error replies", () => {
  it("parses code, details and status, and takes the action from the catalog", async () => {
    const r = rig();
    r.server.on("POST /x", () => failure(403, "room_frozen", { reason: "frozen" }));
    const error = await failed(r.http.post("/x"));
    expect(error).toBeInstanceOf(NaradaError);
    expect([error.code, error.action, error.status, error.details, error.message]).toEqual([
      "room_frozen",
      "give_up",
      403,
      { reason: "frozen" },
      "fixed message for room_frozen",
    ]);
  });

  it("uses the catalog's action even when the status differs", async () => {
    const r = rig();
    r.server.on("GET /x", () => failure(500, "room_frozen"));
    await expect(r.http.get("/x")).rejects.toMatchObject({ code: "room_frozen", action: "give_up", status: 500 });
  });

  it.each([
    [429, "brand_new_limit", "retry_after"],
    [503, "brand_new_outage", "retry_backoff"],
    [500, "brand_new_bug", "retry_backoff"],
    [401, "brand_new_auth", "reauthenticate"],
    [404, "brand_new_missing", "give_up"],
    [409, "brand_new_conflict", "give_up"],
    [422, "brand_new_invalid", "give_up"],
  ])("falls back by status for an unknown code: %i %s -> %s", async (status, code, action) => {
    const r = rig();
    r.server.on("GET /x", () => failure(status, code));
    // an unauthorized reply refreshes once first; the second reply decides
    await expect(r.http.get("/x")).rejects.toMatchObject({ code, action, status });
  });

  it("makes a body that is not an error object a status-only error", async () => {
    const r = rig();
    r.server.on("GET /bad-gateway", () => reply(502, "<html>Bad Gateway</html>"));
    r.server.on("GET /empty", () => reply(504));
    r.server.on("GET /array", () => reply(400, [1, 2]));
    r.server.on("GET /no-code", () => reply(422, { error: { message: "x" } }));
    await expect(r.http.get("/bad-gateway")).rejects.toMatchObject({ code: "http_502", action: "retry_backoff", status: 502 });
    await expect(r.http.get("/empty")).rejects.toMatchObject({ code: "http_504", action: "retry_backoff" });
    await expect(r.http.get("/array")).rejects.toMatchObject({ code: "http_400", action: "give_up" });
    await expect(r.http.get("/no-code")).rejects.toMatchObject({ code: "http_422", action: "give_up" });
  });

  it("does not mistake an inherited property name for a catalog code", async () => {
    const r = rig();
    r.server.on("GET /x", () => failure(400, "constructor"));
    await expect(r.http.get("/x")).rejects.toMatchObject({ code: "constructor", action: "give_up" });
  });

  it("ignores unknown details keys and keeps the object", async () => {
    const r = rig();
    r.server.on("GET /x", () => failure(409, "stale_revision", { current_revision: 7, future_key: true }));
    await expect(r.http.get("/x")).rejects.toMatchObject({ details: { current_revision: 7, future_key: true } });
  });

  it("makes account_suspended fatal from any call", async () => {
    const r = rig();
    r.server.on("POST /socket-ticket", () => failure(403, "account_suspended"));
    await expect(r.http.post("/socket-ticket")).rejects.toMatchObject({ code: "account_suspended", action: "give_up" });
    expect(r.fatal.map((f) => f.reason)).toEqual(["account_suspended"]);
  });

  it("does not treat device_revoked as fatal: the device code handles it", async () => {
    const r = rig();
    r.server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    await expect(r.http.post("/socket-ticket")).rejects.toMatchObject({ code: "device_revoked", action: "reauthenticate" });
    expect(r.fatal).toEqual([]);
    expect(r.getToken).toHaveBeenCalledTimes(1);
  });
});

describe("Retry-After", () => {
  it("is read as seconds, and used by the retry_backoff rule", async () => {
    const r = rig();
    r.server.on("GET /x", () => failure(503, "auth_unavailable", {}, { "retry-after": "12" }));
    const error = await failed(r.http.get("/x"));
    expect(error.retryAfter).toBe(12);
    expect(retryDelaySeconds(error)).toBe(12);
  });

  it("is read as an HTTP date, relative to the adapter's clock", async () => {
    const r = rig();
    r.server.on("GET /x", () => reply(503, "down", { "retry-after": new Date(r.clock.now + 90_000).toUTCString() }));
    const error = await failed(r.http.get("/x"));
    expect(error.retryAfter).toBe(90);
  });

  it("is ignored when it is not a number or a date", async () => {
    const r = rig();
    r.server.on("GET /x", () => failure(503, "internal", {}, { "retry-after": "soon" }));
    const error = await failed(r.http.get("/x"));
    expect(error.retryAfter).toBeUndefined();
    expect(retryDelaySeconds(error)).toBeUndefined();
  });

  it("is not the wait of a retry_after error: details.retry_after is", async () => {
    const r = rig();
    r.server.on("POST /x", () => failure(429, "rate_limited", { retry_after: 7 }, { "retry-after": "99" }));
    const error = await failed(r.http.post("/x"));
    expect(error.action).toBe("retry_after");
    expect(retryDelaySeconds(error)).toBe(7);
  });

  it("is the fallback for a retry_after error without the field, and nothing for other actions", async () => {
    const r = rig();
    r.server.on("POST /x", () => failure(429, "rate_limited", {}, { "retry-after": "5" }));
    r.server.on("POST /y", () => failure(403, "forbidden", { retry_after: 4 }, { "retry-after": "5" }));
    expect(retryDelaySeconds(await failed(r.http.post("/x")))).toBe(5);
    expect(retryDelaySeconds(await failed(r.http.post("/y")))).toBeUndefined();
  });
});

describe("logging", () => {
  it("logs the x-request-id of every failed call, never the token", async () => {
    const r = rig();
    r.server.on("POST /x", () => failure(422, "validation_failed", {}, { "x-request-id": "req-42" }));
    await expect(r.http.post("/x", { body: { body: "secret message text" } })).rejects.toBeInstanceOf(NaradaError);
    const line = r.logs.find((l) => l.message === "request failed");
    expect(line).toMatchObject({ level: "warn", fields: { method: "POST", path: "/x", status: 422, code: "validation_failed", requestId: "req-42" } });
    expect(JSON.stringify(r.logs)).not.toContain(jwt("alice"));
    expect(JSON.stringify(r.logs)).not.toContain("secret message text");
  });

  it("puts the request id on the error", async () => {
    const r = rig();
    r.server.on("GET /x", () => failure(500, "internal", {}, { "x-request-id": "req-1" }));
    await expect(r.http.get("/x")).rejects.toMatchObject({ requestId: "req-1" });
  });
});

describe("timeouts and cancellation", () => {
  it("fails a call that gets no answer in time with a network error", async () => {
    const r = rig();
    r.server.on("DELETE /devices/current", hang);
    const result = failed(r.http.delete("/devices/current", { timeoutMs: 5000 }));
    await settle();
    expect(r.timers.delays).toEqual([5000]);
    r.timers.fire(5000);
    const error = await result;
    expect(error).toMatchObject({ code: "network_error", details: { timeout: true } });
    expect(r.timers.pending.size).toBe(0);
  });

  it("clears the timer when the call finishes", async () => {
    const r = rig();
    r.server.on("GET /x", () => ok({}));
    await r.http.get("/x", { timeoutMs: 5000 });
    expect(r.timers.pending.size).toBe(0);
  });

  it("fails a cancelled call with a network error", async () => {
    const r = rig();
    r.server.on("GET /x", hang);
    const controller = new AbortController();
    const result = failed(r.http.get("/x", { signal: controller.signal }));
    await settle();
    controller.abort();
    expect(await result).toMatchObject({ code: "network_error", details: { aborted: true } });
  });

  it("turns a fetch that throws into a network error", async () => {
    const r = rig();
    const http = new Http({
      serverUrl: SERVER,
      user: "alice",
      adapter: {
        fetch: () => {
          throw new TypeError("Failed to fetch");
        },
      },
      getToken: async () => jwt("alice"),
      log: createLogFactory({ logger: () => undefined })("http"),
      onFatal: () => undefined,
    });
    await expect(http.get("/x")).rejects.toMatchObject({ code: "network_error", action: "retry_backoff" });
    expect(r.fatal).toEqual([]);
  });
});
