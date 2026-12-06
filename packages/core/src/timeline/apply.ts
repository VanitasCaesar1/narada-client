// Applying room events and history pages (see the design, "Timelines": "Applying events", "Which
// events insert a row" and "Hidden messages").
//
// One function per event type writes the message rows (`messages`) and returns the stored `Room`
// (members, name, `policy.frozen`, `policy.send_until`) as it is after the event. The caller owns
// the cursor and the range: it writes the room row once per event, in the same transaction.
//
// The rules, all idempotent, so that a replay, a duplicate or a page that already shows the event
// changes nothing:
//   - only `message.created` and the messages of a history page insert rows; every other event
//     updates a row that exists and does nothing (outcome "missing") when it does not;
//   - a message event applies only when its `revision` is newer than the stored one;
//   - `reaction.added` and `reaction.removed` are set operations; `attachment.attached` adds the
//     ids it names to the list (it carries only the new ids, not their file details) and
//     `attachment.deleted` removes one;
//   - an event for a message in `hidden_messages` is skipped, and an event of a type this version
//     does not know is not an error (the caller advances the cursor either way).
//
// Nothing here awaits anything but the transaction.

import type { RoomEvent, components } from "@narada/protocol";
import type { Row, WriteTx } from "../store/types";

type Room = components["schemas"]["Room"];
type Member = components["schemas"]["Member"];
type Message = components["schemas"]["Message"];
type MessageAttachment = components["schemas"]["MessageAttachment"];

/**
 * An attachment as cached: the server's entry, or only its id when it arrived through an
 * `attachment.attached` event (which carries no file details). `GET /attachments/{id}/download`
 * returns the details, and a later message with the full entry fills them in.
 */
export type StoredAttachment = MessageAttachment | { id: string };

/** Whether a cached attachment has its file details. */
export function hasDetails(attachment: StoredAttachment): attachment is MessageAttachment {
  return "content_type" in attachment;
}

/** A row of `messages`: the message with its reactions, receipts and attachments as applied. */
export type MessageRow = Omit<Message, "attachments"> & { attachments: StoredAttachment[] };

/**
 * What an event did:
 *  - `applied`: rows or the room changed;
 *  - `stale`: nothing to do (an older revision, a repeated set operation, a deleted message);
 *  - `missing`: an update for a message that is not cached, so no row was written;
 *  - `hidden`: the message is hidden on this account and the event was skipped;
 *  - `unknown`: a type this version does not know;
 *  - `unreadable`: a known type with a payload that is not usable.
 */
export type Outcome = "applied" | "stale" | "missing" | "hidden" | "unknown" | "unreadable";

export interface Applied {
  outcome: Outcome;
  /** The stored room after the event (the same object when the event did not change it). */
  server: Room;
}

// ── Reading what the server sent ──────────────────────────────────────────────────────────────

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function list<T>(value: unknown, keep: (item: unknown) => item is T): T[] {
  return Array.isArray(value) ? (value as unknown[]).filter(keep) : [];
}

function isAttachment(value: unknown): value is MessageAttachment {
  return isObject(value) && isId(value["id"]);
}

function isReaction(value: unknown): value is Message["reactions"][number] {
  return isObject(value) && isId(value["user_id"]) && typeof value["emoji"] === "string";
}

function isReceipt(value: unknown): value is Message["receipts"][number] {
  return isObject(value) && isId(value["message_id"]) && isId(value["user_id"]);
}

/**
 * A message from a history page or an event payload, as a stored row; undefined when its key
 * fields are unusable. `reactions` and `receipts` come from the source (`previous` for an event,
 * which carries neither): events change them only through their own types.
 */
export function readMessage(value: unknown, roomId: string, previous?: MessageRow): MessageRow | undefined {
  if (!isObject(value)) return undefined;
  const { id, room_id, sender_id, sequence, revision, created_at } = value;
  if (!isId(id) || room_id !== roomId || !isId(sender_id) || !isCount(sequence) || !isCount(revision) || !isId(created_at)) return undefined;
  return {
    id,
    room_id: roomId,
    sender_id,
    body: nullableString(value["body"]),
    type: typeof value["type"] === "string" ? value["type"] : "text",
    custom: (isObject(value["custom"]) ? value["custom"] : {}) as Message["custom"],
    silent: value["silent"] === true,
    client_message_id: nullableString(value["client_message_id"]),
    reply_to_id: nullableString(value["reply_to_id"]),
    edited_at: nullableString(value["edited_at"]),
    deleted_at: nullableString(value["deleted_at"]),
    sequence,
    revision,
    last_event_sequence: isCount(value["last_event_sequence"]) ? value["last_event_sequence"] : null,
    created_at,
    reactions: previous?.reactions ?? list(value["reactions"], isReaction),
    receipts: previous?.receipts ?? list(value["receipts"], isReceipt),
    attachments: list(value["attachments"], isAttachment),
  };
}

function readMember(value: unknown): Member | undefined {
  if (!isObject(value) || !isId(value["user_id"]) || !isCount(value["generation"])) return undefined;
  return {
    user_id: value["user_id"],
    subject: typeof value["subject"] === "string" ? value["subject"] : "",
    role: typeof value["role"] === "string" ? value["role"] : "member",
    display_name: nullableString(value["display_name"]),
    avatar_url: nullableString(value["avatar_url"]),
    generation: value["generation"],
    joined_sequence: isCount(value["joined_sequence"]) ? value["joined_sequence"] : 0,
    left_sequence: isCount(value["left_sequence"]) ? value["left_sequence"] : null,
    history_start_sequence: isCount(value["history_start_sequence"]) ? value["history_start_sequence"] : 0,
  };
}

// ── Reading and writing message rows ──────────────────────────────────────────────────────────

/** Whether this account hid the message (on this device, or learned through sync). */
async function isHidden(tx: WriteTx, roomId: string, messageId: string): Promise<boolean> {
  return (await tx.get("hidden_messages", [roomId, messageId])) !== undefined;
}

async function findMessage(tx: WriteTx, roomId: string, messageId: string): Promise<MessageRow | undefined> {
  const rows = await tx.getAll("messages", "by_id", { lower: messageId, upper: messageId });
  const row = rows.find((r) => r["room_id"] === roomId);
  return row as unknown as MessageRow | undefined;
}

async function putMessage(tx: WriteTx, row: MessageRow): Promise<void> {
  await tx.put("messages", row as unknown as Row);
}

/**
 * Stores a message that arrived whole (a history page, or the completion of a send): inserted when
 * absent, replaced only when its revision is newer than the stored one. A hidden message is not
 * stored. Attaching files does not change a message's revision, so a message of the same revision
 * only fills in the file details of attachments cached by id alone. Returns whether a row was
 * written.
 */
export async function storeMessage(tx: WriteTx, message: MessageRow): Promise<boolean> {
  if (await isHidden(tx, message.room_id, message.id)) return false;
  const stored = (await tx.get("messages", [message.room_id, message.sequence])) as MessageRow | undefined;
  if (stored === undefined || message.revision > stored.revision) {
    await putMessage(tx, message);
    return true;
  }
  if (message.revision < stored.revision) return false;
  const attachments = fillDetails(stored.attachments, message.attachments);
  if (attachments === stored.attachments) return false;
  await putMessage(tx, { ...stored, attachments });
  return true;
}

/** `stored` with the details `from` has for entries cached by id alone; the same array when there are none. */
function fillDetails(stored: StoredAttachment[], from: StoredAttachment[]): StoredAttachment[] {
  const details = new Map(from.filter(hasDetails).map((a) => [a.id, a]));
  if (!stored.some((a) => !hasDetails(a) && details.has(a.id))) return stored;
  return stored.map((a) => (hasDetails(a) ? a : (details.get(a.id) ?? a)));
}

/** What a history page holds, after the rows were stored. */
export interface StoredPage {
  /** The lowest sequence number among the page's usable messages (hidden ones included), if any. */
  oldest: number | undefined;
  /** The highest one. */
  newest: number | undefined;
  /** The usable messages of the page, whether stored or not. */
  messages: MessageRow[];
}

/** Stores the messages of a history page (`data`); entries that are not usable are left out. */
export async function storePage(tx: WriteTx, roomId: string, data: unknown[]): Promise<StoredPage> {
  const messages: MessageRow[] = [];
  for (const entry of data) {
    const message = readMessage(entry, roomId);
    if (message !== undefined) messages.push(message);
  }
  let oldest: number | undefined;
  let newest: number | undefined;
  for (const message of messages) {
    await storeMessage(tx, message);
    oldest = oldest === undefined ? message.sequence : Math.min(oldest, message.sequence);
    newest = newest === undefined ? message.sequence : Math.max(newest, message.sequence);
  }
  return { oldest, newest, messages };
}

// ── One function per event type ───────────────────────────────────────────────────────────────

interface Context {
  tx: WriteTx;
  event: RoomEvent;
  server: Room;
}

type Handler = (cx: Context) => Promise<Applied>;

const result = (server: Room, outcome: Outcome): Applied => ({ outcome, server });

/** `message.created`: the one event that inserts a row. */
const messageCreated: Handler = async ({ tx, event, server }) => {
  const message = readMessage(event.payload, event.room_id);
  if (message === undefined) return result(server, "unreadable");
  const stored = (await tx.get("messages", [message.room_id, message.sequence])) as MessageRow | undefined;
  if (stored !== undefined && message.revision === stored.revision) {
    // A replay of a message already cached may still carry the details of files cached by id alone.
    const attachments = fillDetails(stored.attachments, message.attachments);
    if (attachments === stored.attachments) return result(server, "stale");
    await putMessage(tx, { ...stored, attachments });
    return result(server, "applied");
  }
  if (stored !== undefined && !(message.revision > stored.revision)) return result(server, "stale");
  await putMessage(tx, stored === undefined ? message : { ...message, reactions: stored.reactions, receipts: stored.receipts });
  return result(server, "applied");
};

/** `message.edited`: replaces a cached message that is older than the edit. */
const messageEdited: Handler = async ({ tx, event, server }) => {
  const id = messageIdOf(event);
  if (id === undefined) return result(server, "unreadable");
  const stored = await findMessage(tx, event.room_id, id);
  if (stored === undefined) return result(server, "missing");
  const message = readMessage(event.payload, event.room_id, stored);
  if (message === undefined) return result(server, "unreadable");
  if (!(message.revision > stored.revision)) return result(server, "stale");
  await putMessage(tx, { ...message, sequence: stored.sequence });
  return result(server, "applied");
};

/** `message.deleted`: the message stays, redacted, with its reactions cleared (the server sends no `reaction.removed`). */
const messageDeleted: Handler = async ({ tx, event, server }) => {
  const payload = event.payload;
  const id = messageIdOf(event);
  if (id === undefined || !isObject(payload) || !isCount(payload["revision"]) || typeof payload["deleted_at"] !== "string") {
    return result(server, "unreadable");
  }
  const stored = await findMessage(tx, event.room_id, id);
  if (stored === undefined) return result(server, "missing");
  if (!(payload["revision"] > stored.revision)) return result(server, "stale");
  await putMessage(tx, {
    ...stored,
    body: null,
    custom: {} as Message["custom"],
    deleted_at: payload["deleted_at"],
    revision: payload["revision"],
    last_event_sequence: isCount(payload["last_event_sequence"]) ? payload["last_event_sequence"] : stored.last_event_sequence,
    reactions: [],
    attachments: [],
  });
  return result(server, "applied");
};

/** `reaction.added` and `reaction.removed`: set operations on the pair (user, emoji). */
function reaction(add: boolean): Handler {
  return async ({ tx, event, server }) => {
    const payload = event.payload;
    if (!isObject(payload) || !isId(payload["user_id"]) || typeof payload["emoji"] !== "string") return result(server, "unreadable");
    const id = messageIdOf(event);
    if (id === undefined) return result(server, "unreadable");
    const stored = await findMessage(tx, event.room_id, id);
    if (stored === undefined) return result(server, "missing");
    // A deleted message has no reactions; one that a page shows deleted must not get an older one back.
    if (stored.deleted_at !== null) return result(server, "stale");
    const { user_id, emoji } = payload;
    const has = stored.reactions.some((r) => r.user_id === user_id && r.emoji === emoji);
    if (has === add) return result(server, "stale");
    const reactions = add ? [...stored.reactions, { user_id, emoji }] : stored.reactions.filter((r) => !(r.user_id === user_id && r.emoji === emoji));
    await putMessage(tx, { ...stored, reactions });
    return result(server, "applied");
  };
}

/**
 * `attachment.attached`: files were added to the message. The payload lists only the new ids, in
 * order, without their file details (the server appends them after the files it already had), so
 * each id not in the list yet is appended as an entry with its id alone. A repeated event changes
 * nothing.
 */
const attachmentAttached: Handler = async ({ tx, event, server }) => {
  const payload = event.payload;
  const id = messageIdOf(event);
  if (id === undefined || !isObject(payload) || !Array.isArray(payload["attachment_ids"])) return result(server, "unreadable");
  const stored = await findMessage(tx, event.room_id, id);
  if (stored === undefined) return result(server, "missing");
  if (stored.deleted_at !== null) return result(server, "stale");
  const known = new Set(stored.attachments.map((a) => a.id));
  const added: StoredAttachment[] = [];
  for (const attachmentId of payload["attachment_ids"] as unknown[]) {
    if (!isId(attachmentId) || known.has(attachmentId)) continue;
    known.add(attachmentId);
    added.push({ id: attachmentId });
  }
  if (added.length === 0) return result(server, "stale");
  await putMessage(tx, { ...stored, attachments: [...stored.attachments, ...added] });
  return result(server, "applied");
};

/** `attachment.deleted`: the attachment leaves its message's list (an event without a message changes no row). */
const attachmentDeleted: Handler = async ({ tx, event, server }) => {
  const payload = event.payload;
  if (!isObject(payload) || !isId(payload["attachment_id"])) return result(server, "unreadable");
  const id = messageIdOf(event);
  if (id === undefined) return result(server, "stale");
  const stored = await findMessage(tx, event.room_id, id);
  if (stored === undefined) return result(server, "missing");
  const attachments = stored.attachments.filter((a) => a.id !== payload["attachment_id"]);
  if (attachments.length === stored.attachments.length) return result(server, "stale");
  await putMessage(tx, { ...stored, attachments });
  return result(server, "applied");
};

/** `membership.joined`, `.updated` and `.profile_updated`: the member replaces the one with its user id (unless it is from an older generation). */
const memberUpserted: Handler = ({ event, server }) => {
  const member = readMember(event.payload);
  if (member === undefined) return Promise.resolve(result(server, "unreadable"));
  const at = server.members.findIndex((m) => m.user_id === member.user_id);
  const existing = at < 0 ? undefined : server.members[at];
  if (existing !== undefined && existing.generation > member.generation) return Promise.resolve(result(server, "stale"));
  const members = at < 0 ? [...server.members, member] : server.members.map((m, i) => (i === at ? member : m));
  return Promise.resolve(result({ ...server, members }, "applied"));
};

/** `membership.left`: the member is removed (a left event of an older generation than the stored member's is ignored). */
const memberLeft: Handler = ({ event, server }) => {
  const member = readMember(event.payload);
  if (member === undefined) return Promise.resolve(result(server, "unreadable"));
  const existing = server.members.find((m) => m.user_id === member.user_id);
  if (existing === undefined || existing.generation > member.generation) return Promise.resolve(result(server, "stale"));
  return Promise.resolve(result({ ...server, members: server.members.filter((m) => m.user_id !== member.user_id) }, "applied"));
};

/** `room.updated`: name, `policy.frozen` and `policy.send_until` of the payload (the room's settings after the change). */
const roomUpdated: Handler = ({ event, server }) => {
  const payload = event.payload;
  if (!isObject(payload) || typeof payload["frozen"] !== "boolean") return Promise.resolve(result(server, "unreadable"));
  const name = nullableString(payload["name"]);
  const sendUntil = nullableString(payload["send_until"]);
  const frozen = payload["frozen"];
  if (server.name === name && server.policy.frozen === frozen && server.policy.send_until === sendUntil) return Promise.resolve(result(server, "stale"));
  return Promise.resolve(result({ ...server, name, policy: { ...server.policy, frozen, send_until: sendUntil } }, "applied"));
};

const HANDLERS: ReadonlyMap<string, Handler> = new Map<string, Handler>([
  ["message.created", messageCreated],
  ["message.edited", messageEdited],
  ["message.deleted", messageDeleted],
  ["reaction.added", reaction(true)],
  ["reaction.removed", reaction(false)],
  ["attachment.attached", attachmentAttached],
  ["attachment.deleted", attachmentDeleted],
  ["membership.joined", memberUpserted],
  ["membership.updated", memberUpserted],
  ["membership.profile_updated", memberUpserted],
  ["membership.left", memberLeft],
  ["room.updated", roomUpdated],
]);

/** The types whose events concern one message, and so can be skipped when it is hidden. */
const MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "message.created",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "attachment.attached",
  "attachment.deleted",
]);

/** The message an event is about: the envelope's `message_id`, or the id the payload names. */
function messageIdOf(event: RoomEvent): string | undefined {
  if (isId(event.message_id)) return event.message_id;
  const payload = event.payload;
  if (!isObject(payload)) return undefined;
  if (isId(payload["message_id"])) return payload["message_id"];
  return event.type.startsWith("message.") && isId(payload["id"]) ? payload["id"] : undefined;
}

/**
 * Applies one event to the message rows and returns the stored room as it is after the event. It
 * knows nothing of the cursor: the caller applies events in order (or in a replay page's order),
 * advances the cursor whatever the outcome, and writes the room row.
 */
export async function applyEvent(tx: WriteTx, event: RoomEvent, server: Room): Promise<Applied> {
  const handler = HANDLERS.get(event.type);
  if (handler === undefined) return result(server, "unknown");
  if (MESSAGE_TYPES.has(event.type)) {
    const id = messageIdOf(event);
    if (id !== undefined && (await isHidden(tx, event.room_id, id))) return result(server, "hidden");
  }
  return handler({ tx, event, server });
}

/** The whole message of a `message.created` event, as a stored row; undefined for anything else. */
export function createdRow(event: RoomEvent): MessageRow | undefined {
  return event.type === "message.created" ? readMessage(event.payload, event.room_id) : undefined;
}

/** The message a `message.created` event inserted, for the receipts; undefined for anything else. */
export function createdMessage(event: RoomEvent): { id: string; sequence: number; senderId: string } | undefined {
  if (event.type !== "message.created") return undefined;
  const message = readMessage(event.payload, event.room_id);
  return message === undefined ? undefined : { id: message.id, sequence: message.sequence, senderId: message.sender_id };
}
