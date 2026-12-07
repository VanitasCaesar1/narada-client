// What a host sends back for a live query: plain JSON, no functions, no class instances, no
// sequence numbers. The predicates (predicates.ts) and the checks read these shapes.

import type { ConnectionState, InboxSnapshot, Inspection, Message, MessagesSnapshot } from "@narada/core";

export interface MessageView {
  key: string;
  id: string | null;
  senderId: string;
  text: string | null;
  type: string;
  status: "pending" | "sent" | "failed";
  /** The code of the error of a failed send. */
  errorCode: string | null;
  deleted: boolean;
  editedAt: number | null;
  createdAt: number;
  attachments: string[];
  reactions: { emoji: string; count: number; mine: boolean }[];
}

export interface MessagesView {
  isLoading: boolean;
  hasOlder: boolean;
  isLoadingOlder: boolean;
  messages: MessageView[];
}

export interface InboxView {
  isLoading: boolean;
  rooms: { id: string; kind: string; name: string | null; preview: string | null; unreadCount: number; muted: boolean; archived: boolean }[];
}

export interface ConnectionView {
  state: string;
  reason: string | null;
  errorCode: string | null;
}

export type OutboxView = Inspection["outbox"];

export function messageView(m: Message): MessageView {
  return {
    key: m.key,
    id: m.id,
    senderId: m.sender.userId,
    text: m.text,
    type: m.type,
    status: m.status,
    errorCode: m.error?.code ?? null,
    deleted: m.deleted,
    editedAt: m.editedAt,
    createdAt: m.createdAt,
    attachments: m.attachments.map((a) => a.filename ?? a.id),
    reactions: m.reactions.map((r) => ({ emoji: r.emoji, count: r.count, mine: r.mine })),
  };
}

export function messagesView(s: MessagesSnapshot): MessagesView {
  return { isLoading: s.isLoading, hasOlder: s.hasOlder, isLoadingOlder: s.isLoadingOlder, messages: s.messages.map(messageView) };
}

export function inboxView(s: InboxSnapshot): InboxView {
  return {
    isLoading: s.isLoading,
    rooms: s.rooms.map((r) => ({
      id: r.id,
      kind: r.kind,
      name: r.name,
      preview: r.preview,
      unreadCount: r.unreadCount,
      muted: r.muted,
      archived: r.archived,
    })),
  };
}

export function connectionView(s: ConnectionState): ConnectionView {
  return { state: s.state, reason: s.reason ?? null, errorCode: s.error?.code ?? null };
}

/** `JSON.stringify` for a log line or an error message: short, and never throws. */
export function brief(value: unknown, max = 1200): string {
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}…(${text.length} chars)` : text;
}
