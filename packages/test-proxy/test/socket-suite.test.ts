import { afterAll, beforeAll, describe } from "vitest";
import { socketSuite } from "@narada/adapter-tests";
import type { ProxyControl } from "@narada/adapter-tests";
import { vitestHost } from "@narada/adapter-tests/vitest";
import { BrowserWebSocket } from "@narada/web";
import { createProxyControl } from "../src/control.ts";
import { startProxy } from "../src/proxy.ts";
import type { RunningProxy } from "../src/proxy.ts";
import { startFakeUpstream } from "./fake-upstream.ts";
import type { FakeUpstream } from "./fake-upstream.ts";

// The conformance suite of `@narada/adapter-tests` with the web adapter's WebSocket on Node's
// built-in client, against the proxy and a fake Phoenix-like server. It checks the proxy against the
// suite's expectations (close codes 1000, 1006 and 1009, order, binary frames) without Docker; the
// same suite runs against the real server in socket.integration.test.ts.

let upstream: FakeUpstream;
let proxy: RunningProxy;
const control = (): ProxyControl => createProxyControl(proxy.controlUrl);

beforeAll(async () => {
  upstream = await startFakeUpstream();
  proxy = await startProxy({ upstream: upstream.url, port: 0, controlPort: 0 });
  upstream.socketUrl = `${proxy.url.replace("http:", "ws:")}/socket`;
});

afterAll(async () => {
  await proxy.close();
  await upstream.close();
});

describe("socket suite: web adapter on Node's WebSocket, test proxy, fake server", () => {
  socketSuite(vitestHost(), {
    WebSocket: BrowserWebSocket,
    getTicket: async () => {
      const response = await fetch(`${upstream.url}/api/v1/socket-ticket`, { method: "POST", body: "{}" });
      const { data } = (await response.json()) as { data: { ticket: string; socket_url: string } };
      return data;
    },
    // The proxy's address is known only once the tests run, so each call looks it up.
    proxy: {
      add: (rule) => control().add(rule),
      remove: (id) => control().remove(id),
      clear: () => control().clear(),
      stats: () => control().stats(),
    },
  });
});
