// Signs the Narada user token. This file is the reference for a real host: copy it. The server
// (hs256 mode, see docs/host-integration.md in the server repository) accepts HMAC-SHA256 with the
// shared secret and these claims:
//
//   sub  the user's subject: the host's stable, opaque id for the user (required)
//   iat  when the token was issued
//   exp  when it expires (required); the demo uses 5 minutes, so the client refreshes often
//   iss  only when the server sets NARADA_HS256_ISSUER
//   aud  only when the server sets NARADA_JWT_AUDIENCES (one of the listed values)
//
// The server checks time claims with 30 seconds of clock skew. The SDK asks for a new token
// whenever it needs one (a request answered 401, a reconnect), so the host does not push tokens.

import { SignJWT } from "jose";

/** How long a demo token lives. */
export const TOKEN_TTL_SECONDS = 300;

/** The server rejects a shared secret shorter than this. */
export const MIN_SECRET_BYTES = 32;

export interface JwtSettings {
  /** `NARADA_HS256_SECRET`: the secret the server verifies tokens with. */
  secret: string;
  /** `NARADA_HS256_ISSUER`, when the server sets it. */
  issuer?: string;
  /** One of the server's `NARADA_JWT_AUDIENCES`, when it sets them. */
  audience?: string;
}

export interface SignedToken {
  token: string;
  /** When the token expires, as an ISO 8601 time. */
  expiresAt: string;
}

/** Signs a token for `subject`. `now` is milliseconds since the epoch (a test passes its own). */
export async function signToken(settings: JwtSettings, subject: string, now: number = Date.now()): Promise<SignedToken> {
  const issuedAt = Math.floor(now / 1000);
  const expiresAt = issuedAt + TOKEN_TTL_SECONDS;
  let jwt = new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setSubject(subject).setIssuedAt(issuedAt).setExpirationTime(expiresAt);
  if (settings.issuer !== undefined) jwt = jwt.setIssuer(settings.issuer);
  if (settings.audience !== undefined) jwt = jwt.setAudience(settings.audience);
  const token = await jwt.sign(new TextEncoder().encode(settings.secret));
  return { token, expiresAt: new Date(expiresAt * 1000).toISOString() };
}
