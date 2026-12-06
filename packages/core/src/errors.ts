// NaradaError, the SDK-raised errors, and the parsing of the server's error replies (see the design,
// "HTTP, errors and logging" and "Public API and hooks").

import { ERROR_CATALOG } from "@narada/protocol";
import type { ClientAction } from "@narada/protocol";
import type { BusError } from "./adapter";
import type { StoreError } from "./store/types";

/**
 * The codes the SDK raises itself; they are not in the server's catalog. `user_mismatch` is
 * reported as the `signed_out` reason; the others reject an action or fail a start.
 */
export type SdkErrorCode =
  | "server_too_old"
  | "not_supported"
  | "limit_exceeded"
  | "not_editable"
  | "store_too_new"
  | "storage_full"
  | "attachment_missing"
  | "dependency_failed"
  | "leader_unavailable"
  | "user_mismatch";

export interface NaradaErrorInit {
  code: string;
  action: ClientAction;
  message?: string | undefined;
  status?: number | undefined;
  details?: unknown;
  /** Seconds, from the `Retry-After` response header. */
  retryAfter?: number;
  /** The response's `x-request-id`, for a server log lookup. */
  requestId?: string;
  cause?: unknown;
}

/**
 * An error from the server (its `code` is in the catalog, or unknown to this SDK) or raised by the
 * SDK. `action` says what a client does about it. `message` is for logs; never branch on it.
 */
export class NaradaError extends Error {
  readonly code: string;
  readonly action: ClientAction;
  readonly status?: number;
  readonly details: unknown;
  /** Seconds from the `Retry-After` header, when the reply had one. Used by the `retry_backoff` rule. */
  readonly retryAfter?: number;
  readonly requestId?: string;

  constructor(init: NaradaErrorInit) {
    super(init.message ?? init.code, init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "NaradaError";
    this.code = init.code;
    this.action = init.action;
    if (init.status !== undefined) this.status = init.status;
    this.details = init.details ?? {};
    if (init.retryAfter !== undefined) this.retryAfter = init.retryAfter;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }
}

const MESSAGES: Record<SdkErrorCode, string> = {
  server_too_old: "The server is older than this SDK supports.",
  not_supported: "The server does not support this.",
  limit_exceeded: "A server limit is exceeded.",
  not_editable: "This message cannot be edited.",
  store_too_new: "The local data was written by a newer version of the SDK.",
  storage_full: "The device has no room to keep the file.",
  attachment_missing: "A file of this message is no longer available.",
  dependency_failed: "An earlier write that this one depends on failed.",
  leader_unavailable: "The tab that runs the connection is not available.",
  user_mismatch: "The token belongs to another user than the client was created for.",
};

/** An error the SDK raises. They carry `give_up`, except `leader_unavailable` and `storage_full`. */
export function sdkError(code: SdkErrorCode, details?: unknown, message?: string): NaradaError {
  const retry = code === "leader_unavailable" || code === "storage_full";
  return new NaradaError({
    code,
    action: retry ? "retry_backoff" : "give_up",
    message: message ?? MESSAGES[code],
    details,
  });
}

/**
 * The call never got an answer (no connection, a timeout, a failed `getToken`, a reply that could
 * not be read). Not in the catalog; it follows the `retry_backoff` rule.
 */
export function networkError(message: string, details?: unknown, cause?: unknown): NaradaError {
  return new NaradaError({ code: "network_error", action: "retry_backoff", message, details, cause });
}

/** A success reply whose body is not what the contract says. Retried like a server failure. */
export function invalidResponse(status: number, requestId?: string): NaradaError {
  return new NaradaError({
    code: "invalid_response",
    action: "retry_backoff",
    message: "The server's reply could not be read.",
    status,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

/**
 * The store's own errors at the public boundary. `store_too_new` is an SDK error. The design lists
 * no public error for `store_blocked` (a web deletion that another tab keeps from finishing), so it
 * keeps its code and is only ever the `error` of the `blocked` state.
 */
export function fromStoreError(err: StoreError): NaradaError {
  return err.code === "store_too_new"
    ? sdkError("store_too_new", undefined, err.message)
    : new NaradaError({ code: err.code, action: "give_up", message: err.message });
}

/** Any thrown value as a NaradaError (unknown failures are network-like: retried with backoff). */
export function toNaradaError(err: unknown): NaradaError {
  if (err instanceof NaradaError) return err;
  const message = err instanceof Error ? err.message : "unknown failure";
  return networkError(message, undefined, err);
}

/** The action for a status, for a code the catalog does not know (see docs/protocol/errors.md). */
export function actionForStatus(status: number): ClientAction {
  if (status === 401) return "reauthenticate";
  if (status === 429) return "retry_after";
  if (status >= 500) return "retry_backoff";
  return "give_up";
}

function catalogAction(code: string): ClientAction | undefined {
  return Object.prototype.hasOwnProperty.call(ERROR_CATALOG, code) ? ERROR_CATALOG[code as keyof typeof ERROR_CATALOG].action : undefined;
}

/** `Retry-After`: whole seconds, or an HTTP date. Seconds from `nowMs`, or undefined. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, Math.ceil((at - nowMs) / 1000));
}

export interface ErrorReplyContext {
  status: number;
  /** The reply body, parsed when it is JSON. */
  body: unknown;
  retryAfter?: number;
  requestId?: string;
}

/**
 * Turns an error reply into a NaradaError. The body's `error.code` and `error.details` are used;
 * the action comes from the catalog, and a code the catalog does not know falls back by status. A
 * body that is not an error object (a proxy's 502 page) is a status-only error with the code
 * `http_<status>`.
 */
export function errorFromReply(reply: ErrorReplyContext): NaradaError {
  const { status } = reply;
  const wrapper = typeof reply.body === "object" && reply.body !== null ? (reply.body as { error?: unknown }).error : undefined;
  const error = typeof wrapper === "object" && wrapper !== null ? (wrapper as Record<string, unknown>) : undefined;
  const code = typeof error?.["code"] === "string" && error["code"] !== "" ? error["code"] : undefined;
  const common = {
    status,
    ...(reply.retryAfter === undefined ? {} : { retryAfter: reply.retryAfter }),
    ...(reply.requestId === undefined ? {} : { requestId: reply.requestId }),
  };
  if (code === undefined) {
    return new NaradaError({ code: `http_${status}`, action: actionForStatus(status), message: `HTTP ${status}`, ...common });
  }
  const details = typeof error?.["details"] === "object" && error["details"] !== null ? error["details"] : {};
  const message = typeof error?.["message"] === "string" ? error["message"] : code;
  return new NaradaError({ code, action: catalogAction(code) ?? actionForStatus(status), message, details, ...common });
}

/**
 * Seconds to wait before retrying, by the error's action: `details.retry_after` for `retry_after`,
 * the `Retry-After` header for `retry_backoff` (and for a `retry_after` error that has no field).
 * Undefined when the error names no wait.
 */
export function retryDelaySeconds(error: NaradaError): number | undefined {
  const field = (error.details as { retry_after?: unknown } | null)?.retry_after;
  const fromField = typeof field === "number" && Number.isFinite(field) && field >= 0 ? field : undefined;
  if (error.action === "retry_after") return fromField ?? error.retryAfter;
  if (error.action === "retry_backoff") return error.retryAfter;
  return undefined;
}

/** Whether the call never got an answer. */
export function isNetworkError(error: unknown): boolean {
  return error instanceof NaradaError && error.code === "network_error";
}

/** An error as plain data, for the tab bus (a structured clone of an Error loses its fields). */
export function toBusError({ code, action, message, status, details }: NaradaError): BusError {
  return { code, action, message, status, details };
}

/** The error a `BusError` came from. */
export function fromBusError(error: BusError): NaradaError {
  return new NaradaError({ ...error, action: (error.action ?? "give_up") as ClientAction });
}
