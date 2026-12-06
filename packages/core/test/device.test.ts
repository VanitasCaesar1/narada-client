import { describe, expect, it } from "vitest";
import { ensureInstallationId, obtainTicket, registerDevice } from "../src/device";
import type { DeviceDeps } from "../src/device";
import { Http } from "../src/http";
import { createLogFactory } from "../src/log";
import { readMeta } from "../src/meta";
import { openMemoryStore } from "../src/store/memory";
import { STORE_SCHEMA } from "../src/store/schema";
import { DEVICE_ID, FakeServer, SERVER, USER_ID, failure, jwt, makeAdapter, ok, uniqueUser } from "./helpers";

const NEW_DEVICE = "00000000-0000-4000-8000-0000000000d2";

async function rig(): Promise<{ server: FakeServer; deps: DeviceDeps; store: Awaited<ReturnType<typeof openMemoryStore>>; user: string }> {
  const user = uniqueUser();
  const server = new FakeServer();
  const adapter = makeAdapter(server);
  const log = createLogFactory({ logger: () => undefined })("device");
  const http = new Http({ serverUrl: SERVER, user, adapter, getToken: async () => jwt(user), log, onFatal: () => undefined });
  const store = await openMemoryStore(`device-${user}`, STORE_SCHEMA);
  const ticket = (deviceId: string): Response =>
    ok({ ticket: "t", expires_at: "2030-01-01T00:00:00Z", device_id: deviceId, socket_url: "wss://chat.example.com/socket", user_id: USER_ID, subject: user });
  server.on("PUT /devices/current", () => ok({ id: DEVICE_ID }));
  server.on("POST /socket-ticket", (call) => ticket((call.body as { device_id: string }).device_id));
  return { server, deps: { http, store, adapter, log }, store, user };
}

describe("ensureInstallationId", () => {
  it("makes the id once and keeps it", async () => {
    const { store } = await rig();
    let n = 0;
    const adapter = { randomUUID: () => `id-${++n}` };
    expect(await ensureInstallationId(store, adapter)).toBe("id-1");
    expect(await ensureInstallationId(store, adapter)).toBe("id-1");
    expect(await readMeta(store, "installation_id")).toBe("id-1");
    expect(n).toBe(1);
  });
});

describe("obtainTicket", () => {
  it("registers the device when meta.device_id is missing, then asks for the ticket with its id", async () => {
    const { server, deps, store } = await rig();
    const outcome = await obtainTicket(deps, "install-1");
    expect(outcome).toMatchObject({ kind: "ticket", ticket: { device_id: DEVICE_ID } });
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PUT /devices/current", "POST /socket-ticket"]);
    expect(server.calls[0]?.body).toEqual({ installation_id: "install-1", platform: "web" });
    expect(server.calls[1]?.body).toEqual({ device_id: DEVICE_ID });
    expect(await readMeta(store, "device_id")).toBe(DEVICE_ID);
  });

  it("goes straight to the ticket when the device is already known", async () => {
    const { server, deps, store } = await rig();
    await store.write(["meta"], (tx) => tx.put("meta", { name: "device_id", value: DEVICE_ID }));
    await obtainTicket(deps, "install-1");
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /socket-ticket"]);
  });

  it("confirms a device_revoked with PUT /devices/current and retries the ticket with the returned id", async () => {
    const { server, deps, store } = await rig();
    await store.write(["meta"], (tx) => tx.put("meta", { name: "device_id", value: DEVICE_ID }));
    server.queue("POST /socket-ticket", failure(403, "device_revoked"));
    server.on("PUT /devices/current", () => ok({ id: NEW_DEVICE }));
    const outcome = await obtainTicket(deps, "install-1");
    expect(outcome).toMatchObject({ kind: "ticket", ticket: { device_id: NEW_DEVICE } });
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /socket-ticket", "PUT /devices/current", "POST /socket-ticket"]);
    expect(server.calls[1]?.body).toMatchObject({ installation_id: "install-1" });
    expect(await readMeta(store, "device_id")).toBe(NEW_DEVICE);
  });

  it("proves the revocation when the confirming PUT is refused with device_revoked", async () => {
    const { server, deps, store } = await rig();
    await store.write(["meta"], (tx) => tx.put("meta", { name: "device_id", value: DEVICE_ID }));
    server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    expect(await obtainTicket(deps, "install-1")).toEqual({ kind: "revoked" });
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["POST /socket-ticket", "PUT /devices/current"]);
  });

  it("treats a device_revoked from the first registration as revoked", async () => {
    const { server, deps } = await rig();
    server.on("PUT /devices/current", () => failure(403, "device_revoked"));
    expect(await obtainTicket(deps, "install-1")).toEqual({ kind: "revoked" });
    expect(server.count("POST /socket-ticket")).toBe(0);
  });

  it("treats a second device_revoked from the retried ticket call as revoked", async () => {
    const { server, deps } = await rig();
    server.on("POST /socket-ticket", () => failure(403, "device_revoked"));
    expect(await obtainTicket(deps, "install-1")).toEqual({ kind: "revoked" });
    expect(server.count("PUT /devices/current")).toBe(2);
    expect(server.count("POST /socket-ticket")).toBe(2);
  });

  it("throws other errors for the caller to retry or handle", async () => {
    const { server, deps } = await rig();
    server.on("POST /socket-ticket", () => failure(429, "rate_limited", { retry_after: 3 }));
    await expect(obtainTicket(deps, "install-1")).rejects.toMatchObject({ code: "rate_limited" });
    server.on("PUT /devices/current", () => failure(503, "auth_unavailable"));
    const second = await rig();
    second.server.on("PUT /devices/current", () => failure(503, "auth_unavailable"));
    await expect(obtainTicket(second.deps, "install-1")).rejects.toMatchObject({ code: "auth_unavailable" });
    expect(await readMeta(second.store, "device_id")).toBeUndefined();
  });
});

describe("registerDevice", () => {
  it("sends the platform of the adapter", async () => {
    const { server, deps } = await rig();
    await registerDevice({ ...deps, adapter: { platform: "android" } }, "install-1");
    expect(server.calls[0]?.body).toEqual({ installation_id: "install-1", platform: "android" });
  });
});
