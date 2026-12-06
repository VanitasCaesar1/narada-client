// A small client of the admin API (`/admin/v1`, see packages/protocol/server/openapi-admin.yaml).
// The key is sent as `Authorization: Bearer <key>`. Only this directory and the demo host use it:
// hosts under test never see the key.

import type { adminComponents } from "@narada/protocol";

export type RoomAdmin = adminComponents["schemas"]["RoomAdmin"];
export type TokenResult = adminComponents["schemas"]["TokenResult"];

export const DEFAULT_SERVER_URL = "http://localhost:4000";

/** A non-2xx answer of the admin API. */
export class AdminError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code: string | undefined) {
    super(message);
    this.name = "AdminError";
    this.status = status;
    this.code = code;
  }
}

export interface AdminClientOptions {
  /** The server's address, without a path. Default `http://localhost:4000`. */
  url?: string;
  key: string;
  fetch?: typeof fetch;
}

export interface AdminClient {
  /** Sends a request and returns the parsed JSON body and the status. Throws `AdminError` on a non-2xx status. */
  request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  mintToken(subject: string): Promise<TokenResult>;
  /** Creates the room with this key, or updates it. */
  upsertRoom(externalKey: string, body: Record<string, unknown>): Promise<RoomAdmin>;
  putMember(roomId: string, subject: string, body?: Record<string, unknown>): Promise<void>;
  postMessage(roomId: string, body: Record<string, unknown>): Promise<void>;
}

export function createAdminClient(options: AdminClientOptions): AdminClient {
  const base = (options.url ?? DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch;

  async function request(method: string, path: string, body?: unknown): Promise<{ status: number; body: unknown }> {
    const headers: Record<string, string> = { authorization: `Bearer ${options.key}`, accept: "application/json" };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(body);
    }
    const response = await doFetch(`${base}/admin/v1${path}`, init);
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : (JSON.parse(text) as unknown);
    } catch {
      parsed = text;
    }
    if (!response.ok) {
      const code = (parsed as { error?: { code?: unknown } } | undefined)?.error?.code;
      throw new AdminError(
        `${method} /admin/v1${path} answered ${response.status}${typeof code === "string" ? ` ${code}` : ""}`,
        response.status,
        typeof code === "string" ? code : undefined,
      );
    }
    return { status: response.status, body: parsed };
  }

  async function data<T>(method: string, path: string, body?: unknown): Promise<T> {
    return ((await request(method, path, body)).body as { data: T }).data;
  }

  return {
    request,
    mintToken: (subject) => data<TokenResult>("POST", "/tokens", { subject }),
    upsertRoom: (externalKey, body) => data<RoomAdmin>("PUT", `/rooms/by-key/${encodeURIComponent(externalKey)}`, body),
    async putMember(roomId, subject, body = {}) {
      await request("PUT", `/rooms/${encodeURIComponent(roomId)}/members/${encodeURIComponent(subject)}`, body);
    },
    async postMessage(roomId, body) {
      await request("POST", `/rooms/${encodeURIComponent(roomId)}/messages`, body);
    },
  };
}

/** The admin client from the environment: `NARADA_ADMIN_KEY` (required) and `NARADA_URL` (default `http://localhost:4000`). */
export function adminClientFromEnv(env: NodeJS.ProcessEnv = process.env): AdminClient {
  const key = env["NARADA_ADMIN_KEY"];
  if (key === undefined || key === "") throw new Error("NARADA_ADMIN_KEY is not set");
  return createAdminClient({ key, url: env["NARADA_URL"] ?? DEFAULT_SERVER_URL });
}
