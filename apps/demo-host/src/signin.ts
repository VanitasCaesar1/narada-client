// DEMO ONLY: THIS FILE IS THE PART OF THE HOST A REAL APP MUST REPLACE.
//
// Everything here trusts the caller. Anyone who can reach the host types a name and becomes that user,
// with no password, no account and no rate limit, and the "session" is a random string in memory that
// is lost when the host restarts. A real host authenticates its users with its own accounts (a
// password, a passkey, a single sign-on provider), keeps real sessions, and then does what the rest of
// this app shows: tell Narada who the user is by signing a token for the user's id (jwt.ts) and create
// rooms through the admin API (admin.ts). The subject must be a stable, opaque id (a database id or a
// UUID), never a name or an email address; the demo derives it from the name only because it has no
// database.

import { randomBytes } from "node:crypto";

/** The longest name a demo user can have. */
export const MAX_NAME_LENGTH = 40;

export interface DemoUser {
  /** The id the demo host gives Narada (the JWT `sub`). */
  subject: string;
  /** The name the user typed, trimmed. */
  name: string;
}

/** The part of a name that makes a user: letters and digits of any case, so "Ada" and "ada" are one user. */
function slugOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/**
 * The user a name stands for, or undefined when the name is empty, longer than `MAX_NAME_LENGTH`, or
 * has no letter or digit from A to Z.
 */
export function userForName(name: string): DemoUser | undefined {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > MAX_NAME_LENGTH) return undefined;
  const slug = slugOf(trimmed);
  return slug === "" ? undefined : { subject: `demo-${slug}`, name: trimmed };
}

/** The users who signed in since the host started, and their sessions. */
export class Sessions {
  private readonly users = new Map<string, DemoUser>();
  private readonly sessions = new Map<string, DemoUser>();

  /** Signs `name` in (a new session each time) and returns the user and the session, or undefined for an invalid name. */
  signIn(name: string): { user: DemoUser; session: string } | undefined {
    const derived = userForName(name);
    if (derived === undefined) return undefined;
    // The newest spelling of the name is the one other users see.
    this.users.set(derived.subject, derived);
    const session = randomBytes(24).toString("base64url");
    this.sessions.set(session, derived);
    return { user: derived, session };
  }

  /** The user of an `Authorization: Demo <session>` header value, or undefined. */
  authenticate(header: string | undefined): DemoUser | undefined {
    if (header === undefined) return undefined;
    const match = /^Demo (\S+)$/.exec(header);
    return match === null ? undefined : this.sessions.get(match[1] as string);
  }

  /** The user `name` stands for, with the spelling they signed in with when they did. */
  resolve(name: string): DemoUser | undefined {
    const derived = userForName(name);
    return derived === undefined ? undefined : (this.users.get(derived.subject) ?? derived);
  }
}
