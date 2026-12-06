// What the integration tests share: where the running pieces are, the seeded users and rooms, and a
// few calls to the real server. Everything is started by the `integration` job of CI:
// the server (4000), the proxy (4100, control 4101), the token server (7357), and `seed.ts`.

import { readFileSync } from "node:fs";
import WebSocket from "ws";

export const SERVER_URL = process.env["NARADA_URL"] ?? "http://localhost:4000";
export const PROXY_URL = process.env["PROXY_URL"] ?? "http://localhost:4100";
export const CONTROL_URL = process.env["PROXY_CONTROL_URL"] ?? "http://localhost:4101";
export const TOKEN_URL = process.env["TOKEN_SERVER_URL"] ?? "http://localhost:7357";

/** What tools/server/seed.ts wrote. */
export interface Seed {
  prefix: string;
  users: { alice: string; bob: string; carol: string; cold: string };
  rooms: { dm: string; group: string; coldRooms: string[] };
}

export function readSeed(): Seed {
  const file = new URL("../../../tools/server/.seed.json", import.meta.url);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Seed;
  } catch {
    throw new Error("tools/server/.seed.json is missing: run `node tools/server/seed.ts` first");
  }
}

/** A user token from the token server, the way a host gets one. */
export async function tokenFor(subject: string): Promise<string> {
  const response = await fetch(`${TOKEN_URL}/token?subject=${encodeURIComponent(subject)}`);
  if (!response.ok) throw new Error(`the token server answered ${response.status} for ${subject}`);
  return ((await response.json()) as { token: string }).token;
}

/** A call to the client API of the real server; `base` is the server or the proxy. */
export async function api<T = unknown>(
  base: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; json: T }> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const response = await fetch(`${base}/api/v1${path}`, init);
  const text = await response.text();
  return { status: response.status, json: (text === "" ? undefined : JSON.parse(text)) as T };
}

/** Registers a device for the token's user and returns its id. */
export async function registerDevice(token: string, installationId: string): Promise<string> {
  const { status, json } = await api<{ data: { id: string } }>(SERVER_URL, "PUT", "/devices/current", token, {
    installation_id: installationId,
    platform: "web",
  });
  if (status !== 200) throw new Error(`registering the device answered ${status}`);
  return json.data.id;
}

export interface Ticket {
  ticket: string;
  socket_url: string;
  user_id: string;
}

export async function getTicket(token: string, deviceId: string, base = SERVER_URL): Promise<Ticket> {
  const { status, json } = await api<{ data: Ticket }>(base, "POST", "/socket-ticket", token, { device_id: deviceId });
  if (status !== 200) throw new Error(`the ticket call answered ${status}`);
  return json.data;
}

/** The protocols phoenix.js sends: `phoenix` and the ticket as base64url without padding. */
export function ticketProtocols(ticket: string): string[] {
  return ["phoenix", `base64url.bearer.phx.${Buffer.from(ticket).toString("base64url")}`];
}

/** Opens a socket with the `ws` package at the ticket's `socket_url`. Rejects with the HTTP status of a refused upgrade. */
export function openSocket(ticket: Ticket): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${ticket.socket_url}/websocket?vsn=2.0.0`, ticketProtocols(ticket.ticket));
    socket.once("open", () => {
      resolve(socket);
    });
    socket.once("error", reject);
    socket.once("unexpected-response", (_request, response) => {
      reject(new Error(`upgrade refused with status ${response.statusCode}`));
    });
  });
}

/** Posts a text message into a room as `sender`, through the admin API (not rate limited). */
export async function adminPostText(roomId: string, sender: string, body: string): Promise<void> {
  const key = process.env["NARADA_ADMIN_KEY"];
  if (key === undefined || key === "") throw new Error("NARADA_ADMIN_KEY is not set");
  const response = await fetch(`${SERVER_URL}/admin/v1/rooms/${roomId}/messages`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ type: "text", body, sender_subject: sender, client_message_id: crypto.randomUUID() }),
  });
  if (response.status !== 201) throw new Error(`the admin message call answered ${response.status}`);
}

export const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(condition: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await pause(25);
  }
}
