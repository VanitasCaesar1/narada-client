// GET /server: the feature level, the limits and the features of the deployment (see the design,
// "Client lifecycle"). The reply is cached in `meta.server` (cache group), so a first screen can
// check limits offline.

import { MIN_FEATURE_LEVEL } from "@narada/protocol";
import { invalidResponse, sdkError } from "./errors";
import type { NaradaError } from "./errors";
import type { Http, RequestOptions } from "./http";
import { readMeta, writeMeta } from "./meta";
import type { Store } from "./store/types";

/** The classes of `limits.rate_limits` this SDK knows; others are ignored. */
export const RATE_LIMIT_CLASSES = [
  "send",
  "reaction",
  "upload",
  "typing",
  "read",
  "write",
  "sync",
  "socket_ticket",
  "receipt",
  "presence",
] as const;
export type RateLimitClass = (typeof RATE_LIMIT_CLASSES)[number];

/** The numeric limits of the contract. A limit the server did not send is undefined: not checked. */
export const LIMIT_KEYS = [
  "upload_max_bytes",
  "message_body_max",
  "message_custom_max_bytes",
  "http_body_max_bytes",
  "max_room_members",
  "presence_query_max_user_ids",
  "history_limit_max",
  "socket_max_frame_bytes",
  "socket_max_channels",
] as const;
export type LimitKey = (typeof LIMIT_KEYS)[number];

export interface ServerInfo {
  feature_level: number;
  server_version: string;
  /** A missing key means the feature is not available. */
  features: { attachments: { enabled: boolean } };
  limits: Partial<Record<LimitKey, number>> & {
    upload_allowed_types?: string[];
    /** Requests per minute; 0 means the class is not limited. */
    rate_limits: Partial<Record<RateLimitClass, number>>;
  };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Reads a `/server` reply (or the cached copy). Lenient: unknown keys and rate-limit classes are
 * ignored, a missing or malformed limit is left out. Only a missing `feature_level` is a failure
 * (returns null), because without it the SDK cannot tell whether it works with the server.
 */
export function parseServerInfo(raw: unknown): ServerInfo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const data = raw as Record<string, unknown>;
  if (!isCount(data["feature_level"])) return null;
  const features = typeof data["features"] === "object" && data["features"] !== null ? (data["features"] as Record<string, unknown>) : {};
  const attachments = features["attachments"];
  const enabled =
    typeof attachments === "object" && attachments !== null && (attachments as { enabled?: unknown }).enabled === true;
  const rawLimits = typeof data["limits"] === "object" && data["limits"] !== null ? (data["limits"] as Record<string, unknown>) : {};

  const limits: ServerInfo["limits"] = { rate_limits: {} };
  for (const key of LIMIT_KEYS) {
    const value = rawLimits[key];
    if (isCount(value)) limits[key] = value;
  }
  const types = rawLimits["upload_allowed_types"];
  if (Array.isArray(types) && types.every((t) => typeof t === "string")) limits.upload_allowed_types = types as string[];
  const rates = rawLimits["rate_limits"];
  if (typeof rates === "object" && rates !== null) {
    for (const cls of RATE_LIMIT_CLASSES) {
      const value = (rates as Record<string, unknown>)[cls];
      if (isCount(value)) limits.rate_limits[cls] = value;
    }
  }
  return {
    feature_level: data["feature_level"],
    server_version: typeof data["server_version"] === "string" ? data["server_version"] : "",
    features: { attachments: { enabled } },
    limits,
  };
}

/** `server_too_old` when the live feature level is below the SDK's minimum. */
export function checkFeatureLevel(info: ServerInfo): NaradaError | undefined {
  return info.feature_level < MIN_FEATURE_LEVEL
    ? sdkError("server_too_old", { featureLevel: info.feature_level })
    : undefined;
}

/** GET /server. A reply that is not a server info is an `invalid_response` error. */
export async function fetchServerInfo(http: Http, opts?: RequestOptions): Promise<ServerInfo> {
  const info = parseServerInfo(await http.get<unknown>("/server", opts));
  if (info === null) throw invalidResponse(200);
  return info;
}

export async function loadCachedServerInfo(store: Store): Promise<ServerInfo | undefined> {
  return parseServerInfo(await readMeta<unknown>(store, "server")) ?? undefined;
}

export function saveServerInfo(store: Store, info: ServerInfo): Promise<void> {
  return writeMeta(store, "server", info);
}
