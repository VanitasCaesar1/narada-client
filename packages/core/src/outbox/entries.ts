// The outbox's entries and the rules for writing them (see the design, "Outbox": "Entry model",
// "Writing an entry" and its replacement rules). Every function here takes an open write
// transaction and awaits nothing else; the callers (actions.ts, scheduler.ts, run.ts) own the
// transactions and everything that must happen outside them.
//
// What an entry means:
//   - `send` is the user's message with no sequence number yet; the room view shows it from here;
//   - the other kinds are writes on a message or a room, sent as one request each;
//   - `depends_on` lists the op_ids that must be done first (one that no longer exists counts as
//     done); the scheduler, not an edge, keeps the order of one room's sends.
//
// A `done` entry is transient. A `done` send stays until the room's cursor has reached its
// sequence number (the room view merges it until then); every other `done` entry goes as soon as
// nothing depends on it.

import { sdkError } from "../errors";
import { applyHide } from "../sync";
import { targetKey } from "../store/schema";
import type { OutboxEntry, ReadTx, Row, WriteTx } from "../store/types";
import type { MessageRow } from "../timeline/apply";
import type { RoomRow } from "../sync";

export type EntryKind = OutboxEntry["kind"];
export type EntryStatus = OutboxEntry["status"];
export type EntryResult = NonNullable<OutboxEntry["result"]>;
export type EntryError = NonNullable<OutboxEntry["error"]>;

/** The tables the outbox's transactions touch. */
export const OUTBOX_TABLES = ["outbox", "outbox_files", "messages", "hidden_messages", "rooms", "meta"];

// ── Payloads (they change only through the outbox row transforms of a store version) ──────────

export interface SendPayload {
  /** The text after `encode`; null for a message with no body. */
  text: string | null;
  type: string;
  custom: Record<string, unknown>;
  reply_to_id: string | null;
  /** The op_id of a send of this client that is not sent yet, when this one replies to it. */
  reply_to_op?: string;
  /** The `file_id`s of the send's `outbox_files` rows, in the order the user picked them. */
  file_ids: string[];
}
/** `expected_revision` is set once a `stale_revision` reply has named the current one. */
export interface EditPayload {
  text: string;
  expected_revision?: number;
}
export type DeletePayload = { expected_revision?: number } | null;
export interface ReactionPayload {
  emoji: string;
  present: boolean;
}
export interface ReadPayload {
  message_id: string;
  sequence: number;
}

/**
 * A row of `outbox_files`: the file kept for a queued send, its hashes (both are required by
 * `UploadFile`) and, once the complete call is done, the upload id. The send entry owns its rows.
 */
export interface FileRow {
  file_id: string;
  op_id: string;
  name: string;
  type: string;
  size: number;
  /** Opaque: a Blob on the web, a path in app storage on native. */
  kept: unknown;
  sha256?: string;
  md5?: string;
  upload_id?: string;
}

// ── Reading ───────────────────────────────────────────────────────────────────────────────────

const asEntry = (row: Row): OutboxEntry => row as unknown as OutboxEntry;

export async function getEntry(tx: ReadTx, opId: string): Promise<OutboxEntry | undefined> {
  const row = await tx.get("outbox", opId);
  return row === undefined ? undefined : asEntry(row);
}

/** Every entry that is not `done`, in no particular order. */
export async function unfinishedEntries(tx: ReadTx): Promise<OutboxEntry[]> {
  const out: OutboxEntry[] = [];
  for (const status of ["queued", "sending", "failed"]) {
    for (const row of await tx.getAll("outbox", "by_status", { prefix: [status] })) out.push(asEntry(row));
  }
  return out;
}

/** The entries whose target is the message id, or `"op:" + send_op_id`. */
export async function entriesOfTarget(tx: ReadTx, key: string): Promise<OutboxEntry[]> {
  return (await tx.getAll("outbox", "by_target", { lower: key, upper: key })).map(asEntry);
}

/** The file rows of a send, in the order of the send's `file_ids`. */
export async function fileRowsOf(tx: ReadTx, entry: OutboxEntry): Promise<FileRow[]> {
  const rows = (await tx.getAll("outbox_files", "by_op", { lower: entry.op_id, upper: entry.op_id })) as unknown as FileRow[];
  const order = (entry.payload as Partial<SendPayload> | null)?.file_ids ?? [];
  return [...rows].sort((a, b) => order.indexOf(a.file_id) - order.indexOf(b.file_id));
}

/** The room's entries, oldest first. */
export async function roomEntries(tx: ReadTx, roomId: string): Promise<OutboxEntry[]> {
  return (await tx.getAll("outbox", "by_room", { prefix: [roomId] })).map(asEntry);
}

export const byCreated = (a: OutboxEntry, b: OutboxEntry): number => a.created_at - b.created_at;

/** The ops that something unfinished depends on. */
export function dependedOn(unfinished: readonly OutboxEntry[]): Set<string> {
  const out = new Set<string>();
  for (const e of unfinished) for (const d of e.depends_on) out.add(d);
  return out;
}

// ── Writing ───────────────────────────────────────────────────────────────────────────────────

export interface WriteEnv {
  now: number;
  uuid(): string;
  /** The Narada user id (`meta.user_id`); undefined before the first ticket reply. */
  userId: string | undefined;
}

/** The entry as a row: `target_key` follows `target`. Unknown fields are kept. */
function toRow(entry: OutboxEntry): Row {
  const row: Record<string, unknown> = { ...entry };
  const key = targetKey(entry.target);
  if (key === undefined) delete row["target_key"];
  else row["target_key"] = key;
  return row;
}

export async function putEntry(tx: WriteTx, entry: OutboxEntry): Promise<void> {
  await tx.put("outbox", toRow(entry));
}

/** The entry without the fields that belong to one attempt or one outcome. */
function fresh(entry: OutboxEntry): OutboxEntry {
  const { error, result, phase, ...rest } = entry;
  void error;
  void result;
  void phase;
  return { ...rest, status: "queued", attempts: 0, server_failures: 0, next_attempt_at: 0 };
}

/** One more than the room's newest entry, so the order of a room's entries is never a tie. */
export async function nextCreatedAt(tx: ReadTx, roomId: string, now: number): Promise<number> {
  const [last] = await tx.getAll("outbox", "by_room", { prefix: [roomId] }, { reverse: true, limit: 1 });
  return Math.max(now, last === undefined ? now : (last["created_at"] as number) + 1);
}

interface EntryInit {
  /** A send's `op_id` is chosen by the caller when its files are kept under it before the write. */
  opId?: string;
  roomId: string;
  kind: EntryKind;
  target?: { message_id?: string; send_op_id?: string };
  dependsOn?: string[];
  payload?: unknown;
}

async function createEntry(tx: WriteTx, env: WriteEnv, init: EntryInit): Promise<OutboxEntry> {
  const entry: OutboxEntry = {
    op_id: init.opId ?? env.uuid(),
    room_id: init.roomId,
    kind: init.kind,
    ...(init.target === undefined ? {} : { target: init.target }),
    depends_on: init.dependsOn ?? [],
    payload: init.payload ?? null,
    status: "queued",
    attempts: 0,
    server_failures: 0,
    next_attempt_at: 0,
    created_at: await nextCreatedAt(tx, init.roomId, env.now),
  };
  await putEntry(tx, entry);
  return entry;
}

// ── What a key resolved to ────────────────────────────────────────────────────────────────────

/**
 * What an action is about: a send of this client that is not finished (`queued`, `sending` or
 * `failed`), or a message the server knows (including a send that is `done` and waits for the
 * cursor). `row` is the cached message, when there is one.
 */
export type Subject = { kind: "send"; entry: OutboxEntry } | { kind: "message"; messageId: string; row: MessageRow | undefined };

function targetOf(subject: Subject): { message_id?: string; send_op_id?: string } {
  return subject.kind === "send" ? { send_op_id: subject.entry.op_id } : { message_id: subject.messageId };
}

function keyOf(subject: Subject): string {
  return subject.kind === "send" ? `op:${subject.entry.op_id}` : subject.messageId;
}

function sendDependency(subject: Subject): string[] {
  return subject.kind === "send" ? [subject.entry.op_id] : [];
}

/** The entries of a target of the given kinds and statuses, oldest first. */
async function entriesOf(tx: ReadTx, key: string, kinds: EntryKind[], statuses: EntryStatus[]): Promise<OutboxEntry[]> {
  return (await entriesOfTarget(tx, key)).filter((e) => kinds.includes(e.kind) && statuses.includes(e.status)).sort(byCreated);
}

// ── Removing ──────────────────────────────────────────────────────────────────────────────────

/**
 * Deletes the entry and, transitively, the entries that depend on it, which can no longer mean
 * anything. A send that only replies to a removed send stays: its reply link is dropped.
 * Afterwards `done` entries that nothing waits for any more are swept. Returns the removed entries.
 */
export async function removeWithDependants(tx: WriteTx, root: OutboxEntry): Promise<OutboxEntry[]> {
  const unfinished = await unfinishedEntries(tx);
  const removed = new Map<string, OutboxEntry>([[root.op_id, root]]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of unfinished) {
      if (removed.has(e.op_id) || !e.depends_on.some((d) => removed.has(d))) continue;
      const payload = e.payload as Partial<SendPayload> | null;
      const parent = e.kind === "send" ? payload?.reply_to_op : undefined;
      if (parent !== undefined && removed.has(parent) && e.depends_on.every((d) => d === parent || !removed.has(d))) {
        const { reply_to_op, ...rest } = payload as SendPayload;
        void reply_to_op;
        await putEntry(tx, { ...e, depends_on: e.depends_on.filter((d) => d !== parent), payload: { ...rest, reply_to_id: null } });
        continue;
      }
      removed.set(e.op_id, e);
      grew = true;
    }
  }
  for (const op of removed.keys()) await tx.delete("outbox", op);
  await sweepDone(tx);
  return [...removed.values()];
}

/**
 * Deletes the `done` entries nothing waits for: no unfinished entry depends on them, and a send
 * also waits for its room's cursor to reach its sequence number (the room view shows it until then).
 */
export async function sweepDone(tx: WriteTx): Promise<void> {
  const done = (await tx.getAll("outbox", "by_status", { prefix: ["done"] })).map(asEntry);
  if (done.length === 0) return;
  const blocked = dependedOn(await unfinishedEntries(tx));
  for (const e of done) {
    if (blocked.has(e.op_id)) continue;
    if (e.kind === "send" && e.result?.sequence !== undefined) {
      const room = (await tx.get("rooms", e.room_id)) as unknown as RoomRow | undefined;
      const cursor = room?.local.cursor ?? null;
      if (cursor === null || cursor < e.result.sequence) continue;
    }
    await tx.delete("outbox", e.op_id);
  }
}

// ── Finishing ─────────────────────────────────────────────────────────────────────────────────

/**
 * Marks the entry `done` with its result. A send's dependants that named it by `send_op_id` now
 * name the message, so the rules "one entry per (message, emoji)" see one target. Call
 * `sweepDone` afterwards.
 */
export async function markDone(tx: WriteTx, entry: OutboxEntry, result: EntryResult | undefined): Promise<void> {
  const { error, phase, ...rest } = entry;
  void error;
  void phase;
  await putEntry(tx, { ...rest, status: "done", ...(result === undefined ? {} : { result }) });
  if (entry.kind === "send" && result?.message_id !== undefined) {
    for (const dependant of await entriesOfTarget(tx, `op:${entry.op_id}`)) {
      await putEntry(tx, { ...dependant, target: { message_id: result.message_id } });
    }
  }
}

/**
 * Marks the entry `failed` with its error, and every unfinished entry that depends on it, however
 * far, `failed` with `dependency_failed`. Later sends of the room are not affected.
 */
export async function failEntry(tx: WriteTx, entry: OutboxEntry, error: EntryError): Promise<void> {
  const { phase, ...rest } = entry;
  void phase;
  await putEntry(tx, { ...rest, status: "failed", error });
  const unfinished = await unfinishedEntries(tx);
  const failed = new Set([entry.op_id]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of unfinished) {
      if (failed.has(e.op_id) || e.status === "failed" || !e.depends_on.some((d) => failed.has(d))) continue;
      failed.add(e.op_id);
      grew = true;
      const { phase: p, ...others } = e;
      void p;
      const dep = sdkError("dependency_failed", { op_id: entry.op_id });
      await putEntry(tx, { ...others, status: "failed", error: { code: dep.code, action: dep.action, details: dep.details } });
    }
  }
}

/** `retry()` on a failed entry: it runs again, and so do the entries that failed with `dependency_failed` because of it. */
export async function retryEntry(tx: WriteTx, entry: OutboxEntry): Promise<void> {
  if (entry.status !== "failed") return;
  await putEntry(tx, fresh(entry));
  const revived = new Set([entry.op_id]);
  const failed = (await unfinishedEntries(tx)).filter((e) => e.status === "failed" && e.error?.code === "dependency_failed");
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of failed) {
      if (revived.has(e.op_id) || !e.depends_on.some((d) => revived.has(d))) continue;
      revived.add(e.op_id);
      grew = true;
      await putEntry(tx, fresh(e));
    }
  }
}

// ── The write rules ───────────────────────────────────────────────────────────────────────────

/** A new send. The scheduler keeps its place in the room's order; it depends only on a send it replies to. */
export async function writeSend(
  tx: WriteTx,
  env: WriteEnv,
  roomId: string,
  payload: SendPayload,
  attachments?: { opId: string; files: Omit<FileRow, "op_id">[] },
): Promise<OutboxEntry> {
  const entry = await createEntry(tx, env, {
    ...(attachments === undefined ? {} : { opId: attachments.opId }),
    roomId,
    kind: "send",
    payload,
    dependsOn: payload.reply_to_op === undefined ? [] : [payload.reply_to_op],
  });
  // The send owns its files; the rows are written in the entry's own transaction.
  for (const file of attachments?.files ?? []) await tx.put("outbox_files", { ...file, op_id: entry.op_id } as unknown as Record<string, unknown>);
  return entry;
}

/**
 * Edit. A queued send that no attempt has started is rewritten in place (no new entry). A send
 * that is `sending`, or a sent message, gets a new `edit` entry that depends on the send and on
 * every earlier unfinished edit or delete of the message. A failed send is not editable.
 */
export async function writeEdit(tx: WriteTx, env: WriteEnv, roomId: string, subject: Subject, text: string): Promise<void> {
  if (subject.kind === "send") {
    const entry = subject.entry;
    if (entry.status === "failed") throw sdkError("not_editable");
    if (entry.status === "queued" && entry.attempts === 0) {
      await putEntry(tx, { ...entry, payload: { ...(entry.payload as SendPayload), text } });
      return;
    }
  }
  const earlier = await entriesOf(tx, keyOf(subject), ["edit", "delete"], ["queued", "sending"]);
  await createEntry(tx, env, {
    roomId,
    kind: "edit",
    target: targetOf(subject),
    dependsOn: [...sendDependency(subject), ...earlier.map((e) => e.op_id)],
    payload: { text } satisfies EditPayload,
  });
}

/**
 * Delete. A send that is queued or failed, or still uploading, is removed with its dependants (it
 * never reaches the server). Otherwise a new `delete` entry depends as an edit does, and the
 * message's queued edits are cancelled. Returns the entries that were removed (the caller stops
 * their uploads); a delete already queued for the message adds nothing.
 */
export async function writeDelete(tx: WriteTx, env: WriteEnv, roomId: string, subject: Subject): Promise<OutboxEntry[]> {
  if (subject.kind === "send") {
    const entry = subject.entry;
    if (entry.status !== "sending" || entry.phase === "uploading") return removeWithDependants(tx, entry);
  }
  const key = keyOf(subject);
  if ((await entriesOf(tx, key, ["delete"], ["queued", "sending"])).length > 0) return [];
  const removed: OutboxEntry[] = [];
  for (const edit of await entriesOf(tx, key, ["edit"], ["queued"])) {
    if ((await getEntry(tx, edit.op_id)) !== undefined) removed.push(...(await removeWithDependants(tx, edit)));
  }
  const inFlight = await entriesOf(tx, key, ["edit"], ["sending"]);
  await createEntry(tx, env, {
    roomId,
    kind: "delete",
    target: targetOf(subject),
    dependsOn: [...sendDependency(subject), ...inFlight.map((e) => e.op_id)],
    payload: null satisfies DeletePayload,
  });
  return removed;
}

/** Whether the user's reaction `emoji` is on the cached message; undefined when that is not known. */
export function reactionState(row: MessageRow | undefined, userId: string | undefined, emoji: string): boolean | undefined {
  if (row === undefined || userId === undefined) return undefined;
  return row.reactions.some((r) => r.user_id === userId && r.emoji === emoji);
}

/**
 * The latest-wins rules for a state that is either on or off (a reaction, mute, archive), by the
 * status of the existing entries: with none, a state equal to the server's changes nothing; a
 * `queued` entry is replaced in place (a reaction under a new operation id, since a changed body
 * under the old id is `operation_conflict`), or cancelled when the new state is what the server
 * has; a `sending` one gets a new entry that depends on it; a `failed` one is discarded first.
 */
interface StateRule {
  roomId: string;
  kind: EntryKind;
  /** The existing entries of this state, any status. */
  existing: OutboxEntry[];
  valueOf(entry: OutboxEntry): boolean;
  value: boolean;
  /** What the server has, when known. */
  server: boolean | undefined;
  newOpId: boolean;
  make(value: boolean): { payload: unknown; target?: { message_id?: string; send_op_id?: string }; dependsOn: string[] };
}

async function writeState(tx: WriteTx, env: WriteEnv, rule: StateRule): Promise<void> {
  const sorted = [...rule.existing].sort(byCreated);
  for (const failed of sorted.filter((e) => e.status === "failed")) await tx.delete("outbox", failed.op_id);
  const chain = sorted.filter((e) => e.status === "queued" || e.status === "sending");
  const latest = chain.at(-1);
  const create = (): Promise<unknown> => {
    const made = rule.make(rule.value);
    return createEntry(tx, env, {
      roomId: rule.roomId,
      kind: rule.kind,
      ...(made.target === undefined ? {} : { target: made.target }),
      dependsOn: [...made.dependsOn, ...(latest === undefined ? [] : [latest.op_id])],
      payload: made.payload,
    });
  };
  if (latest === undefined) {
    if (rule.server !== rule.value) await create();
    return;
  }
  if (rule.valueOf(latest) === rule.value) return;
  if (latest.status === "sending") {
    await create();
    return;
  }
  // `latest` is queued and says the opposite. What it would change is measured against the entry
  // it waits for, or the server's state.
  const before = chain.at(-2);
  const baseline = before === undefined ? rule.server : rule.valueOf(before);
  await tx.delete("outbox", latest.op_id);
  if (baseline === rule.value) return;
  const replaced = { ...latest, payload: rule.make(rule.value).payload };
  await putEntry(tx, fresh({ ...replaced, op_id: rule.newOpId ? env.uuid() : latest.op_id, created_at: latest.created_at }));
}

/** React (or take the reaction back): one entry per (message, emoji). */
export async function writeReaction(tx: WriteTx, env: WriteEnv, roomId: string, subject: Subject, emoji: string, present: boolean): Promise<void> {
  const existing = (await entriesOfTarget(tx, keyOf(subject))).filter((e) => e.kind === "reaction" && (e.payload as ReactionPayload).emoji === emoji);
  await writeState(tx, env, {
    roomId,
    kind: "reaction",
    existing,
    valueOf: (e) => (e.payload as ReactionPayload).present,
    value: present,
    server: subject.kind === "message" ? reactionState(subject.row, env.userId, emoji) : undefined,
    newOpId: true,
    make: (value) => ({
      payload: { emoji, present: value } satisfies ReactionPayload,
      target: targetOf(subject),
      dependsOn: sendDependency(subject),
    }),
  });
}

/** Mute or unmute the room (`room_mute`), or archive it (`room_archive`): one entry per (room, kind). */
export async function writeRoomState(
  tx: WriteTx,
  env: WriteEnv,
  roomId: string,
  kind: "room_mute" | "room_archive",
  value: boolean,
  server: boolean | undefined,
): Promise<void> {
  const existing = (await roomEntries(tx, roomId)).filter((e) => e.kind === kind);
  await writeState(tx, env, {
    roomId,
    kind,
    existing,
    valueOf: (e) => e.payload === true,
    value,
    server,
    newOpId: false,
    make: (v) => ({ payload: v, dependsOn: [] }),
  });
}

/**
 * Mark read: one `read` entry per room, the latest position wins and it is never lowered. The
 * position is compared by sequence number with the room's last read position and with the entries
 * that are waiting. Returns whether an entry was written.
 */
export async function writeRead(tx: WriteTx, env: WriteEnv, roomId: string, messageId: string, sequence: number, serverRead: number): Promise<boolean> {
  const existing = (await roomEntries(tx, roomId)).filter((e) => e.kind === "read");
  for (const failed of existing.filter((e) => e.status === "failed")) await tx.delete("outbox", failed.op_id);
  const chain = existing.filter((e) => e.status === "queued" || e.status === "sending").sort(byCreated);
  const best = Math.max(serverRead, ...chain.map((e) => (e.payload as ReadPayload).sequence));
  if (sequence <= best) return false;
  const payload: ReadPayload = { message_id: messageId, sequence };
  const latest = chain.at(-1);
  if (latest !== undefined && latest.status === "queued") {
    await putEntry(tx, { ...latest, payload });
    return true;
  }
  await createEntry(tx, env, { roomId, kind: "read", payload, dependsOn: latest === undefined ? [] : [latest.op_id] });
  return true;
}

/**
 * Hide a message: one entry per message (a hide can't be undone, so a second one adds nothing).
 * The message is added to `hidden_messages` at once, in this transaction.
 */
export async function writeHideMessage(tx: WriteTx, env: WriteEnv, roomId: string, messageId: string): Promise<void> {
  await applyHide(tx, { room_id: roomId, message_id: messageId });
  const existing = await entriesOf(tx, messageId, ["hide_message"], ["queued", "sending", "failed"]);
  for (const failed of existing.filter((e) => e.status === "failed")) await tx.delete("outbox", failed.op_id);
  if (existing.some((e) => e.status !== "failed")) return;
  await createEntry(tx, env, { roomId, kind: "hide_message", target: { message_id: messageId } });
}

/** Hide the room: one entry per room, after the room's earlier unfinished sends. */
export async function writeHideRoom(tx: WriteTx, env: WriteEnv, roomId: string): Promise<void> {
  const entries = await roomEntries(tx, roomId);
  const existing = entries.filter((e) => e.kind === "room_hide");
  for (const failed of existing.filter((e) => e.status === "failed")) await tx.delete("outbox", failed.op_id);
  if (existing.some((e) => e.status === "queued" || e.status === "sending")) return;
  const sends = entries.filter((e) => e.kind === "send" && (e.status === "queued" || e.status === "sending"));
  await createEntry(tx, env, { roomId, kind: "room_hide", dependsOn: sends.map((e) => e.op_id) });
}
