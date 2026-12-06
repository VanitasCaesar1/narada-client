// Who the token and the ticket belong to (see the design, "Client lifecycle", "Identity check on
// every token"). The signature is not checked here: the server does that. Only the `sub` claim is
// compared with `options.user`, so a token for another user never reaches the store of this one.

import { sdkError } from "./errors";
import type { NaradaError } from "./errors";
import type { Logger } from "./log";
import { getMeta } from "./meta";
import type { Store } from "./store/types";

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** Decodes unpadded base64url (padding and the standard alphabet are accepted too). Null when invalid. */
function base64urlDecode(text: string): Uint8Array | null {
  const clean = text.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  if (clean.length % 4 === 1) return null;
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (let i = 0; i < clean.length; i++) {
    const value = BASE64URL.indexOf(clean.charAt(i));
    if (value < 0) return null;
    acc = ((acc << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

function utf8Decode(bytes: Uint8Array): string | null {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i++]!;
    let cp: number;
    let extra: number;
    if (b < 0x80) {
      cp = b;
      extra = 0;
    } else if (b >= 0xc2 && b < 0xe0) {
      cp = b & 0x1f;
      extra = 1;
    } else if (b >= 0xe0 && b < 0xf0) {
      cp = b & 0x0f;
      extra = 2;
    } else if (b >= 0xf0 && b < 0xf5) {
      cp = b & 0x07;
      extra = 3;
    } else {
      return null;
    }
    for (let k = 0; k < extra; k++) {
      const next = bytes[i++];
      if (next === undefined || (next & 0xc0) !== 0x80) return null;
      cp = (cp << 6) | (next & 0x3f);
    }
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null;
    out += String.fromCodePoint(cp);
  }
  return out;
}

export interface TokenClaims {
  sub: string;
  /** Seconds since the epoch, when the token has one. */
  exp?: number;
}

/** The `sub` (and `exp`) of a JWT without verifying it. Null when it cannot be decoded. */
export function decodeToken(token: string): TokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const bytes = base64urlDecode(parts[1] ?? "");
  const json = bytes === null ? null : utf8Decode(bytes);
  if (json === null) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof payload !== "object" || payload === null) return null;
  const { sub, exp } = payload as { sub?: unknown; exp?: unknown };
  if (typeof sub !== "string" || sub === "") return null;
  return typeof exp === "number" && Number.isFinite(exp) ? { sub, exp } : { sub };
}

/** The `user_mismatch` error for a token or ticket that belongs to someone else. */
export function userMismatch(expected: string, actual: string): NaradaError {
  return sdkError("user_mismatch", { expected, actual });
}

/** Throws `user_mismatch` unless the ticket reply's `subject` is the client's user. */
export function checkTicketSubject(subject: string, user: string): void {
  if (subject !== user) throw userMismatch(user, subject);
}

/**
 * Stores the Narada user id of a ticket reply in `meta.user_id`. A different id than the stored one
 * (the server's database was reset) is replaced and logged; `sync_cursor_expired` and the outbox's
 * catalog handling do the rest.
 */
export async function recordUserId(store: Store, userId: string, log: Logger): Promise<void> {
  const stored = await store.read(["meta"], (tx) => getMeta<string>(tx, "user_id"));
  if (stored === userId) return;
  await store.write(["meta"], (tx) => tx.put("meta", { name: "user_id", value: userId }));
  if (stored !== undefined) log.warn("the server issued a different user id; the stored one was replaced");
}
