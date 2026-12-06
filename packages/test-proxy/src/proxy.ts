// The proxy as a whole: the forwarding server (HTTP and WebSocket upgrades) and the control API.

import http from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Rule } from "@narada/adapter-tests";
import { createControlServer } from "./control.ts";
import type { ProxyCore } from "./control.ts";
import { createHttpHandler } from "./http.ts";
import { RuleSet } from "./rules.ts";
import { createWsProxy } from "./ws.ts";

export interface ProxyOptions {
  /** The Narada server. Default `http://localhost:4000`. */
  upstream?: string;
  /** Port of the forwarding proxy. Default 4100; 0 picks a free one. */
  port?: number;
  /** Port of the control API. Default 4101; 0 picks a free one. */
  controlPort?: number;
  /** Address to listen on. Default `127.0.0.1`. */
  host?: string;
}

export interface RunningProxy {
  /** `http://<host>:<port>` of the forwarding proxy. */
  url: string;
  /** `http://<host>:<controlPort>` of the control API. */
  controlUrl: string;
  close(): Promise<void>;
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

function shutdown(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

export async function startProxy(options: ProxyOptions = {}): Promise<RunningProxy> {
  const upstream = new URL(options.upstream ?? "http://localhost:4000");
  const host = options.host ?? "127.0.0.1";
  const rules = new RuleSet();
  const ws = createWsProxy({ upstream, rules });

  const core: ProxyCore = {
    addRule(rule: Rule): string {
      const id = rules.add(rule);
      // `cut` and `inject_binary` act on the sockets that are open now; `cut` also stays in the set,
      // so that new sockets are cut too, until the rule is removed.
      if (rule.type === "cut") ws.cut(rule.code);
      else if (rule.type === "inject_binary") ws.injectBinary();
      return id;
    },
    removeRule: (id) => void rules.remove(id),
    clearRules: () => {
      rules.clear();
    },
    stats: () => ({ upgrades: ws.upgrades() }),
  };

  const proxy = http.createServer(createHttpHandler({ upstream, rules }));
  proxy.on("upgrade", (req, socket, head) => {
    ws.handleUpgrade(req, socket, head);
  });
  const control = createControlServer(core);

  const port = await listen(proxy, options.port ?? 4100, host);
  let controlPort: number;
  try {
    controlPort = await listen(control, options.controlPort ?? 4101, host);
  } catch (error) {
    await shutdown(proxy);
    throw error;
  }
  return {
    url: `http://${host}:${port}`,
    controlUrl: `http://${host}:${controlPort}`,
    async close() {
      ws.close();
      await Promise.all([shutdown(proxy), shutdown(control)]);
    },
  };
}
