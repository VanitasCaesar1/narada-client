// The signed-in user, kept in the browser so a reload does not sign them out. The demo host's session is
// all it holds: the Narada tokens come from the host.

export interface StoredSession {
  /** The id the host gave Narada (the JWT `sub`). */
  subject: string;
  /** The name the user typed. */
  name: string;
  /** The host's session, sent as `Authorization: Demo <session>`. */
  session: string;
}

const KEY = "narada-demo-session";

type ReadStorage = Pick<Storage, "getItem">;
type WriteStorage = Pick<Storage, "setItem" | "removeItem">;

/** The stored session, or undefined when there is none, it is damaged, or storage is not available (a private window). */
export function loadSession(storage: ReadStorage = localStorage): StoredSession | undefined {
  try {
    const raw = storage.getItem(KEY);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as Partial<StoredSession> | null;
    if (typeof value?.subject === "string" && typeof value.name === "string" && typeof value.session === "string") {
      return { subject: value.subject, name: value.name, session: value.session };
    }
  } catch {
    // Unreadable: the user signs in again.
  }
  return undefined;
}

export function saveSession(session: StoredSession, storage: WriteStorage = localStorage): void {
  try {
    storage.setItem(KEY, JSON.stringify(session));
  } catch {
    // Not stored: a reload signs the user out, nothing else breaks.
  }
}

export function clearSession(storage: WriteStorage = localStorage): void {
  try {
    storage.removeItem(KEY);
  } catch {
    // Nothing to clear.
  }
}
