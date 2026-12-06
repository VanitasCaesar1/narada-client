// The Node host: the web adapter on fake-indexeddb and the `ws` package, for the fast scenario run
// (design, Testing → "Hosts"). It runs in the same process as the runner and talks to it over the
// same WebSocket protocol as a browser page, so the host code is exercised exactly as there.
//
// Importing this file installs fake-indexeddb as the global `indexedDB`.

import "fake-indexeddb/auto";
import WebSocket from "ws";
import { createWebSocketLike, webAdapter } from "@narada/web";
import type { RuntimeAdapter } from "@narada/core/adapter";
import { bridge } from "./bridge.ts";
import type { BridgeSocket } from "./bridge.ts";
import { Host } from "./host.ts";
import type { HostEnv } from "./host.ts";

// Node ships an experimental localStorage that warns until it is given a file; the web store uses
// localStorage for one flag. A plain in-memory one is quiet.
const data = new Map<string, string>();
const memoryStorage: Storage = {
  get length() {
    return data.size;
  },
  clear: () => data.clear(),
  getItem: (key) => data.get(key) ?? null,
  key: (index) => [...data.keys()][index] ?? null,
  removeItem: (key) => {
    data.delete(key);
  },
  setItem: (key, value) => {
    data.set(key, String(value));
  },
};
Object.defineProperty(globalThis, "localStorage", { value: memoryStorage, configurable: true, writable: true });

type NativeSocketConstructor = ReturnType<Parameters<typeof createWebSocketLike>[0]>;

const FORBIDDEN_UPLOAD_HEADERS = new Set(["content-length", "host", "connection", "transfer-encoding"]);

/** An upload with `fetch`: Node has no XMLHttpRequest. Progress jumps from 0 to the total, as on NitroUI. */
const fetchUpload: RuntimeAdapter["upload"] = async (target, body, onProgress, signal) => {
  const blob = body as Blob;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(target.headers)) if (!FORBIDDEN_UPLOAD_HEADERS.has(name.toLowerCase())) headers[name] = value;
  onProgress(0, blob.size);
  const response = await fetch(target.url, { method: "PUT", headers, body: blob, signal });
  await response.arrayBuffer();
  onProgress(blob.size, blob.size);
  return { status: response.status };
};

export function nodeAdapter(): RuntimeAdapter {
  const base = webAdapter({ name: "node" });
  const { tabs: _tabs, ...rest } = base;
  void _tabs;
  return {
    ...rest,
    WebSocket: createWebSocketLike(() => WebSocket as unknown as NativeSocketConstructor),
    upload: fetchUpload,
    // One process, one client per store: no leader lock and no bus.
  };
}

export interface NodeHostOptions {
  id?: string;
  /** The address the client uses (the test proxy). */
  serverUrl: string;
  /** `http://127.0.0.1:<port>` of the runner. */
  tokenUrl: string;
  /** `ws://127.0.0.1:<port>/host` of the runner. */
  runnerUrl: string;
}

export function nodeHostEnv(options: NodeHostOptions): HostEnv {
  return {
    id: options.id ?? "a",
    kind: "node",
    serverUrl: options.serverUrl,
    tokenUrl: options.tokenUrl,
    newAdapter: nodeAdapter,
    capabilities: { tabs: false, selfRestart: true },
  };
}

/** Starts a Node host and connects it to the runner. `close` ends the client and the connection. */
export async function startNodeHost(options: NodeHostOptions): Promise<{ host: Host; close(): Promise<void> }> {
  const env = nodeHostEnv(options);
  const host = new Host(env);
  const socket = new WebSocket(options.runnerUrl);
  await bridge(socket as unknown as BridgeSocket, host, { kind: env.kind, capabilities: env.capabilities });
  return {
    host,
    async close() {
      try {
        await host.handle({ step: -1, scenario: "shutdown", action: "close", args: {} });
      } finally {
        socket.close();
      }
    },
  };
}
