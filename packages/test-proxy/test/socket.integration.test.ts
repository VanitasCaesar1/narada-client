import { describe } from "vitest";
import { socketSuite } from "@narada/adapter-tests";
import { vitestHost } from "@narada/adapter-tests/vitest";
import { BrowserWebSocket } from "@narada/web";
import { createProxyControl } from "../src/control.ts";
import { CONTROL_URL, SERVER_URL, api, getTicket, readSeed, registerDevice, tokenFor } from "./stack.ts";

// The socket conformance suite against the real server and the test proxy, with the web adapter's
// WebSocket on Node's built-in client. The ticket is fetched from the server directly; its
// `socket_url` points at the proxy (the Compose override sets NARADA_PUBLIC_URL).

const seed = readSeed();
const token = await tokenFor(seed.users.alice);
const deviceId = await registerDevice(token, `suite-${seed.prefix}`);
const info = await api<{ data: { limits: { socket_max_frame_bytes: number } } }>(SERVER_URL, "GET", "/server", token);
const maxFrameBytes = info.json.data.limits.socket_max_frame_bytes;

describe("socket suite: web adapter, real server, test proxy", () => {
  socketSuite(vitestHost(), {
    WebSocket: BrowserWebSocket,
    getTicket: async () => {
      const { ticket, socket_url } = await getTicket(token, deviceId);
      return { ticket, socket_url };
    },
    proxy: createProxyControl(CONTROL_URL),
    maxFrameBytes,
  });
});
