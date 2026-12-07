// The predicates `waitFor` names with `until` (design, Group 12). A predicate takes the current
// value of a query (the view shapes of views.ts) and the `params` of the step, and says whether
// the wait is over. They are plain functions, so they run the same in every host.

import type { ConnectionView, InboxView, MessageView, MessagesView, OutboxView } from "./views.ts";

export type Params = Record<string, unknown>;
export type Predicate = (value: unknown, params: Params) => boolean;

const str = (params: Params, name: string): string => {
  const v = params[name];
  if (typeof v !== "string") throw new Error(`the predicate needs a string param "${name}"`);
  return v;
};
const num = (params: Params, name: string): number => {
  const v = params[name];
  if (typeof v !== "number") throw new Error(`the predicate needs a number param "${name}"`);
  return v;
};
const strings = (params: Params, name: string): string[] => {
  const v = params[name];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`the predicate needs a list of strings param "${name}"`);
  return v as string[];
};

const messages = (value: unknown): MessageView[] => (value as MessagesView).messages;
const withText = (value: unknown, text: string): MessageView[] => messages(value).filter((m) => m.text === text);
/** The texts of the text messages, oldest first (the server's own `system` notices are not the scenarios' business). */
const texts = (value: unknown): (string | null)[] => messages(value).filter((m) => m.type === "text").map((m) => m.text);

export const PREDICATES: Record<string, Predicate> = {
  // ── connection ───────────────────────────────────────────────────────────────────────────
  online: (v) => (v as ConnectionView).state === "online",
  not_online: (v) => (v as ConnectionView).state !== "online",
  state_is: (v, p) => (v as ConnectionView).state === str(p, "state"),
  /** `blocked` with `errorCode` (a store that cannot be opened has no `reason`). */
  blocked_with: (v, p) => (v as ConnectionView).state === "blocked" && (v as ConnectionView).errorCode === str(p, "code"),

  // ── inbox ────────────────────────────────────────────────────────────────────────────────
  inbox_loaded: (v) => !(v as InboxView).isLoading,
  inbox_loading: (v) => (v as InboxView).isLoading,
  inbox_has_room: (v, p) => (v as InboxView).rooms.some((r) => r.id === str(p, "room")),
  inbox_empty: (v) => (v as InboxView).rooms.length === 0,
  inbox_room_count_at_least: (v, p) => (v as InboxView).rooms.length >= num(p, "count"),
  inbox_preview_is: (v, p) => (v as InboxView).rooms.find((r) => r.id === str(p, "room"))?.preview === str(p, "preview"),

  // ── messages (the list of a room) ────────────────────────────────────────────────────────
  messages_loaded: (v) => !(v as MessagesView).isLoading,
  /** At least one message with this text, whatever its status. */
  has_text: (v, p) => withText(v, str(p, "text")).length > 0,
  /** Exactly one message with this text. */
  has_text_once: (v, p) => withText(v, str(p, "text")).length === 1,
  lacks_text: (v, p) => withText(v, str(p, "text")).length === 0,
  has_pending: (v, p) => withText(v, str(p, "text")).some((m) => m.status === "pending"),
  has_sent: (v, p) => withText(v, str(p, "text")).some((m) => m.status === "sent"),
  has_failed: (v, p) => withText(v, str(p, "text")).some((m) => m.status === "failed"),
  /** The texts, oldest first, are exactly this list (a deleted message has a null text and counts as `null`). */
  texts_are: (v, p) => JSON.stringify(texts(v)) === JSON.stringify(strings(p, "texts")),
  /** Every text of the list is shown, once each, and nothing of the list is pending or failed. */
  all_sent_once: (v, p) => strings(p, "texts").every((t) => withText(v, t).length === 1 && withText(v, t)[0]?.status === "sent"),
  /** The room has not loaded its newest page yet, and none of the `gone` texts is shown: its cached messages were dropped. */
  dropped_cache: (v, p) => {
    const view = v as MessagesView;
    return view.isLoading && strings(p, "gone").every((t) => withText(v, t).length === 0);
  },
  count_is: (v, p) => messages(v).length === num(p, "count"),
  count_at_most: (v, p) => messages(v).length <= num(p, "count"),
  has_older: (v) => (v as MessagesView).hasOlder,
  no_older: (v) => !(v as MessagesView).hasOlder && !(v as MessagesView).isLoadingOlder && !(v as MessagesView).isLoading,
  /** A message is edited: its text is `text` and `editedAt` is set. */
  edited_to: (v, p) => withText(v, str(p, "text")).some((m) => m.editedAt !== null),
  deleted_message: (v) => messages(v).some((m) => m.deleted),
  reacted: (v, p) => withText(v, str(p, "text")).some((m) => m.reactions.some((r) => r.emoji === str(p, "emoji") && r.mine)),

  // ── one message ──────────────────────────────────────────────────────────────────────────
  message_exists: (v) => v !== null && v !== undefined,
  message_status_is: (v, p) => (v as MessageView | null)?.status === str(p, "status"),
  message_text_is: (v, p) => (v as MessageView | null)?.text === str(p, "text"),
  message_edited_to: (v, p) => {
    const m = v as MessageView | null;
    return m !== null && m !== undefined && m.text === str(p, "text") && m.editedAt !== null;
  },
  message_reacted: (v, p) => ((v as MessageView | null)?.reactions ?? []).some((r) => r.emoji === str(p, "emoji") && r.mine),
  message_failed_with: (v, p) => {
    const m = v as MessageView | null;
    return m !== null && m !== undefined && m.status === "failed" && m.errorCode === str(p, "code");
  },
  message_gone: (v) => v === null || v === undefined,

  // ── outbox (the entries of client.inspect()) ─────────────────────────────────────────────
  outbox_empty: (v) => (v as OutboxView).length === 0,
  outbox_count_is: (v, p) => (v as OutboxView).length === num(p, "count"),
  /** An entry of this kind in this status. */
  outbox_has: (v, p) => (v as OutboxView).some((e) => e.kind === str(p, "kind") && e.status === str(p, "status")),
  outbox_count_of: (v, p) => (v as OutboxView).filter((e) => e.kind === str(p, "kind") && e.status === str(p, "status")).length === num(p, "count"),
  /** Nothing is queued, sending or failed (what is left are finished sends waiting for the cursor). */
  outbox_settled: (v) => (v as OutboxView).every((e) => e.status === "done"),
};

/** Looks up a predicate by name; the error lists the known names. */
export function predicate(name: string): Predicate {
  const found = PREDICATES[name];
  if (found === undefined) throw new Error(`unknown predicate "${name}"; known: ${Object.keys(PREDICATES).join(", ")}`);
  return found;
}
