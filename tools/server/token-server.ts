// The token server: `GET /token?subject=<subject>` on port 7357 answers with the minted token
// (the admin API's TokenResult: { token, token_type, expires_at, user_id, subject }).
//
//   NARADA_ADMIN_KEY=<key> node tools/server/token-server.ts
//
// The scenario runner (Group 12) imports `handleTokenRequest` and serves the same route on its own
// 7357 listener. Test use only: anyone who can reach the port can mint a token for any subject, so it
// listens on 127.0.0.1 unless TOKEN_SERVER_HOST says otherwise.

import http from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { AdminError } from "./admin.ts";
import { mintToken } from "./tokens.ts";
import type { TokenResult } from "./tokens.ts";

export const TOKEN_SERVER_PORT = 7357;

type Mint = (subject: string) => Promise<TokenResult>;

// Hosts run in browser pages on other origins, so the route allows any origin.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
  "access-control-allow-headers": "*",
};

function reply(res: ServerResponse, status: number, body?: unknown): void {
  const headers = { ...CORS, ...(body === undefined ? {} : { "content-type": "application/json" }) };
  res.writeHead(status, headers).end(body === undefined ? undefined : JSON.stringify(body));
}

/**
 * Handles `GET /token?subject=` (and its CORS preflight). Returns false, with nothing written, for
 * any other path, so a caller can serve its own routes next to it.
 */
export async function handleTokenRequest(req: IncomingMessage, res: ServerResponse, mint: Mint = mintToken): Promise<boolean> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/token") return false;
  if (req.method === "OPTIONS") {
    reply(res, 204);
    return true;
  }
  if (req.method !== "GET") {
    reply(res, 405, { error: "use GET" });
    return true;
  }
  const subject = url.searchParams.get("subject");
  if (subject === null || subject === "" || subject.length > 255) {
    reply(res, 400, { error: "subject is required (1 to 255 characters)" });
    return true;
  }
  try {
    reply(res, 200, await mint(subject));
  } catch (error) {
    // Say what failed, never the key.
    const status = error instanceof AdminError ? error.status : 500;
    console.error(`token-server: minting a token for ${subject} failed: ${error instanceof Error ? error.message : String(error)}`);
    reply(res, 502, { error: "could not mint a token", status });
  }
  return true;
}

export function createTokenServer(mint: Mint = mintToken): Server {
  return http.createServer((req, res) => {
    void handleTokenRequest(req, res, mint).then((handled) => {
      if (handled) return;
      if (req.url === "/health") reply(res, 200, { ok: true });
      else reply(res, 404, { error: "not found" });
    });
  });
}

if (import.meta.main) {
  const port = Number(process.env["TOKEN_SERVER_PORT"] ?? TOKEN_SERVER_PORT);
  const host = process.env["TOKEN_SERVER_HOST"] ?? "127.0.0.1";
  const server = createTokenServer();
  server.listen(port, host, () => {
    console.log(`token-server: http://${host}:${port}/token?subject=<subject>`);
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
}
