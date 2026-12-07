// The demo app's calls to its own backend (apps/demo-host), as /api on the page's origin.

export class HostError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "HostError";
    this.status = status;
  }
}

export interface SignedIn {
  subject: string;
  session: string;
  token: string;
  expiresAt: string;
}

export interface FirstToken {
  token: string;
  expiresAt: string;
}

async function call(doFetch: typeof fetch, path: string, init: RequestInit): Promise<unknown> {
  let response: Response;
  try {
    response = await doFetch(path, init);
  } catch {
    throw new HostError("The demo host did not answer. Is it running?", 0);
  }
  const text = await response.text();
  let body: unknown;
  try {
    body = text === "" ? undefined : (JSON.parse(text) as unknown);
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const message = (body as { error?: unknown } | undefined)?.error;
    throw new HostError(typeof message === "string" ? message : `The demo host answered ${response.status}.`, response.status);
  }
  return body;
}

const jsonBody = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: "POST",
  body: JSON.stringify(body),
  headers: { "content-type": "application/json", ...headers },
});

const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** Signs `name` in at the demo host. */
export async function signIn(name: string, doFetch: typeof fetch = defaultFetch): Promise<SignedIn> {
  return (await call(doFetch, "/api/signin", jsonBody({ name }))) as SignedIn;
}

/** Creates a chat with the named users (a direct chat for one name and no chat name, else a group) and returns its room id. */
export async function createChat(session: string, chat: { name?: string; members: string[] }, doFetch: typeof fetch = defaultFetch): Promise<string> {
  const body = (await call(doFetch, "/api/rooms", jsonBody(chat, { authorization: `Demo ${session}` }))) as { roomId: string };
  return body.roomId;
}

/** A token is renewed this long before it expires. */
export const REFRESH_MARGIN_MS = 60_000;

/**
 * The client's `getToken`: the token from sign-in until it is about to expire, then a new one from
 * `GET /api/token` (5-minute tokens, so a session that stays open refreshes). `forceRefresh` always asks.
 */
export function tokenSource(
  session: string,
  first: FirstToken | undefined,
  doFetch: typeof fetch = defaultFetch,
  now: () => number = Date.now,
): (options: { forceRefresh: boolean }) => Promise<string> {
  let current = first === undefined ? undefined : { token: first.token, expiresAt: Date.parse(first.expiresAt) };
  let inFlight: Promise<string> | undefined;
  return ({ forceRefresh }) => {
    if (!forceRefresh && current !== undefined && current.expiresAt - now() > REFRESH_MARGIN_MS) return Promise.resolve(current.token);
    // Calls that overlap share one request.
    inFlight ??= call(doFetch, "/api/token", { headers: { authorization: `Demo ${session}` } })
      .then((body) => {
        const fresh = body as FirstToken;
        current = { token: fresh.token, expiresAt: Date.parse(fresh.expiresAt) };
        return fresh.token;
      })
      .finally(() => {
        inFlight = undefined;
      });
    return inFlight;
  };
}
