// The host page of the browser runs (design, Testing → "Hosts"): the web adapter on the browser's real
// IndexedDB, WebSocket and Web Locks, driven by the runner over a WebSocket. The page URL says who it
// is and where everything is; the runner restarts it with `page.reload()` and the page says hello again.
//
//   http://localhost:4173/?id=a                       the defaults below
//   ?id=b&runner=ws://localhost:7357/host&token=http://localhost:7357&server=http://localhost:4100
//
// Tabs of one browser context share the store and the leader lock: that is how two pages (`a`, `b`)
// are two tabs of one app.

import { webAdapter } from "@narada/web";
import { bridge } from "../src/bridge.ts";
import type { BridgeSocket } from "../src/bridge.ts";
import { Host } from "../src/host.ts";

declare global {
  interface Window {
    /** The host, for a person with the dev tools open. */
    __host?: Host;
    /** Installed by the browser driver (playwright/controller.ts) to make this page report itself hidden. */
    __setHidden?: (hidden: boolean) => void;
  }
}

const params = new URLSearchParams(location.search);
const id = params.get("id") ?? "a";
const runnerUrl = params.get("runner") ?? "ws://localhost:7357/host";
const tokenUrl = params.get("token") ?? "http://localhost:7357";
const serverUrl = params.get("server") ?? "http://localhost:4100";

const statusEl = document.getElementById("status");
const say = (text: string): void => {
  console.log(`[host ${id}] ${text}`);
  if (statusEl !== null) statusEl.textContent = `host ${id}: ${text}`;
  document.title = `host ${id}: ${text}`;
};

const capabilities = { tabs: true, selfRestart: false };
const host = new Host({
  id,
  kind: "browser",
  serverUrl,
  tokenUrl,
  // One adapter per client: the tab bus is bound to the client's storage key.
  newAdapter: () => webAdapter({ name: `web-${id}` }),
  capabilities,
});
window.__host = host;

say(`connecting to ${runnerUrl}`);
const socket = new WebSocket(runnerUrl);
bridge(socket as unknown as BridgeSocket, host, {
  kind: "browser",
  capabilities,
  onClose: () => {
    say("the runner closed the connection");
  },
}).then(
  () => {
    say("connected to the runner");
  },
  (error: unknown) => {
    say(`could not connect: ${error instanceof Error ? error.message : String(error)}`);
  },
);
