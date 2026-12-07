// The HTTP half of the proxy: forwards each request to the upstream server and applies the rules
// that answer, delay or swallow it (delay, respond, fail_ticket, drop_response).

import http from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { pathOf } from "./rules.ts";
import type { Answer, RuleSet } from "./rules.ts";

/** Headers that belong to one connection and are never passed on. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function forwardable(headers: IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && !HOP_BY_HOP.has(name)) out[name] = value;
  }
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The CORS headers the server puts on every answer to a request that has an `Origin` (the server's
 * `NaradaWeb.CORS`). An answer the proxy makes up has to carry them too: a page on another origin
 * cannot read a response without them, and sees a network error instead of the status and the body.
 */
export function corsHeaders(origin: string | undefined): Record<string, string> {
  if (origin === undefined) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization,content-type",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-max-age": "600",
    "access-control-expose-headers": "retry-after, x-request-id",
    vary: "origin",
  };
}

function send(res: ServerResponse, answer: Answer, origin?: string): void {
  res.writeHead(answer.status, { ...corsHeaders(origin), ...answer.headers });
  res.end(answer.body ?? undefined);
}

function gatewayError(res: ServerResponse, message: string, origin?: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  send(
    res,
    {
      status: 502,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ error: { code: "bad_gateway", message, status: 502, details: {} } }),
    },
    origin,
  );
}

export function createHttpHandler(options: { upstream: URL; rules: RuleSet }): RequestListener {
  const { upstream, rules } = options;

  function forward(req: IncomingMessage, res: ServerResponse, dropResponse: boolean): void {
    const proxied = http.request(
      {
        host: upstream.hostname,
        port: upstream.port === "" ? 80 : Number(upstream.port),
        method: req.method,
        path: req.url,
        headers: forwardable(req.headers),
        agent: false,
      },
      (reply) => {
        if (dropResponse) {
          // The server has handled the request: read the answer to its end, then hang up on the client.
          reply.resume();
          reply.once("end", () => {
            req.socket.destroy();
          });
          return;
        }
        res.writeHead(reply.statusCode ?? 502, forwardable(reply.headers));
        reply.pipe(res);
      },
    );
    proxied.on("error", (error) => {
      gatewayError(res, `could not reach the upstream server: ${error.message}`, req.headers.origin);
    });
    // A client that goes away takes its upstream request with it.
    res.on("close", () => {
      if (!res.writableFinished) proxied.destroy();
    });
    req.pipe(proxied);
  }

  return (req, res) => {
    const method = req.method ?? "GET";
    const plan = rules.planHttp(method, pathOf(req.url ?? "/"));
    const run = async (): Promise<void> => {
      if (plan.delayMs > 0) await sleep(plan.delayMs);
      if (res.destroyed) return;
      if (plan.answer !== null) {
        // The request body is not needed, but it has to be read for the connection to be reused.
        req.resume();
        send(res, plan.answer, req.headers.origin);
        return;
      }
      forward(req, res, plan.dropResponse);
    };
    void run();
  };
}
