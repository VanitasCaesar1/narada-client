// The control API (port 4101) and its client. Tests and the scenario runner add and remove rules
// over HTTP; `createProxyControl` is the `ProxyControl` of `@narada/adapter-tests` on top of it.
//
//   POST /rules          body: a Rule      → 201 { id }
//   DELETE /rules/{id}                     → 204 (also for an id that is gone: one-shot rules remove themselves)
//   DELETE /rules                          → 204
//   GET /stats                             → { upgrades }
//   GET /health                            → { ok: true }

import http from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { ProxyControl, Rule } from "@narada/adapter-tests";
import { RuleError, parseRule } from "./rules.ts";

/** What the control API drives. */
export interface ProxyCore {
  addRule(rule: Rule): string;
  removeRule(id: string): void;
  clearRules(): void;
  stats(): { upgrades: number };
}

const MAX_BODY_BYTES = 1_000_000;

function reply(res: ServerResponse, status: number, body?: unknown): void {
  if (body === undefined) {
    res.writeHead(status).end();
    return;
  }
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw new RuleError("the body is too large");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new RuleError("the body is not JSON");
  }
}

export function createControlServer(core: ProxyCore): Server {
  return http.createServer((req, res) => {
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    const handle = async (): Promise<void> => {
      if (method === "GET" && path === "/health") return reply(res, 200, { ok: true });
      if (method === "GET" && path === "/stats") return reply(res, 200, core.stats());
      if (method === "POST" && path === "/rules") {
        const id = core.addRule(parseRule(await readJson(req)));
        return reply(res, 201, { id });
      }
      if (method === "DELETE" && path === "/rules") {
        core.clearRules();
        return reply(res, 204);
      }
      const one = /^\/rules\/([^/]+)$/.exec(path);
      if (method === "DELETE" && one?.[1] !== undefined) {
        core.removeRule(decodeURIComponent(one[1]));
        return reply(res, 204);
      }
      return reply(res, 404, { error: "not found" });
    };
    handle().catch((error: unknown) => {
      if (error instanceof RuleError) reply(res, 400, { error: error.message });
      else reply(res, 500, { error: "internal error" });
    });
  });
}

/** A `ProxyControl` that talks to a control API at `baseUrl` (for example `http://localhost:4101`). */
export function createProxyControl(baseUrl: string): ProxyControl {
  const base = baseUrl.replace(/\/+$/, "");

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.headers = { "content-type": "application/json" };
      init.body = JSON.stringify(body);
    }
    const response = await fetch(`${base}${path}`, init);
    const text = await response.text();
    if (!response.ok) throw new Error(`proxy control ${method} ${path} answered ${response.status}: ${text}`);
    return text === "" ? undefined : (JSON.parse(text) as unknown);
  }

  return {
    async add(rule) {
      const result = (await call("POST", "/rules", rule)) as { id: string };
      return result.id;
    },
    async remove(id) {
      await call("DELETE", `/rules/${encodeURIComponent(id)}`);
    },
    async clear() {
      await call("DELETE", "/rules");
    },
    async stats() {
      return (await call("GET", "/stats")) as { upgrades: number };
    },
  };
}
