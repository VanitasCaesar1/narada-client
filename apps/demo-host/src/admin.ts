// The admin API, from the host's backend (never from a client app: the key must stay here). The
// demo host needs one call: creating or finding a room by the host's own key. See docs/host-integration.md
// in the server repository ("Rooms and members") and openapi-admin.yaml.

export const DEFAULT_SERVER_URL = "http://localhost:4000";

export interface RoomMember {
  subject: string;
  role?: "admin" | "member";
  /** The name the room shows for this member (1 to 100 characters). */
  display_name?: string;
}

export interface UpsertRoom {
  kind: "direct" | "group";
  name?: string;
  members: RoomMember[];
}

/** A non-2xx answer of the admin API. */
export class AdminError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code: string | undefined) {
    super(message);
    this.name = "AdminError";
    this.status = status;
    this.code = code;
  }
}

export interface AdminSettings {
  /** The server's address, without a path. */
  url?: string;
  /** `NARADA_ADMIN_KEY`. Sent as `Authorization: Bearer <key>`. */
  key: string;
  fetch?: typeof fetch;
}

export interface Admin {
  /** Creates the room with this key, or updates it, and returns its id. Safe to repeat. */
  upsertRoom(externalKey: string, room: UpsertRoom): Promise<string>;
}

export function createAdmin(settings: AdminSettings): Admin {
  const base = (settings.url ?? DEFAULT_SERVER_URL).replace(/\/+$/, "");
  const doFetch = settings.fetch ?? globalThis.fetch;
  return {
    async upsertRoom(externalKey, room) {
      const path = `/admin/v1/rooms/by-key/${encodeURIComponent(externalKey)}`;
      const response = await doFetch(`${base}${path}`, {
        method: "PUT",
        headers: { authorization: `Bearer ${settings.key}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(room),
      });
      const text = await response.text();
      let body: unknown;
      try {
        body = text === "" ? undefined : (JSON.parse(text) as unknown);
      } catch {
        body = undefined;
      }
      if (!response.ok) {
        const code = (body as { error?: { code?: unknown } } | undefined)?.error?.code;
        throw new AdminError(`PUT ${path} answered ${response.status}${typeof code === "string" ? ` ${code}` : ""}`, response.status, typeof code === "string" ? code : undefined);
      }
      const id = (body as { data?: { id?: unknown } } | undefined)?.data?.id;
      if (typeof id !== "string") throw new AdminError(`PUT ${path} answered without a room id`, response.status, undefined);
      return id;
    },
  };
}
