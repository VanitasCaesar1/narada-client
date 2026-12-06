// Device registration and the socket ticket, with the `device_revoked` handling (see the design,
// "Client lifecycle", steps 5 and 6 of the network phase).

import type { components } from "@narada/protocol";
import type { RuntimeAdapter } from "./adapter";
import { NaradaError } from "./errors";
import type { Http, RequestOptions } from "./http";
import type { Logger } from "./log";
import { getMeta, readMeta, writeMeta } from "./meta";
import type { Store } from "./store/types";

export type SocketTicket = components["schemas"]["SocketTicket"];
type Device = components["schemas"]["Device"];

/** The installation id of this app installation; made once and kept in the persistent group. */
export async function ensureInstallationId(store: Store, adapter: Pick<RuntimeAdapter, "randomUUID">): Promise<string> {
  return store.write(["meta"], async (tx) => {
    const stored = await getMeta<string>(tx, "installation_id");
    if (typeof stored === "string" && stored !== "") return stored;
    const id = adapter.randomUUID();
    await tx.put("meta", { name: "installation_id", value: id });
    return id;
  });
}

export interface DeviceDeps {
  http: Http;
  store: Store;
  adapter: Pick<RuntimeAdapter, "platform">;
  log: Logger;
}

/** PUT /devices/current; a 200 writes the returned id to `meta.device_id`. */
export async function registerDevice(deps: DeviceDeps, installationId: string, opts?: RequestOptions): Promise<string> {
  const device = await deps.http.put<Device>("/devices/current", {
    ...opts,
    body: { installation_id: installationId, platform: deps.adapter.platform },
  });
  await writeMeta(deps.store, "device_id", device.id);
  return device.id;
}

export type TicketOutcome = { kind: "ticket"; ticket: SocketTicket } | { kind: "revoked" };

function isDeviceRevoked(err: unknown): err is NaradaError {
  return err instanceof NaradaError && err.code === "device_revoked";
}

/**
 * Steps 5 and 6: registers the device when `meta.device_id` is missing, then asks for a ticket.
 *
 * When the ticket call says `device_revoked`, the device may only be unknown to the server (its
 * database was reset), so the SDK first confirms with `PUT /devices/current` for the same
 * installation: a 200 gives the new id and the ticket call is retried once. A `device_revoked` from
 * that PUT proves the revocation (the result is `revoked`, and the caller wipes). A second
 * `device_revoked` from the retried ticket call counts the same: the server has just accepted the
 * device and refuses it again, and a loop of re-registrations helps nobody.
 *
 * Other errors (network, rate limits, a suspended account) are thrown for the caller to handle.
 */
export async function obtainTicket(deps: DeviceDeps, installationId: string, opts?: RequestOptions): Promise<TicketOutcome> {
  let deviceId = await readMeta<string>(deps.store, "device_id");
  if (typeof deviceId !== "string" || deviceId === "") {
    try {
      deviceId = await registerDevice(deps, installationId, opts);
    } catch (err) {
      if (isDeviceRevoked(err)) return { kind: "revoked" };
      throw err;
    }
  }
  const ask = (id: string): Promise<SocketTicket> =>
    deps.http.post<SocketTicket>("/socket-ticket", { ...opts, body: { device_id: id } });
  try {
    return { kind: "ticket", ticket: await ask(deviceId) };
  } catch (err) {
    if (!isDeviceRevoked(err)) throw err;
  }
  deps.log.info("the ticket call said device_revoked; confirming with the device registration");
  try {
    deviceId = await registerDevice(deps, installationId, opts);
  } catch (err) {
    if (isDeviceRevoked(err)) return { kind: "revoked" };
    throw err;
  }
  try {
    return { kind: "ticket", ticket: await ask(deviceId) };
  } catch (err) {
    if (isDeviceRevoked(err)) return { kind: "revoked" };
    throw err;
  }
}
