// A fake admin API for the tests: checks the bearer key, keeps rooms by key, mints tokens.

import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeAdmin {
  url: string;
  key: string;
  /** Every request as `METHOD path`, in order. */
  log: string[];
  rooms: Map<string, { id: string; body: Record<string, unknown> }>;
  close(): Promise<void>;
}

export async function startFakeAdmin(options: { mint?: "ok" | "refuse" } = {}): Promise<FakeAdmin> {
  const key = "test-admin-key";
  const log: string[] = [];
  const rooms = new Map<string, { id: string; body: Record<string, unknown> }>();
  let counter = 0;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const send = (status: number, body: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      };
      const path = req.url ?? "";
      log.push(`${req.method} ${path}`);
      if (req.headers.authorization !== `Bearer ${key}`) {
        send(401, { error: { code: "unauthorized", message: "no", status: 401, details: {} } });
        return;
      }
      const body = chunks.length === 0 ? {} : (JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
      const room = /^\/admin\/v1\/rooms\/by-key\/([^/]+)$/.exec(path);
      if (req.method === "PUT" && room?.[1] !== undefined) {
        const externalKey = decodeURIComponent(room[1]);
        const existing = rooms.get(externalKey);
        const id = existing?.id ?? `00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;
        rooms.set(externalKey, { id, body });
        send(existing === undefined ? 201 : 200, { data: { id, external_key: externalKey, kind: body["kind"], members: [] } });
        return;
      }
      if (req.method === "POST" && path === "/admin/v1/tokens") {
        if (options.mint === "refuse") {
          send(403, { error: { code: "token_mint_disabled", message: "no", status: 403, details: {} } });
          return;
        }
        const subject = String(body["subject"]);
        send(201, {
          data: { token: `token-for-${subject}`, token_type: "Bearer", expires_at: "2030-01-01T00:00:00.000000Z", user_id: "user1", subject },
        });
        return;
      }
      send(404, { error: { code: "not_found", message: "no", status: 404, details: {} } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    key,
    log,
    rooms,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  };
}
