import { createClient } from "@narada/core";
import type { Client, LogLevel } from "@narada/core";
import { webAdapter } from "@narada/web";
import { SERVER_URL } from "./config";
import { HostError, tokenSource } from "./host-api";
import type { FirstToken } from "./host-api";
import { logRejectedSends } from "./log-sends";
import { clearSession } from "./session";
import type { StoredSession } from "./session";

const LOG_LEVELS: readonly string[] = ["error", "warn", "info", "debug"];

/** `?log=info` (or debug) in the page's address turns the client's logging up: what a test run or a bug report needs. */
function logLevel(): LogLevel {
  const asked = new URLSearchParams(location.search).get("log");
  return asked !== null && LOG_LEVELS.includes(asked) ? (asked as LogLevel) : "warn";
}

/**
 * Creates the user's client and starts it. The app owns the client's life (the provider does not
 * start or stop it): it is made once per sign-in, here, and ends with `logout()`.
 */
export function openClient(session: StoredSession, first?: FirstToken): Client {
  const nextToken = tokenSource(session.session, first);
  const client = createClient({
    serverUrl: SERVER_URL,
    user: session.subject,
    adapter: webAdapter(),
    logLevel: logLevel(),
    async getToken(options) {
      try {
        return await nextToken(options);
      } catch (error) {
        // The host forgot this session (it restarted): the stored one is no use, so sign in again.
        if (error instanceof HostError && error.status === 401) {
          clearSession();
          location.reload();
        }
        throw error;
      }
    },
  });
  logRejectedSends(client);
  client.start().catch((error: unknown) => {
    console.error("demo: the client did not start", error);
  });
  return client;
}
