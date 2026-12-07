// The public types of the live queries and hooks (see the design, "Public API and hooks"). Each one
// maps the protocol's schema of the same name to camelCase and leaves out sequence numbers, cursors
// and revisions (Goal 3). Times are milliseconds since the epoch.

import type { NaradaError } from "./errors";
import type { ConnectionStatus } from "./client";

/** What `useConnection()` returns. */
export type ConnectionState = ConnectionStatus;

/** A person in a room, as a message or a typing indicator names them. `displayName` is "" for a user the room no longer lists. */
export interface Sender {
  userId: string;
  displayName: string;
  avatarUrl: string | null;
}

/** An active room member. `subject` is the host's id for the user (the JWT `sub`). */
export interface Member extends Sender {
  subject: string;
  role: string;
}

/**
 * A file of a message. The details are optional because a message can name an attachment by its id
 * alone (an `attachment.attached` event carries no file details); `useAttachment(id)` fills them
 * in. An attachment of a send that is not finished has the local file's details and a local id.
 */
export interface Attachment {
  id: string;
  contentType?: string;
  filename?: string;
  sizeBytes?: number;
  metadata?: Record<string, unknown>;
}

export type AttachmentStatus = "loading" | "ready" | "expired" | "error";

export interface Message {
  /** `"c:" + client_message_id` for a message with a client id (every message this client sends, pending or sent); else `"id:" + id`. Stable across the completion of a send. */
  key: string;
  id: string | null;
  roomId: string;
  sender: Sender;
  text: string | null;
  type: string;
  custom: unknown;
  replyToKey: string | null;
  createdAt: number;
  editedAt: number | null;
  deleted: boolean;
  /** Own sent messages only, when `edit_own` / `delete_own` allow it now (checked when the view was read). */
  canEdit: boolean;
  canDelete: boolean;
  attachments: Attachment[];
  reactions: { emoji: string; count: number; mine: boolean }[];
  status: "pending" | "sent" | "failed";
  error?: NaradaError;
  /** 0 to 1, while the send's files upload on this tab (the tab that leads). */
  uploadProgress?: number;
  /** `retry()` of a failed send runs it again. Does nothing for another message. */
  retry(): void;
  /** `discard()` of a failed send deletes it. Does nothing for another message. */
  discard(): void;
}

export interface InboxRoom {
  id: string;
  kind: string;
  name: string | null;
  members: Member[];
  /** The user's own membership; undefined when the room does not list it. A title that names the other members leaves out `me.userId`. */
  me: Member | undefined;
  /** The decoded text of the newest message, or null when there is none to show (see the design, "Codec boundary"). */
  preview: string | null;
  lastMessageSenderId: string | null;
  lastMessageAt: number | null;
  unreadCount: number;
  muted: boolean;
  archived: boolean;
}

/** What the user may do in the room: the server's `policy.permissions`, with `send` and `react` also false once `send_until` has passed. */
export interface RoomPermissions {
  send: boolean;
  react: boolean;
  hideMessage: boolean;
  hideRoom: boolean;
  mute: boolean;
  archive: boolean;
  leave: boolean;
  removeMember: boolean;
}

export interface RoomView {
  id: string;
  kind: string;
  name: string | null;
  members: Member[];
  /** The user's own membership; undefined when the room does not list it. */
  me: Member | undefined;
  permissions: RoomPermissions;
  /** `permissions.send` and the server's attachments feature. */
  canUpload: boolean;
  frozen: boolean;
  sendUntil: number | null;
  muted: boolean;
  archived: boolean;
  unreadCount: number;
}

export type PresenceStatus = "online" | "idle" | "dnd" | "offline";
export type PresenceIntent = PresenceStatus;

export interface InboxSnapshot {
  rooms: InboxRoom[];
  isLoading: boolean;
}

export interface RoomSnapshot {
  /** Undefined while the room has no stored row yet (sync has not stored it). */
  room: RoomView | undefined;
  isLoading: boolean;
}

export interface MessagesSnapshot {
  messages: Message[];
  hasOlder: boolean;
  isLoadingOlder: boolean;
  /** True until the room has its first page (or no row yet). */
  isLoading: boolean;
}

export interface TypingSnapshot {
  typingUsers: Sender[];
}

export interface PresenceSnapshot {
  /** One status per requested user; a user the server did not report is `offline`. */
  statuses: Record<string, PresenceStatus>;
  /** The user's own chosen intent, once known. */
  intent: PresenceIntent | undefined;
}

export interface AttachmentSnapshot {
  url: string | undefined;
  contentType: string | undefined;
  filename: string | undefined;
  status: AttachmentStatus;
  error?: NaradaError;
  /** Fetches a new URL at once (a playback that failed on an expired one). */
  refresh(): Promise<void>;
}
