// The fetch wrapper (see the design, "HTTP, errors and logging"). Every HTTP call goes through
// `adapter.fetch` here: it adds the bearer token, parses the reply, and turns an error reply into
// a NaradaError.

import type { RuntimeAdapter } from "./adapter";
import { decodeToken, userMismatch } from "./identity";
import { NaradaError, errorFromReply, invalidResponse, networkError, parseRetryAfter, toNaradaError } from "./errors";
import type { Logger } from "./log";

/** Timers the client can have replaced in tests. */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type TokenProvider = (opts: { forceRefresh: boolean }) => Promise<string>;

/** A failure that ends the session: the client sets its state and stops the services. */
export interface HttpFatal {
  reason: "unauthorized" | "account_suspended" | "user_mismatch";
  error: NaradaError;
}

export interface HttpOptions {
  /** The server URL as normalized for the storage key; the API lives under `/api/v1`. */
  serverUrl: string;
  /** The host's subject, compared with the `sub` of every token. */
  user: string;
  adapter: Pick<RuntimeAdapter, "fetch" | "now">;
  getToken: TokenProvider;
  log: Logger;
  timers?: Timers;
  onFatal(event: HttpFatal): void;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined>;
  /** A call that gets no answer in this time fails with a network error. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /**
   * Resolve with the whole reply body instead of its `data`. A Log response (`/sync`, event
   * replay) keeps its paging fields next to `data`.
   */
  envelope?: boolean;
}

/** A token counts as expired this long before its `exp`. */
const EXPIRY_SKEW_MS = 30_000;

interface CachedToken {
  token: string;
  expiresAtMs?: number;
}

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export class Http {
  private readonly options: HttpOptions;
  private readonly timers: Timers;
  private cached: CachedToken | undefined;
  private plain: Promise<string> | undefined;
  private forced: Promise<string> | undefined;

  constructor(options: HttpOptions) {
    this.options = options;
    this.timers = options.timers ?? defaultTimers;
  }

  get<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>("GET", path, opts);
  }
  post<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>("POST", path, opts);
  }
  put<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>("PUT", path, opts);
  }
  patch<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>("PATCH", path, opts);
  }
  delete<T>(path: string, opts?: RequestOptions): Promise<T> {
    return this.request<T>("DELETE", path, opts);
  }

  /** Forgets the token, so the next call asks the app for one (after a new sign-in). */
  resetToken(): void {
    this.cached = undefined;
  }

  private now(): number {
    return this.options.adapter.now?.() ?? Date.now();
  }

  // ── Token ─────────────────────────────────────────────────────────────────────────────────

  /**
   * The token for the next call. Concurrent callers share one `getToken` call (single flight).
   * It is kept in memory only, and reused until 30 s before the `exp` it carries.
   */
  private token(): Promise<string> {
    const cached = this.cached;
    if (cached !== undefined && (cached.expiresAtMs === undefined || cached.expiresAtMs - EXPIRY_SKEW_MS > this.now())) {
      return Promise.resolve(cached.token);
    }
    this.plain ??= this.fetchToken(false).finally(() => {
      this.plain = undefined;
    });
    return this.plain;
  }

  /**
   * One forced refresh after the server refused `rejected`. When another caller has already
   * replaced that token, the new one is used without asking the app again.
   */
  private refreshAfterRejection(rejected: string): Promise<string> {
    if (this.cached !== undefined && this.cached.token !== rejected) return Promise.resolve(this.cached.token);
    this.forced ??= this.fetchToken(true).finally(() => {
      this.forced = undefined;
    });
    return this.forced;
  }

  private async fetchToken(forceRefresh: boolean): Promise<string> {
    let token: unknown;
    try {
      token = await this.options.getToken({ forceRefresh });
    } catch (err) {
      // The app's token source failed (offline, its own backend down): the same as a call that
      // got no answer, so the caller backs off and the state becomes `offline`.
      this.options.log.warn("getToken failed", { forceRefresh, error: err });
      throw networkError("The token could not be fetched.", { token: true }, err);
    }
    // A token that cannot be decoded is a sign-in failure, not a user mismatch: there is no `sub`
    // to compare, and the app has to sign in again.
    const claims = typeof token === "string" ? decodeToken(token) : null;
    if (typeof token !== "string" || claims === null) {
      this.cached = undefined;
      const error = new NaradaError({
        code: "unauthorized",
        action: "reauthenticate",
        message: "The token from getToken could not be read.",
        details: { reason: "undecodable_token" },
      });
      this.options.onFatal({ reason: "unauthorized", error });
      throw error;
    }
    if (claims.sub !== this.options.user) {
      this.cached = undefined;
      const error = userMismatch(this.options.user, claims.sub);
      this.options.onFatal({ reason: "user_mismatch", error });
      throw error;
    }
    this.cached = claims.exp === undefined ? { token } : { token, expiresAtMs: claims.exp * 1000 };
    return token;
  }

  // ── Requests ──────────────────────────────────────────────────────────────────────────────

  private async request<T>(method: Method, path: string, opts: RequestOptions = {}): Promise<T> {
    const url = this.url(path, opts.query);
    let token = await this.token();
    let outcome = await this.send(method, url, token, opts);
    if (!outcome.ok && isUnauthorized(outcome.error)) {
      this.options.log.debug("unauthorized, refreshing the token once", { method, path });
      token = await this.refreshAfterRejection(token);
      outcome = await this.send(method, url, token, opts);
      if (!outcome.ok && isUnauthorized(outcome.error)) {
        this.cached = undefined;
        this.options.onFatal({ reason: "unauthorized", error: outcome.error });
      }
    }
    if (outcome.ok) return (opts.envelope === true ? outcome.envelope : outcome.data) as T;
    const { error } = outcome;
    if (error.code === "account_suspended") this.options.onFatal({ reason: "account_suspended", error });
    this.options.log.warn("request failed", {
      method,
      path,
      status: error.status,
      code: error.code,
      requestId: error.requestId,
    });
    throw error;
  }

  private url(path: string, query: RequestOptions["query"]): string {
    let url = `${this.options.serverUrl}/api/v1${path}`;
    if (query !== undefined) {
      const pairs = Object.entries(query)
        .filter((entry): entry is [string, string | number | boolean] => entry[1] !== undefined)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
      if (pairs.length > 0) url += `?${pairs.join("&")}`;
    }
    return url;
  }

  private async send(
    method: Method,
    url: string,
    token: string,
    opts: RequestOptions,
  ): Promise<{ ok: true; data: unknown; envelope: unknown } | { ok: false; error: NaradaError }> {
    const headers: Record<string, string> = { accept: "application/json", authorization: `Bearer ${token}` };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const response = await this.fetchWithLimits(url, { method, headers, ...(body === undefined ? {} : { body }) }, opts);
    const requestId = response.headers.get("x-request-id") ?? undefined;
    let text: string;
    try {
      text = await response.text();
    } catch (err) {
      throw networkError("The reply could not be read.", undefined, err);
    }
    let parsed: unknown;
    try {
      parsed = text === "" ? undefined : JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    if (response.ok) {
      if (response.status === 204 || text === "") return { ok: true, data: undefined, envelope: undefined };
      if (typeof parsed !== "object" || parsed === null || !("data" in parsed)) throw invalidResponse(response.status, requestId);
      return { ok: true, data: (parsed as { data: unknown }).data, envelope: parsed };
    }
    const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.now());
    return {
      ok: false,
      error: errorFromReply({
        status: response.status,
        body: parsed,
        ...(retryAfter === undefined ? {} : { retryAfter }),
        ...(requestId === undefined ? {} : { requestId }),
      }),
    };
  }

  /** `adapter.fetch` with the call's timeout and the caller's abort signal. */
  private async fetchWithLimits(url: string, init: RequestInit, opts: RequestOptions): Promise<Response> {
    const controller = new AbortController();
    let timer: unknown;
    let onAbort: (() => void) | undefined;
    const limit = new Promise<never>((_, reject) => {
      if (opts.timeoutMs !== undefined) {
        timer = this.timers.setTimeout(() => {
          controller.abort();
          reject(networkError("The server did not answer in time.", { timeout: true }));
        }, opts.timeoutMs);
      }
      const signal = opts.signal;
      if (signal !== undefined) {
        onAbort = () => {
          controller.abort();
          reject(networkError("The call was cancelled.", { aborted: true }));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
    try {
      return await Promise.race([this.options.adapter.fetch(url, { ...init, signal: controller.signal }), limit]);
    } catch (err) {
      throw toNaradaError(err);
    } finally {
      if (timer !== undefined) this.timers.clearTimeout(timer);
      if (onAbort !== undefined) opts.signal?.removeEventListener("abort", onAbort);
    }
  }
}

function isUnauthorized(error: NaradaError): boolean {
  return error.status === 401 || error.code === "unauthorized";
}
