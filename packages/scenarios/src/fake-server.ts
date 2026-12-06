// A fake of the few HTTP routes a client needs to start and to try a send, for the tests of the host
// and for the fixture writer (scripts/dump-fixture.ts). No network: `fetch` answers from memory.
// It is not the Narada server; the scenarios run against the real one.

const SERVER = "https://chat.example.com";
const USER_ID = "00000000-0000-4000-8000-000000000001";
const DEVICE_ID = "00000000-0000-4000-8000-0000000000d1";

export const FAKE_SERVER_URL = SERVER;

const b64url = (text: string): string => Buffer.from(text, "utf8").toString("base64url");

/** An unsigned JWT with the given subject (the client reads the claims and never checks the signature). */
export function fakeJwt(sub: string): string {
  return `${b64url('{"alg":"none","typ":"JWT"}')}.${b64url(JSON.stringify({ sub }))}.c2lnbmF0dXJl`;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function failure(status: number, code: string): Response {
  return json(status, { error: { code, message: `fixed message for ${code}`, status, details: {} } });
}

export interface FakeServerOptions {
  /** What `POST /rooms/{id}/messages` answers with: an error code and status. Default `internal` 500. */
  sendFailure?: { status: number; code: string };
}

export class FakeNaradaServer {
  /** Every request, as "METHOD /path". */
  readonly calls: string[] = [];
  sendFailure: { status: number; code: string };
  private readonly user: string;

  constructor(user: string, options: FakeServerOptions = {}) {
    this.user = user;
    this.sendFailure = options.sendFailure ?? { status: 500, code: "internal" };
  }

  count(route: string): number {
    return this.calls.filter((c) => c === route).length;
  }

  readonly fetch: typeof fetch = (input, init) => {
    const url = String(input);
    const prefix = `${SERVER}/api/v1`;
    if (!url.startsWith(prefix)) return Promise.reject(new TypeError(`unexpected URL ${url}`));
    const path = url.slice(prefix.length).split("?")[0] ?? "";
    const route = `${init?.method ?? "GET"} ${path}`;
    this.calls.push(route);
    const answer = (): Response => {
      if (route === "GET /server") return json(200, { data: serverInfo() });
      if (route === "PUT /devices/current") return json(200, { data: { id: DEVICE_ID, installation_id: "x", platform: "web", active: true } });
      if (route === "POST /socket-ticket") {
        return json(200, {
          data: {
            ticket: "ticket-1",
            expires_at: "2030-01-01T00:00:00Z",
            device_id: DEVICE_ID,
            socket_url: "wss://chat.example.com/socket",
            user_id: USER_ID,
            subject: this.user,
          },
        });
      }
      if (/^POST \/rooms\/[^/]+\/messages$/.test(route)) return failure(this.sendFailure.status, this.sendFailure.code);
      return failure(404, "not_found");
    };
    return Promise.resolve(answer());
  };
}

function serverInfo(): Record<string, unknown> {
  return {
    api_version: 1,
    protocol_versions: [2],
    feature_level: 5,
    server_version: "test",
    features: { attachments: { enabled: true } },
    limits: {
      upload_max_bytes: 1000,
      upload_allowed_types: ["*"],
      message_body_max: 4000,
      message_custom_max_bytes: 1000,
      http_body_max_bytes: 100000,
      max_room_members: 50,
      presence_query_max_user_ids: 100,
      history_limit_max: 100,
      socket_max_frame_bytes: 65536,
      socket_max_channels: 100,
      rate_limits: { send: 60, reaction: 60, upload: 60, typing: 60, read: 60, write: 60, sync: 60, socket_ticket: 60, receipt: 60, presence: 60 },
    },
  };
}

/** A socket class that never connects: the client under test falls back to its reconnect loop and stays offline. */
export class RefusingSocket {
  onopen: ((ev?: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code: number; reason: string; wasClean: boolean }) => void) | null = null;
  onerror: ((ev?: unknown) => void) | null = null;
  readonly readyState = 3;
  binaryType = "arraybuffer";
  timeout = 0;
  constructor() {
    setTimeout(() => {
      this.onerror?.();
      this.onclose?.({ code: 1006, reason: "", wasClean: false });
    }, 0);
  }
  send(): void {
    throw new Error("the socket is closed");
  }
  close(): void {
    // nothing to close
  }
}
