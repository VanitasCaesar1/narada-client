import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, createClientWith } from "../src/client";
import type { ClientContext, ConnectionStatus, Service } from "../src/client";
import { NaradaError } from "../src/errors";
import { openMemoryStore, probeMemoryStore } from "../src/store/memory";
import { STORE_SCHEMA, TABLES } from "../src/store/schema";
import { StoreError } from "../src/store/types";
import type { StoreSchema } from "../src/store/types";
import { DEVICE_ID, FakeServer, SERVER, USER_ID, failure, hang, jwt, makeAdapter, metaOf, ok, outboxRow, seed, serverInfo, settle, setup, uniqueUser } from "./helpers";
import type { Setup } from "./helpers";
import { TabHub } from "./tabs";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0)) await fn();
});

/** Starts the client and waits for the network phase to reach its end or its first wait. */
async function startAndSettle(s: Setup): Promise<void> {
  await s.client.start();
  await settle();
}

const state = (s: Setup): ConnectionStatus => s.client.connection.get();

/** A service that records its calls into a shared list. */
function service(name: string, events: string[], extra: Partial<Service> = {}): Service {
  return {
    start: () => void events.push(`start ${name}`),
    stop: async () => void events.push(`stop ${name}`),
    ...extra,
  };
}

describe("createClient", () => {
  it("does no I/O: no request, no store, state stopped", async () => {
    const s = setup();
    expect(state(s)).toEqual({ state: "stopped" });
    expect(s.server.calls).toEqual([]);
    expect(s.getToken).not.toHaveBeenCalled();
    expect(await probeMemoryStore(s.key)).toBeNull();
  });

  it("rejects options that cannot work, at once", () => {
    const base = setup();
    const options = { serverUrl: SERVER, user: "u", getToken: base.getToken, adapter: base.adapter };
    expect(() => createClient({ ...options, serverUrl: "chat.example.com" })).toThrow(TypeError);
    expect(() => createClient({ ...options, user: "" })).toThrow(TypeError);
    expect(() => createClient({ ...options, getToken: undefined as never })).toThrow(TypeError);
    expect(() => createClient({ ...options, adapter: undefined as never })).toThrow(TypeError);
  });
});

describe("start: the local phase and the network phase", () => {
  it("opens the store, then runs GET /server, PUT /devices/current and POST /socket-ticket", async () => {
    const s = setup();
    const seen: string[] = [];
    s.client.connection.subscribe(() => void seen.push(state(s).state));
    await s.client.start();
    // start() resolves with the local phase; the store is open and holds the installation id
    expect(state(s).state).toBe("connecting");
    expect(seen).toEqual(["starting", "connecting"]);
    await settle();
    expect(s.server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /server", "PUT /devices/current", "POST /socket-ticket"]);
    expect(s.server.calls.every((c) => c.headers.get("authorization") === `Bearer ${jwt(s.user)}`)).toBe(true);
    expect(s.server.calls[1]?.body).toEqual({ installation_id: "00000000-0000-4000-8000-000000000001", platform: "web" });
    expect(s.server.calls[2]?.body).toEqual({ device_id: DEVICE_ID });
    // no Connection is registered yet, so the state stays connecting after the ticket call
    expect(state(s).state).toBe("connecting");
  });

  it("writes installation_id, device_id, user_id, schema_version and the server reply to meta", async () => {
    const s = setup();
    await startAndSettle(s);
    const meta = await metaOf(s);
    expect(meta["installation_id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(meta["device_id"]).toBe(DEVICE_ID);
    expect(meta["user_id"]).toBe(USER_ID);
    expect(meta["schema_version"]).toBe(STORE_SCHEMA.version);
    expect(meta["server"]).toMatchObject({ feature_level: 5, features: { attachments: { enabled: true } } });
  });

  it("resolves start() before the network phase answers", async () => {
    const s = setup();
    s.server.on("GET /server", hang);
    await s.client.start();
    expect(state(s).state).toBe("connecting");
    await settle();
    expect(s.server.count("GET /server")).toBe(1);
    expect(state(s).state).toBe("connecting");
  });

  it("makes start() on a running client a no-op", async () => {
    const s = setup();
    await startAndSettle(s);
    await s.client.start();
    await settle();
    expect(s.server.count("GET /server")).toBe(1);
  });

  it("keeps the same installation id across a stop and a start", async () => {
    const s = setup();
    await startAndSettle(s);
    const first = (await metaOf(s))["installation_id"];
    await s.client.stop();
    await startAndSettle(s);
    expect((await metaOf(s))["installation_id"]).toBe(first);
    expect(s.server.count("PUT /devices/current")).toBe(1); // the device is already known
    expect(s.server.count("POST /socket-ticket")).toBe(2);
  });

  it("uses the cached /server reply until the live one answers", async () => {
    const s = setup();
    await startAndSettle(s);
    await s.client.stop();
    let seenServer: unknown;
    const second = setup({ user: s.user, services: [{ start: (ctx) => void (seenServer = ctx.server()), stop: async () => undefined }] });
    second.server.on("GET /server", hang);
    await second.client.start();
    expect(seenServer).toMatchObject({ feature_level: 5 });
  });

  it("hands a service the store, http, adapter, server info and a logger, and calls onTicket listeners", async () => {
    let ctx: ClientContext | undefined;
    const tickets: string[] = [];
    const s = setup({
      services: [
        {
          start: (c) => {
            ctx = c;
            c.onTicket((t) => void tickets.push(t.ticket));
          },
          stop: async () => undefined,
        },
      ],
    });
    await s.client.start();
    expect(ctx?.adapter).toBe(s.adapter);
    expect(ctx?.storageKey).toBe(s.key);
    expect(ctx?.server()).toBeUndefined(); // a first, offline-style run has no cached reply
    expect(typeof ctx?.http.get).toBe("function");
    expect(typeof ctx?.log("x").warn).toBe("function");
    await settle();
    expect(tickets).toEqual(["ticket-1"]);
    expect(ctx?.server()).toMatchObject({ feature_level: 5 });
    ctx?.setState("online");
    expect(state(s).state).toBe("online");
  });
});

describe("services", () => {
  it("starts in registration order, stops in reverse, and keeps going when one throws", async () => {
    const events: string[] = [];
    const s = setup({
      services: [
        service("a", events),
        service("b", events, { start: () => { throw new Error("boom"); } }),
        service("c", events),
        service("d", events, { stop: async () => { events.push("stop d"); throw new Error("boom"); } }),
      ],
    });
    await s.client.start();
    await settle();
    expect(events).toEqual(["start a", "start c", "start d"]);
    await s.client.stop();
    expect(events.slice(3)).toEqual(["stop d", "stop c", "stop a"]);
    expect(state(s).state).toBe("stopped");
  });

  it("stops the services when the run ends in signed_out", async () => {
    const events: string[] = [];
    const s = setup({ services: [service("a", events), service("b", events)] });
    s.server.on("GET /server", () => failure(401, "unauthorized"));
    await startAndSettle(s);
    expect(events).toEqual(["start a", "start b", "stop b", "stop a"]);
  });
});

describe("stop", () => {
  it("sets stopped, ends the retry loop, and lets start() run again", async () => {
    const s = setup();
    s.server.on("GET /server", () => failure(503, "internal"));
    await startAndSettle(s);
    expect(state(s).state).toBe("offline");
    await s.client.stop();
    expect(state(s)).toEqual({ state: "stopped" });
    expect(s.timers.pending.size).toBe(0);
    s.server.on("GET /server", () => ok(serverInfo()));
    await startAndSettle(s);
    expect(state(s).state).toBe("connecting");
    expect(s.server.count("POST /socket-ticket")).toBe(1);
  });

  it("keeps signed_out and blocked states instead of replacing them with stopped", async () => {
    const s = setup();
    s.server.on("GET /server", () => failure(403, "account_suspended"));
    await startAndSettle(s);
    await s.client.stop();
    expect(state(s)).toMatchObject({ state: "blocked", reason: "account_suspended" });
  });

  it("ignores a late reply from the stopped run", async () => {
    const s = setup();
    let release: (r: Response) => void = () => undefined;
    s.server.on("GET /server", () => new Promise<Response>((resolve) => (release = resolve)));
    await s.client.start();
    await settle();
    await s.client.stop();
    release(ok(serverInfo()));
    await settle();
    expect(state(s)).toEqual({ state: "stopped" });
    expect(s.server.count("POST /socket-ticket")).toBe(0);
  });
});

describe("the connection state as a subscribable", () => {
  it("notifies on a change only, and unsubscribes", async () => {
    const s = setup();
    const calls = vi.fn();
    const off = s.client.connection.subscribe(calls);
    await s.client.start();
    expect(calls).toHaveBeenCalledTimes(2); // starting, connecting
    const before = state(s);
    await s.client.stop();
    expect(state(s)).not.toBe(before);
    off();
    const n = calls.mock.calls.length;
    await s.client.start();
    expect(calls).toHaveBeenCalledTimes(n);
  });
});

describe("the retry loop", () => {
  it("goes offline with the error, waits a full-jitter backoff (1 s doubling to 30 s), and tries again", async () => {
    const s = setup({ random: () => 0.5 });
    s.server.on("GET /server", () => failure(503, "auth_unavailable"));
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "offline", error: { code: "auth_unavailable", action: "retry_backoff" } });
    expect(s.timers.delays).toEqual([500]);
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      s.timers.fire();
      await settle();
      expect(state(s).state).toBe("offline");
      waits.push(...s.timers.delays);
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000, 15000, 15000, 15000, 15000]);
  });

  it("draws every wait between 0 and the current backoff", async () => {
    const s = setup({ random: () => 0.999999 });
    s.server.on("GET /server", () => failure(503, "internal"));
    await startAndSettle(s);
    expect(s.timers.delays[0]).toBeLessThan(1000);
    const zero = setup({ random: () => 0 });
    zero.server.on("GET /server", () => failure(503, "internal"));
    await startAndSettle(zero);
    expect(zero.timers.delays).toEqual([0]);
  });

  it("recovers when the server answers, ending at connecting with the ticket stored", async () => {
    const s = setup();
    s.server.queue("GET /server", failure(503, "internal"));
    await startAndSettle(s);
    expect(state(s).state).toBe("offline");
    s.timers.fire();
    await settle();
    expect(state(s)).toEqual({ state: "connecting" });
    expect((await metaOf(s))["user_id"]).toBe(USER_ID);
    expect(s.timers.pending.size).toBe(0);
  });

  it("treats a getToken rejection as offline, and retries it", async () => {
    let fail = true;
    const s = setup({
      getToken: async () => {
        if (fail) throw new Error("token backend down");
        return jwt(s.user);
      },
    });
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "offline", error: { code: "network_error" } });
    expect(s.server.calls).toEqual([]);
    fail = false;
    s.timers.fire();
    await settle();
    expect(state(s).state).toBe("connecting");
    expect(s.server.count("POST /socket-ticket")).toBe(1);
  });

  it("waits at least as long as a rate limit says", async () => {
    const s = setup({ random: () => 0 });
    s.server.queue("GET /server", failure(429, "rate_limited", { retry_after: 7 }));
    await startAndSettle(s);
    expect(s.timers.delays).toEqual([7000]);
    s.server.queue("GET /server", failure(503, "internal", {}, { "retry-after": "9" }));
    s.timers.fire();
    await settle();
    expect(s.timers.delays).toEqual([9000]);
  });

  it("keeps retrying an error that retrying will not fix, and says so in the log", async () => {
    const s = setup();
    s.server.on("GET /server", () => failure(400, "invalid_request"));
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "offline", error: { code: "invalid_request", action: "fix_request" } });
    expect(s.logs.some((l) => l.level === "warn" && l.message.includes("retrying"))).toBe(true);
  });
});

describe("server_too_old", () => {
  it("sets blocked with the reason, keeps the outbox, and makes no device call", async () => {
    const events: string[] = [];
    const s = setup({ services: [service("a", events)] });
    await seed(s, "outbox", [outboxRow("op-1", "queued")]);
    s.server.on("GET /server", () => ok(serverInfo({ feature_level: 3 })));
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "blocked", reason: "server_too_old", error: { code: "server_too_old", details: { featureLevel: 3 } } });
    expect(s.server.count("PUT /devices/current")).toBe(0);
    expect(s.server.count("POST /socket-ticket")).toBe(0);
    expect(events).toEqual(["start a", "stop a"]);
    expect(s.timers.pending.size).toBe(0);
    const store = await s.openStore();
    expect(await store.read(["outbox"], (tx) => tx.count("outbox"))).toBe(1);
  });

  it("starts again when the app calls start() and the server has been upgraded", async () => {
    const s = setup();
    s.server.queue("GET /server", ok(serverInfo({ feature_level: 3 })));
    await startAndSettle(s);
    expect(state(s).state).toBe("blocked");
    await startAndSettle(s);
    expect(state(s)).toEqual({ state: "connecting" });
    expect(s.server.count("POST /socket-ticket")).toBe(1);
  });
});

describe("unauthorized, suspended and identity", () => {
  it("sets signed_out after the one forced refresh, and start() with a new token works", async () => {
    let n = 0;
    const s = setup({ getToken: async () => jwt(s.user, { n: ++n }) });
    s.server.on("GET /server", () => failure(401, "unauthorized"));
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "signed_out", reason: "unauthorized", error: { code: "unauthorized" } });
    expect(s.getToken.mock.calls.map((c) => c[0])).toEqual([{ forceRefresh: false }, { forceRefresh: true }]);
    expect(s.timers.pending.size).toBe(0);
    s.server.on("GET /server", () => ok(serverInfo()));
    await startAndSettle(s);
    expect(state(s)).toEqual({ state: "connecting" });
    expect(s.getToken).toHaveBeenCalledTimes(3);
  });

  it("sets blocked for account_suspended from the ticket call, and nothing reconnects", async () => {
    const s = setup();
    s.server.on("POST /socket-ticket", () => failure(403, "account_suspended"));
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "blocked", reason: "account_suspended" });
    expect(s.timers.pending.size).toBe(0);
  });

  it("sets signed_out with user_mismatch when getToken returns a token for another user, and deletes nothing", async () => {
    const s = setup({ getToken: async () => jwt("someone-else") });
    await seed(s, "outbox", [outboxRow("op-1", "queued")]);
    await startAndSettle(s);
    expect(state(s)).toMatchObject({
      state: "signed_out",
      reason: "user_mismatch",
      error: { code: "user_mismatch", details: { expected: s.user, actual: "someone-else" } },
    });
    expect(s.server.calls).toEqual([]);
    const store = await s.openStore();
    expect(await store.read(["outbox"], (tx) => tx.count("outbox"))).toBe(1);
    expect(await probeMemoryStore(s.key)).not.toBeNull();
  });

  it("sets signed_out with user_mismatch when the ticket's subject is another user, and deletes nothing", async () => {
    const s = setup();
    await seed(s, "outbox", [outboxRow("op-1", "queued")]);
    s.server.on("POST /socket-ticket", () =>
      ok({ ticket: "t", expires_at: "x", device_id: DEVICE_ID, socket_url: "wss://chat.example.com/socket", user_id: USER_ID, subject: "someone-else" }),
    );
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "signed_out", reason: "user_mismatch", error: { details: { expected: s.user, actual: "someone-else" } } });
    const store = await s.openStore();
    expect(await store.read(["outbox"], (tx) => tx.count("outbox"))).toBe(1);
    expect((await metaOf(s))["user_id"]).toBeUndefined();
  });

  it("treats a token that cannot be decoded as signed_out with unauthorized", async () => {
    const s = setup({ getToken: async () => "opaque" });
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "signed_out", reason: "unauthorized", error: { code: "unauthorized" } });
  });

  it("updates meta.user_id when a ticket reply has a different user id, with a log line", async () => {
    const s = setup();
    await seed(s, "meta", [{ name: "user_id", value: "old-narada-user-id" }]);
    await startAndSettle(s);
    expect((await metaOf(s))["user_id"]).toBe(USER_ID);
    expect(s.logs.some((l) => l.namespace === "identity" && l.level === "warn")).toBe(true);
  });
});

describe("a service that starts the network phase itself", () => {
  /** A service with `startsNetwork` that hands its context to the test. */
  function owner(): { service: Service; ctx: () => ClientContext } {
    let ctx: ClientContext | undefined;
    return {
      service: {
        startsNetwork: true,
        start: (c) => void (ctx = c),
        stop: () => Promise.resolve(),
      },
      ctx: () => ctx as ClientContext,
    };
  }

  it("the client does not run it until the service asks", async () => {
    const o = owner();
    const s = setup({ services: [o.service] });
    await startAndSettle(s);
    expect(s.server.calls).toEqual([]);
    const tickets: string[] = [];
    o.ctx().onTicket((t) => void tickets.push(t.ticket));
    o.ctx().startNetwork();
    await settle();
    expect(s.server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /server", "PUT /devices/current", "POST /socket-ticket"]);
    expect(tickets).toEqual(["ticket-1"]);
  });

  it("a cancelled run ends: no ticket call, no listener, no retry after a failure", async () => {
    const o = owner();
    const s = setup({ services: [o.service] });
    s.server.on("GET /server", hang);
    await startAndSettle(s);
    const tickets: string[] = [];
    o.ctx().onTicket((t) => void tickets.push(t.ticket));
    const cancel = o.ctx().startNetwork();
    await settle();
    cancel();
    await settle();
    expect(s.server.count("POST /socket-ticket")).toBe(0);
    expect(tickets).toEqual([]);
    expect(s.timers.pending.size).toBe(0);
    expect(state(s).state).toBe("connecting"); // the client itself goes on
  });

  it("a ticket that arrives after the run was cancelled reaches no listener (a fetch that ignores the abort)", async () => {
    const o = owner();
    const holder: { fn?: typeof fetch } = {};
    const s = setup({ services: [o.service], adapter: { fetch: (input, init) => (holder.fn as typeof fetch)(input, init) } });
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    holder.fn = async (input, init) => {
      if (!String(input).endsWith("/socket-ticket")) return s.server.fetch(input, init);
      await gate;
      return s.server.fetch(input, { ...init, signal: null });
    };
    await startAndSettle(s);
    const tickets: string[] = [];
    o.ctx().onTicket((t) => void tickets.push(t.ticket));
    const cancel = o.ctx().startNetwork();
    await settle();
    cancel();
    open();
    await settle();
    expect(s.server.count("POST /socket-ticket")).toBe(1);
    expect(tickets).toEqual([]);
  });

  it("a run cancelled while it waits to retry does not retry", async () => {
    const o = owner();
    const s = setup({ services: [o.service] });
    s.server.on("GET /server", () => failure(503, "server_unavailable"));
    await startAndSettle(s);
    const cancel = o.ctx().startNetwork();
    await settle();
    expect(state(s).state).toBe("offline");
    cancel();
    await settle();
    expect(s.timers.pending.size).toBe(0);
    expect(s.server.count("GET /server")).toBe(1);
  });

  it("a second run can start after the first was cancelled (a tab that leads again)", async () => {
    const o = owner();
    const s = setup({ services: [o.service] });
    await startAndSettle(s);
    o.ctx().startNetwork()();
    const tickets: string[] = [];
    o.ctx().onTicket((t) => void tickets.push(t.ticket));
    o.ctx().startNetwork();
    await settle();
    expect(tickets).toEqual(["ticket-1"]);
  });

  it("reload() ends the run with the state reload and stops the services", async () => {
    const events: string[] = [];
    const o = owner();
    const s = setup({ services: [service("a", events), o.service] });
    await startAndSettle(s);
    o.ctx().reload();
    await settle();
    expect(state(s)).toEqual({ state: "reload", reason: "versionchange" });
    expect(events).toEqual(["start a", "stop a"]);
    o.ctx().reload(); // a run that has ended: nothing more
    expect(state(s).state).toBe("reload");
  });
});

describe("device_revoked", () => {
  it("confirms with PUT /devices/current and retries the ticket", async () => {
    const s = setup();
    await seed(s, "meta", [{ name: "device_id", value: "stale-device" }]);
    s.server.queue("POST /socket-ticket", failure(403, "device_revoked"));
    await startAndSettle(s);
    expect(s.server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /server", "POST /socket-ticket", "PUT /devices/current", "POST /socket-ticket"]);
    expect(state(s)).toEqual({ state: "connecting" });
    expect((await metaOf(s))["device_id"]).toBe(DEVICE_ID);
  });

  it("wipes after a second device_revoked: queued writes discarded, local data deleted, signed_out", async () => {
    const events: string[] = [];
    const s = setup({ services: [service("a", events)] });
    await seed(s, "meta", [
      { name: "device_id", value: "stale-device" },
      { name: "installation_id", value: "old-install" },
    ]);
    await seed(s, "outbox", [outboxRow("op-1", "queued"), outboxRow("op-2", "failed")]);
    s.server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    s.server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    await startAndSettle(s);
    expect(state(s)).toMatchObject({ state: "signed_out", reason: "device_revoked" });
    expect(events).toEqual(["start a", "stop a"]);
    expect(await probeMemoryStore(s.key)).toBeNull();
    expect(s.adapter.mediaCleared).toBe(1);
    expect(s.timers.pending.size).toBe(0);
    expect(s.server.count("DELETE /devices/current")).toBe(0); // the server already knows
  });

  it("tells the other tabs to close the store before it deletes it, like logout", async () => {
    const s = setup({ services: [service("a", [])] });
    await seed(s, "meta", [
      { name: "device_id", value: "stale-device" },
      { name: "installation_id", value: "old-install" },
    ]);
    s.server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    s.server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    await startAndSettle(s);
    // The store's own `changed` notices go to the other tabs too; only the logout is of interest here.
    expect(s.adapter.posted.filter((m) => m.type !== "changed")).toMatchObject([{ type: "logout", v: 1 }]);
  });

  it("creates a new installation id on the next sign-in after a wipe", async () => {
    const s = setup();
    await seed(s, "meta", [
      { name: "device_id", value: "stale-device" },
      { name: "installation_id", value: "old-install" },
    ]);
    s.server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    s.server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    await startAndSettle(s);
    expect(state(s).state).toBe("signed_out");
    s.server.on("POST /socket-ticket", () => ok({ ticket: "t", expires_at: "x", device_id: DEVICE_ID, socket_url: "wss://chat.example.com/socket", user_id: USER_ID, subject: s.user }));
    s.server.on("PUT /devices/current", () => ok({ id: DEVICE_ID }));
    await startAndSettle(s);
    expect(state(s).state).toBe("connecting");
    const meta = await metaOf(s);
    expect(meta["installation_id"]).not.toBe("old-install");
    expect(s.server.calls.filter((c) => c.method === "PUT").at(-1)?.body).toMatchObject({ installation_id: meta["installation_id"] });
  });
});

describe("logout", () => {
  async function started(extra: Parameters<typeof setup>[0] = {}): Promise<Setup> {
    const s = setup(extra);
    await seed(s, "outbox", [outboxRow("op-1", "queued"), outboxRow("op-2", "sending"), outboxRow("op-3", "failed"), outboxRow("op-4", "done")]);
    await startAndSettle(s);
    return s;
  }

  it("revokes the device, deletes the data and reports it", async () => {
    const s = await started();
    const installationId = (await metaOf(s))["installation_id"];
    const result = await s.client.logout();
    expect(result).toEqual({ revoked: true, wiped: true, discardedWrites: 3 });
    expect(state(s)).toEqual({ state: "signed_out", reason: "logged_out" });
    const del = s.server.calls.find((c) => c.method === "DELETE");
    expect(del?.path).toBe("/devices/current");
    expect(del?.body).toEqual({ installation_id: installationId });
    expect(await probeMemoryStore(s.key)).toBeNull();
    expect(s.adapter.mediaCleared).toBe(1);
    // The store's own `changed` notices go to the other tabs too; only the logout is of interest here.
    expect(s.adapter.posted.filter((m) => m.type !== "changed")).toMatchObject([{ type: "logout", v: 1 }]);
    expect(typeof s.adapter.posted.find((m) => m.type === "logout")?.from).toBe("string");
  });

  it("stops the services first", async () => {
    const events: string[] = [];
    const s = await started({ services: [service("a", events)] });
    await s.client.logout();
    expect(events).toEqual(["start a", "stop a"]);
  });

  it("ends in the adapter's deleteStore, which is where the kept files go: after a logout and after a revocation", async () => {
    const deleted: string[] = [];
    const s = await started({ adapter: { deleteStore: (name) => (deleted.push(name), Promise.resolve()) } });
    await seed(s, "outbox_files", [{ file_id: "file1", op_id: "op-1", name: "a.png", type: "image/png", size: 1, kept: { id: "kept1" } }]);
    await s.client.logout();
    expect(deleted).toEqual([s.key]);
    const t = setup({ adapter: { deleteStore: (name) => (deleted.push(name), Promise.resolve()) } });
    await seed(t, "meta", [
      { name: "device_id", value: "stale-device" },
      { name: "installation_id", value: "old-install" },
    ]);
    t.server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    t.server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    await startAndSettle(t);
    expect(deleted).toEqual([s.key, t.key]);
  });

  it("closes the store in every other tab: they end their run, stop their services and show signed_out", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const eventsA: string[] = [];
    const eventsB: string[] = [];
    const a = setup({ user, services: [service("a", eventsA)], adapter: { tabs: hub.tab() } });
    const b = setup({ user, services: [service("b", eventsB)], adapter: { tabs: hub.tab() } });
    await startAndSettle(a);
    await startAndSettle(b);
    await a.client.logout();
    await settle();
    expect(state(b)).toEqual({ state: "signed_out", reason: "logged_out" });
    expect(eventsB).toEqual(["start b", "stop b"]);
    // the store is closed in the other tab, so the deletion in the first was not blocked by it
    expect(await probeMemoryStore(a.key)).toBeNull();
    await expect(b.client.resetLocalData()).rejects.toThrow("started client");
    await b.client.start(); // a new sign-in opens a new store
    await settle();
    expect(state(b).state).toBe("connecting");
  });

  it("a stopped client keeps its store open, so it hears another tab's logout and closes it", async () => {
    const hub = new TabHub();
    const user = uniqueUser();
    const a = setup({ user, adapter: { tabs: hub.tab() } });
    const b = setup({ user, adapter: { tabs: hub.tab() } });
    await startAndSettle(a);
    await startAndSettle(b);
    await b.client.stop();
    await a.client.logout();
    await settle();
    expect(state(b)).toEqual({ state: "signed_out", reason: "logged_out" });
    expect(await probeMemoryStore(a.key)).toBeNull();
  });

  it("gives up on the revoke after 5 s, and still wipes", async () => {
    const s = await started();
    s.server.on("DELETE /devices/current", hang);
    const result = s.client.logout();
    await settle();
    expect(s.timers.delays).toContain(5000);
    s.timers.fire(5000);
    expect(await result).toEqual({ revoked: false, wiped: true, discardedWrites: 3 });
    expect(await probeMemoryStore(s.key)).toBeNull();
    expect(state(s)).toEqual({ state: "signed_out", reason: "logged_out" });
  });

  it("reports revoked false when the server refuses, and revoked true for a device it no longer knows", async () => {
    const s = await started();
    s.server.on("DELETE /devices/current", () => failure(503, "auth_unavailable"));
    expect(await s.client.logout()).toMatchObject({ revoked: false, wiped: true });
    const t = await started();
    t.server.on("DELETE /devices/current", () => failure(404, "device_not_found"));
    expect(await t.client.logout()).toMatchObject({ revoked: true });
  });

  it("reports revoked false when getToken fails", async () => {
    const s = setup({
      getToken: async () => {
        throw new Error("offline");
      },
    });
    await seed(s, "meta", [
      { name: "installation_id", value: "install-x" },
      { name: "device_id", value: DEVICE_ID },
    ]);
    expect(await s.client.logout()).toMatchObject({ revoked: false, wiped: true });
    expect(s.server.calls).toEqual([]);
  });

  it("reports wiped false when the adapter's delete leaves the store behind (a blocked delete), after clearing every table", async () => {
    const s = await started({
      adapter: {
        deleteStore: async () => undefined,
      },
    });
    const result = await s.client.logout();
    expect(result).toEqual({ revoked: true, wiped: false, discardedWrites: 3 });
    expect(await probeMemoryStore(s.key)).not.toBeNull();
    const store = await s.openStore();
    for (const table of Object.keys(TABLES)) {
      // opening the store again records schema_version in meta; nothing else may be left
      const rows = await store.read([table], (tx) => tx.getAll(table, null));
      expect(rows.filter((r) => r["name"] !== "schema_version"), table).toEqual([]);
    }
  });

  it("works on a client that never started, opening the store to find the installation", async () => {
    const s = setup();
    await seed(s, "meta", [
      { name: "installation_id", value: "install-x" },
      { name: "device_id", value: DEVICE_ID },
    ]);
    await seed(s, "outbox", [outboxRow("op-1", "queued")]);
    const result = await s.client.logout();
    expect(result).toEqual({ revoked: true, wiped: true, discardedWrites: 1 });
    expect(s.server.calls.find((c) => c.method === "DELETE")?.body).toEqual({ installation_id: "install-x" });
    expect(await probeMemoryStore(s.key)).toBeNull();
  });

  it("has nothing to revoke when the installation never registered", async () => {
    const s = setup();
    const result = await s.client.logout();
    expect(result).toEqual({ revoked: true, wiped: true, discardedWrites: 0 });
    expect(s.server.count("DELETE /devices/current")).toBe(0);
  });

  it("lets start() begin again with a new installation id", async () => {
    const s = await started();
    const first = (await metaOf(s))["installation_id"];
    await s.client.logout();
    await startAndSettle(s);
    expect(state(s).state).toBe("connecting");
    expect((await metaOf(s))["installation_id"]).not.toBe(first);
  });

  it("does not make a failed revoke fatal: an unauthorized logout call leaves the state at logged_out", async () => {
    const s = await started();
    s.server.on("DELETE /devices/current", () => failure(401, "unauthorized"));
    expect(await s.client.logout()).toMatchObject({ revoked: false, wiped: true });
    expect(state(s)).toEqual({ state: "signed_out", reason: "logged_out" });
  });
});

describe("resetLocalData", () => {
  it("drops the cache group and keeps the outbox, the hidden messages and the persistent meta", async () => {
    const s = setup();
    await seed(s, "rooms", [{ room_id: "room1", server: {}, local: {} }]);
    await seed(s, "tombstones", [{ room_id: "room2", version: 1 }]);
    await seed(s, "messages", [{ room_id: "room1", sequence: 1, id: "m1" }]);
    await seed(s, "outbox", [outboxRow("op-1", "queued")]);
    await seed(s, "hidden_messages", [{ room_id: "room1", message_id: "m0" }]);
    await seed(s, "meta", [{ name: "sync_cursor", value: "c1" }]);
    await startAndSettle(s);
    await s.client.resetLocalData();
    const store = await s.openStore();
    const counts = await store.read(Object.keys(TABLES), async (tx) =>
      Object.fromEntries(await Promise.all(["rooms", "tombstones", "messages", "outbox", "hidden_messages"].map(async (t) => [t, await tx.count(t)]))),
    );
    expect(counts).toEqual({ rooms: 0, tombstones: 0, messages: 0, outbox: 1, hidden_messages: 1 });
    const meta = await metaOf(s);
    expect(meta["sync_cursor"]).toBeUndefined();
    expect(meta["server"]).toBeUndefined();
    expect(meta["installation_id"]).toBeDefined();
    expect(meta["device_id"]).toBe(DEVICE_ID);
    expect(meta["user_id"]).toBe(USER_ID);
  });

  it("needs a started client", async () => {
    const s = setup();
    await expect(s.client.resetLocalData()).rejects.toThrow(/started/);
  });

  it("tells the services before the cache is cleared and after, and goes on when one throws", async () => {
    const events: string[] = [];
    const seen: string[] = [];
    const s = setup({
      services: [
        service("a", events, {
          onCacheReset: async (phase) => {
            // `before` still sees the cache; `after` sees it empty.
            const store = await s.openStore();
            seen.push(`${phase}:${await store.read(["rooms"], (tx) => tx.count("rooms"))}`);
            await store.close();
          },
        }),
        service("b", events, {
          onCacheReset: (phase) => {
            events.push(`reset ${phase}`);
            throw new Error("boom");
          },
        }),
        service("c", events),
      ],
    });
    await seed(s, "rooms", [{ room_id: "room1", server: {}, local: {} }]);
    await startAndSettle(s);
    await s.client.resetLocalData();
    expect(seen).toEqual(["before:1", "after:0"]);
    expect(events.filter((e) => e.startsWith("reset"))).toEqual(["reset before", "reset after"]);
    expect(s.logs.filter((l) => l.level === "error" && l.message.includes("cache reset"))).toHaveLength(2);
  });

  it("does not tell a stopped client's services (it has none running)", async () => {
    const calls: string[] = [];
    const s = setup({ services: [service("a", [], { onCacheReset: (phase) => void calls.push(phase) })] });
    await startAndSettle(s);
    await s.client.stop();
    await s.client.resetLocalData();
    expect(calls).toEqual([]);
  });
});

describe("the store", () => {
  const v2: StoreSchema = { version: 2, history: [...STORE_SCHEMA.history, { version: 2, tables: TABLES }] };

  it("moves to reload when another tab opens a newer store version, and start() does nothing", async () => {
    const events: string[] = [];
    const s = setup({ services: [service("a", events)] });
    await startAndSettle(s);
    const newer = await openMemoryStore(s.key, v2);
    cleanup.push(() => newer.close());
    await settle();
    expect(state(s)).toEqual({ state: "reload", reason: "versionchange" });
    expect(events).toEqual(["start a", "stop a"]);
    await s.client.start();
    expect(state(s).state).toBe("reload");
    await s.client.stop();
    expect(state(s).state).toBe("reload");
  });

  it("blocks with store_too_new, and keeps the data, when a newer store has queued writes", async () => {
    const s = setup();
    const newer = await openMemoryStore(s.key, v2);
    await newer.write(["outbox"], (tx) => tx.put("outbox", outboxRow("op-1", "queued")));
    await newer.close();
    await s.client.start();
    expect(state(s)).toMatchObject({ state: "blocked", error: { code: "store_too_new", action: "give_up" } });
    expect(state(s).reason).toBeUndefined();
    expect(state(s).error).toBeInstanceOf(NaradaError);
    expect(s.server.calls).toEqual([]);
    expect((await probeMemoryStore(s.key))?.outboxCount).toBe(1);
  });

  it("deletes and recreates a newer store whose outbox is empty (only the cache is lost)", async () => {
    const s = setup();
    const newer = await openMemoryStore(s.key, v2);
    await newer.close();
    await startAndSettle(s);
    expect(state(s)).toEqual({ state: "connecting" });
    expect((await probeMemoryStore(s.key))?.version).toBe(STORE_SCHEMA.version);
  });

  it("blocks, with the store error as the cause, when the store cannot be deleted (store_blocked)", async () => {
    const s = setup({
      adapter: {
        openStore: async () => {
          throw new StoreError("store_blocked", "another tab keeps the data of a signed-out user");
        },
      },
    });
    await s.client.start();
    expect(state(s)).toMatchObject({ state: "blocked", error: { code: "store_blocked", action: "give_up" } });
    expect(state(s).reason).toBeUndefined();
  });

  it("stays stopped and rejects when the store fails for another reason", async () => {
    const s = setup({
      adapter: {
        openStore: async () => {
          throw new Error("disk on fire");
        },
      },
    });
    await expect(s.client.start()).rejects.toThrow("disk on fire");
    expect(state(s)).toEqual({ state: "stopped" });
  });
});

describe("server paths", () => {
  it("calls the API under the normalized server URL's /api/v1", async () => {
    // FakeServer accepts only https://chat.example.com/api/v1/..., so this passes only if
    // "HTTPS://Chat.Example.com:443/" was normalized.
    const user = "path-user";
    const server = new FakeServer();
    server.on("GET /server", () => ok(serverInfo()));
    server.on("PUT /devices/current", () => ok({ id: DEVICE_ID }));
    server.on("POST /socket-ticket", () => ok({ ticket: "t", expires_at: "x", device_id: DEVICE_ID, socket_url: "wss://chat.example.com/socket", user_id: USER_ID, subject: user }));
    const client = createClientWith(
      { serverUrl: "HTTPS://Chat.Example.com:443/", user, getToken: async () => jwt(user), adapter: makeAdapter(server) },
      { random: () => 0 },
    );
    await client.start();
    await settle();
    expect(server.calls.map((c) => c.path)).toEqual(["/server", "/devices/current", "/socket-ticket"]);
    await client.logout();
  });
});
