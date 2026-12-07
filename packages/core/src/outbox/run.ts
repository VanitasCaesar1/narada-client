// Running one entry (see the design, "Outbox": "Running entries"): one function per kind makes the
// call of the route table with the entry's `op_id` (read, hide and the room kinds send none), and
// the result and the status change are written in one transaction.
//
// A send has two completions, whichever comes first: its HTTP response, and the live
// `message.created` with its `client_message_id` and the user's own `sender_id`, which arrives
// through the timeline's write hook (`onTimelineWrite`, below). Both end in `completeSend`; the
// second finds the entry `done` and is a no-op, and the message row applies only a newer revision.
//
// Fetch first, then write: `execute` makes the network calls and returns what to write; the
// scheduler writes it in a transaction that awaits nothing else.

import { NaradaError, invalidResponse, sdkError } from "../errors";
import type { Http } from "../http";
import { getMeta } from "../meta";
import type { OutboxEntry, ReadTx, Row, WriteTx } from "../store/types";
import type { RoomRow } from "../sync";
import { readMessage, storeMessage } from "../timeline/apply";
import type { MessageRow } from "../timeline/apply";
import type { TimelineWrite } from "../timeline/timeline";
import { fileRowsOf, getEntry, markDone, sweepDone } from "./entries";
import type { DeletePayload, EditPayload, EntryResult, FileRow, ReactionPayload, ReadPayload, SendPayload } from "./entries";

/** What a kind's request needs, read in the transaction that claims the entry. */
export interface Prepared {
  entry: OutboxEntry;
  /** The message an edit, delete, reaction or hide is about. */
  messageId?: string;
  /** The message a send replies to. */
  replyToId: string | null;
  /** `expected_revision` of an edit or a delete. */
  revision: number;
  /** A send's file rows, in order. */
  files: FileRow[];
  /** A send whose files still need an upload: its run is the upload step (uploads.ts), not the POST. */
  uploading: boolean;
}

/** What a call returned: the result of the entry and the local effect, applied in the same transaction as the status change. */
export interface Executed {
  result?: EntryResult;
  apply?: (tx: WriteTx) => Promise<void>;
}

/** The upload step of a send (uploads.ts). */
export interface Uploader {
  /** Brings the send's files to verified uploads and records their ids in the file rows; returns the ids in the files' order. */
  upload(entry: OutboxEntry, files: FileRow[], signal: AbortSignal): Promise<string[]>;
  /** Removes the kept copies of sends that are gone or done. */
  sweep(): Promise<void>;
}

// ── Preparing ─────────────────────────────────────────────────────────────────────────────────

/** The id of a message this client sent, from its send entry's result or, once the entry is gone, from the cached message. */
async function messageOfSend(tx: ReadTx, roomId: string, userId: string | undefined, opId: string): Promise<string | undefined> {
  const send = await getEntry(tx, opId);
  if (send?.result?.message_id !== undefined) return send.result.message_id;
  if (userId === undefined) return undefined;
  const key = [roomId, userId, opId];
  const [row] = await tx.getAll("messages", "by_client_message_id", { lower: key, upper: key });
  return row === undefined ? undefined : (row["id"] as string);
}

/**
 * Reads what the request needs. Returns a `dependency_failed` error when the entry's target can
 * no longer be named (its send is gone and no cached message carries its client id).
 */
export async function prepare(tx: ReadTx, entry: OutboxEntry): Promise<Prepared | NaradaError> {
  const userId = await getMeta<string>(tx, "user_id");
  const base = { entry, replyToId: null, revision: 1, files: [] as FileRow[], uploading: false };
  if (entry.kind === "send") {
    const payload = entry.payload as SendPayload;
    const replyToId =
      payload.reply_to_id ?? (payload.reply_to_op === undefined ? null : ((await messageOfSend(tx, entry.room_id, userId, payload.reply_to_op)) ?? null));
    const files = await fileRowsOf(tx, entry);
    // A file row that is gone (the data of the app was cleared under a stored send) cannot come back.
    if (files.length < payload.file_ids.length) return sdkError("attachment_missing");
    return { ...base, replyToId, files, uploading: files.some((f) => f.upload_id === undefined) };
  }
  const needsMessage = entry.kind === "edit" || entry.kind === "delete" || entry.kind === "reaction" || entry.kind === "hide_message";
  if (!needsMessage) return base;
  const target = entry.target;
  const messageId = target?.message_id ?? (target?.send_op_id === undefined ? undefined : await messageOfSend(tx, entry.room_id, userId, target.send_op_id));
  if (messageId === undefined) return sdkError("dependency_failed", { op_id: target?.send_op_id });
  if (entry.kind !== "edit" && entry.kind !== "delete") return { ...base, messageId };
  const hint = (entry.payload as Partial<EditPayload> | NonNullable<DeletePayload> | null)?.expected_revision;
  if (hint !== undefined) return { ...base, messageId, revision: hint };
  // The latest revision this client knows: the cached message, and what its own earlier writes returned.
  const known: number[] = [];
  const [cached] = await tx.getAll("messages", "by_id", { lower: messageId, upper: messageId });
  if (cached !== undefined && cached["room_id"] === entry.room_id) known.push(cached["revision"] as number);
  for (const dep of entry.depends_on) {
    const revision = (await getEntry(tx, dep))?.result?.revision;
    if (revision !== undefined) known.push(revision);
  }
  return { ...base, messageId, revision: known.length === 0 ? 1 : Math.max(...known) };
}

// ── Calling ───────────────────────────────────────────────────────────────────────────────────

/**
 * An outbox call that gets no answer in this long is a lost call: it fails with a network error and
 * the entry is tried again (the same `op_id` makes that safe). Without it a request a browser or a
 * proxy never answers keeps its entry `sending` for good, and with it the room's line.
 */
export const CALL_TIMEOUT_MS = 30_000;

export interface RunDeps {
  http: Http;
  signal: AbortSignal;
}

const path = (roomId: string, rest = ""): string => `/rooms/${encodeURIComponent(roomId)}${rest}`;

/** A message reply as the row to store and the result to record; an unreadable reply is `invalid_response`. */
function messageReply(data: unknown, roomId: string, status: number): { row: MessageRow; executed: Executed } {
  const row = readMessage(data, roomId);
  if (row === undefined) throw invalidResponse(status);
  return {
    row,
    executed: {
      result: { message_id: row.id, revision: row.revision, sequence: row.sequence },
      apply: async (tx) => {
        await storeMessage(tx, row);
      },
    },
  };
}

/** Makes the entry's call. Throws a NaradaError (or anything: the scheduler turns it into one). */
export async function execute(prepared: Prepared, deps: RunDeps): Promise<Executed> {
  const { entry } = prepared;
  const { http, signal } = deps;
  const room = entry.room_id;
  const options = (body?: unknown) => ({ signal, timeoutMs: CALL_TIMEOUT_MS, ...(body === undefined ? {} : { body }) });
  switch (entry.kind) {
    case "send": {
      const payload = entry.payload as SendPayload;
      // The upload step ran before this call (the scheduler), so every file has its upload id.
      const attachments = prepared.files.map((f) => f.upload_id).filter((id): id is string => id !== undefined);
      const data = await http.post<unknown>(
        path(room, "/messages"),
        options({
          client_message_id: entry.op_id,
          ...(payload.text === null ? {} : { body: payload.text }),
          type: payload.type,
          ...(Object.keys(payload.custom).length === 0 ? {} : { custom: payload.custom }),
          ...(prepared.replyToId === null ? {} : { reply_to_id: prepared.replyToId }),
          ...(attachments.length === 0 ? {} : { attachments }),
        }),
      );
      return messageReply(data, room, 201).executed;
    }
    case "edit": {
      const data = await http.patch<unknown>(
        path(room, `/messages/${encodeURIComponent(messageOf(prepared))}`),
        options({ operation_id: entry.op_id, expected_revision: prepared.revision, body: (entry.payload as EditPayload).text }),
      );
      return messageReply(data, room, 200).executed;
    }
    case "delete": {
      const data = await http.delete<unknown>(
        path(room, `/messages/${encodeURIComponent(messageOf(prepared))}`),
        options({ operation_id: entry.op_id, expected_revision: prepared.revision }),
      );
      return messageReply(data, room, 200).executed;
    }
    case "reaction": {
      const { emoji, present } = entry.payload as ReactionPayload;
      await http.put<unknown>(
        path(room, `/messages/${encodeURIComponent(messageOf(prepared))}/reaction`),
        options({ operation_id: entry.op_id, emoji, present }),
      );
      return { result: { message_id: messageOf(prepared) } };
    }
    case "read": {
      const data = await http.post<unknown>(path(room, "/read"), options({ message_id: (entry.payload as ReadPayload).message_id }));
      const state = readState(data);
      return state === undefined ? {} : { apply: (tx) => applyReadState(tx, room, state) };
    }
    case "hide_message": {
      await http.post<unknown>(path(room, `/messages/${encodeURIComponent(messageOf(prepared))}/hide`), options());
      return {};
    }
    case "room_mute": {
      await http.patch<unknown>(path(room, "/me"), options({ notifications_muted: entry.payload === true }));
      return {};
    }
    case "room_archive": {
      await http.patch<unknown>(path(room, "/me"), options({ archived: entry.payload === true }));
      return {};
    }
    case "room_hide": {
      await http.post<unknown>(path(room, "/hide"), options());
      return {};
    }
  }
}

/** What a read reply says about the room (`ReadState`): the user's new unread count, and the room position it was counted at. */
interface ReadState {
  unread_count: number;
  high_water_sequence: number;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** The part of a read reply the room row needs; a reply without it is left alone (the live `inbox.updated` brings the same count). */
function readState(data: unknown): ReadState | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const { unread_count, high_water_sequence } = data as Record<string, unknown>;
  return isCount(unread_count) && isCount(high_water_sequence) ? { unread_count, high_water_sequence } : undefined;
}

/**
 * Stores the count a read reply returned on the room row, so it stays right once the `read` entry
 * is gone. The row only ever goes down, and only when the reply was counted at the row's newest
 * message or later: a newer message (a live `inbox.updated` got there first) may still be unread.
 */
async function applyReadState(tx: WriteTx, roomId: string, state: ReadState): Promise<void> {
  const row = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
  if (row === undefined || state.high_water_sequence < row.server.last_message_sequence || state.unread_count >= row.server.unread_count) return;
  await tx.put("rooms", { ...row, server: { ...row.server, unread_count: state.unread_count } } as unknown as Row);
}

function messageOf(prepared: Prepared): string {
  if (prepared.messageId === undefined) throw sdkError("dependency_failed");
  return prepared.messageId;
}

// ── Completing ────────────────────────────────────────────────────────────────────────────────

/**
 * The entry finished: the local effect (the message row of a send, an edit or a delete), the
 * status change and the sweep of what nothing waits for any more, in the caller's transaction.
 * Does nothing when the entry is no longer `sending` (the other completion of a send got there
 * first, or it was removed).
 */
export async function commit(tx: WriteTx, opId: string, executed: Executed): Promise<void> {
  const entry = await getEntry(tx, opId);
  if (entry === undefined || entry.status !== "sending") return;
  await executed.apply?.(tx);
  await markDone(tx, entry, executed.result);
  await sweepDone(tx);
}

/**
 * The live `message.created` of a send of this client (own `sender_id`, its `client_message_id`):
 * the send is `done` with the message's result, unless something completed it already. The
 * message row itself was written by the timeline's own apply.
 */
async function completeSend(tx: WriteTx, row: MessageRow): Promise<void> {
  if (row.client_message_id === null) return;
  const entry = await getEntry(tx, row.client_message_id);
  if (entry === undefined || entry.kind !== "send" || entry.status === "done" || entry.room_id !== row.room_id) return;
  await markDone(tx, entry, { message_id: row.id, revision: row.revision, sequence: row.sequence });
}

/**
 * The timeline's write hook: runs in the transaction that moves a room's cursor. It completes the
 * sends the written messages belong to, then deletes the `done` sends the cursor has reached,
 * so the delete commits with the cursor move and a bubble never shows twice or disappears.
 */
export async function onTimelineWrite(tx: WriteTx, write: TimelineWrite): Promise<void> {
  if (write.created.length > 0) {
    const userId = await getMeta<string>(tx, "user_id");
    if (userId !== undefined) {
      for (const row of write.created) if (row.sender_id === userId) await completeSend(tx, row);
    }
  }
  await sweepDone(tx);
}
