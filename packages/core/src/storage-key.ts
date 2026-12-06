// The storage key (see the design, "Client lifecycle"): "narada1-" plus the first 32 hex characters
// of the SHA-256 of the normalized server URL, a newline and the user. The store's name, the leader
// lock (`<key>:leader`) and the bus channel (`<key>:bus`) all derive from it.

import { sha256Hex } from "./hash";

const URL_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)([?#].*)?$/;
const DEFAULT_PORTS: Record<string, number> = { http: 80, https: 443 };

/**
 * Lowercase scheme and host, the default port dropped, no trailing slash. The path is kept as given
 * (without its trailing slashes), so a server mounted under a path prefix keeps it. Throws a
 * TypeError for anything that is not an http(s) URL without credentials, query or fragment: those
 * are mistakes in the app's configuration, and the key would silently differ.
 *
 * Parsed by hand: Hermes' `URL` is incomplete, and the result must be the same on every runtime.
 */
export function normalizeServerUrl(url: string): string {
  const match = URL_PATTERN.exec(url.trim());
  if (match === null) throw new TypeError("serverUrl must be an http(s) URL");
  const scheme = (match[1] ?? "").toLowerCase();
  const authority = match[2] ?? "";
  const path = match[3] ?? "";
  if (scheme !== "http" && scheme !== "https") throw new TypeError("serverUrl must use http or https");
  if (match[4] !== undefined) throw new TypeError("serverUrl must not have a query or fragment");
  if (authority.includes("@")) throw new TypeError("serverUrl must not contain credentials");

  let host = authority;
  let port: number | undefined;
  const colon = authority.lastIndexOf(":");
  if (colon > authority.lastIndexOf("]")) {
    host = authority.slice(0, colon);
    const digits = authority.slice(colon + 1);
    // An empty port ("host:") means the default one.
    if (digits !== "") {
      if (!/^\d{1,5}$/.test(digits)) throw new TypeError("serverUrl has an invalid port");
      port = Number(digits);
      if (port < 1 || port > 65535) throw new TypeError("serverUrl has an invalid port");
    }
  }
  if (host === "" || host === "[]") throw new TypeError("serverUrl needs a host");
  if (port === DEFAULT_PORTS[scheme]) port = undefined;

  return `${scheme}://${host.toLowerCase()}${port === undefined ? "" : `:${port}`}${path.replace(/\/+$/, "")}`;
}

/** The storage key of a server and a user (the host's subject). */
export function storageKey(serverUrl: string, user: string): string {
  return `narada1-${sha256Hex(`${normalizeServerUrl(serverUrl)}\n${user}`).slice(0, 32)}`;
}
