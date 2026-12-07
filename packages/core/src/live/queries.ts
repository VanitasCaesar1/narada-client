// The live queries behind the hooks (see the design, "Live queries and the inspector", "Codec
// boundary" and "Public API and hooks").
//
// Each query holds an immutable snapshot built from store reads. A hook subscribes and gets the same
// snapshot object until the content changes: a re-read builds a new value, and `share` hands back
// the old objects wherever nothing changed, so an unchanged message keeps its identity and a
// snapshot that is equal as a whole is not replaced. A query re-reads only when a change notice
// names a table and a room it reads (bus.ts), or when something it listens to besides the store
// fires (typing, presence, the clock).
//
// Every read is one store transaction that awaits nothing but the store; decoding runs after it.

import type { PickedFile, Subscribable } from "../adapter";
import type { Actions, SendOptions } from "../actions";
import { resolveKey } from "../actions";
import type { Attachments } from "../attachments";
import type { ClientContext, Service } from "../client";
import type { Coordinator } from "../coordinator";
import { NaradaError, toNaradaError } from "../errors";
import { getMeta } from "../meta";
import type { Uploads } from "../outbox/uploads";
import { fileRowsOf, roomEntries, unfinishedEntries } from "../outbox/entries";
import type { EntryError, FileRow, SendPayload } from "../outbox/entries";
import type { PresenceState } from "../presence";
import type { OutboxEntry, ReadTx } from "../store/types";
import type { RoomRow } from "../sync";
import { hasDetails } from "../timeline/apply";
import type { MessageRow, StoredAttachment } from "../timeline/apply";
import { hasOlder } from "../timeline/range";
import type { Timelines } from "../timeline/timeline";
import type {
  Attachment,
  AttachmentSnapshot,
  InboxRoom,
  InboxSnapshot,
  Member,
  Message,
  MessagesSnapshot,
  PresenceIntent,
  PresenceSnapshot,
  RoomPermissions,
  RoomSnapshot,
  RoomView,
  Sender,
  TypingSnapshot,
} from "../types";
import type { LiveBus } from "./bus";
import { matches } from "./bus";
import type { components } from "@narada/protocol";

type ServerMember = components["schemas"]["Member"];

/** Upload progress fires on every chunk; the queries re-read at most this often because of it. */
export const PROGRESS_THROTTLE_MS = 250;
/** Decoded texts kept (by message id and revision). */
const DECODE_CACHE_SIZE = 2000;

// ── What the hooks call ───────────────────────────────────────────────────────────────────────

export interface LiveApi {
  inbox(opts?: { archived?: boolean }): Subscribable<InboxSnapshot>;
  room(roomId: string): Subscribable<RoomSnapshot>;
  messages(roomId: string): Subscribable<MessagesSnapshot>;
  message(roomId: string, key: string): Subscribable<Message | undefined>;
  typing(roomId: string): Subscribable<TypingSnapshot>;
  presence(userIds: readonly string[]): Subscribable<PresenceSnapshot>;
  attachment(attachmentId: string): Subscribable<AttachmentSnapshot>;
  /** A view of the room is mounted: its channel is joined and its timeline kept up to date. Returns the unmount function. */
  mountRoom(roomId: string): () => void;
  loadOlder(roomId: string): Promise<void>;
  send(roomId: string, text: string, opts?: { attachments?: PickedFile[]; replyTo?: string; custom?: Record<string, unknown> }): Promise<void>;
  edit(roomId: string, key: string, text: string): Promise<void>;
  remove(roomId: string, key: string): Promise<void>;
  react(roomId: string, key: string, emoji: string, on: boolean): Promise<void>;
  hideMessage(roomId: string, key: string): Promise<void>;
  markRead(roomId: string, key?: string): Promise<void>;
  setMuted(roomId: string, muted: boolean): Promise<void>;
  setArchived(roomId: string, archived: boolean): Promise<void>;
  /** Hides the room for this user. */
  hide(roomId: string): Promise<void>;
  /** `typing: true` goes out at most once per 3 s; the result is not awaited. */
  setTyping(roomId: string, typing: boolean): void;
  /** Rejects with `version_conflict` after taking the newer intent. */
  setIntent(intent: PresenceIntent): Promise<void>;
}

// ── Sharing unchanged objects ─────────────────────────────────────────────────────────────────

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** What names an element of a list, so a reordered list keeps the objects it had. */
function identity(value: unknown): string | undefined {
  if (!isPlain(value)) return undefined;
  const id = value["key"] ?? value["id"];
  return typeof id === "string" ? id : undefined;
}

/**
 * `next`, with every part that equals the same part of `prev` replaced by `prev`'s object. When
 * the whole value is equal the result is `prev` itself. Functions count as equal and `prev`'s is
 * kept (a message's `retry` closure depends only on the room and the key, which are data).
 */
export function share<T>(prev: unknown, next: T): T {
  if (prev === next) return next;
  if (typeof next === "function") return (typeof prev === "function" ? prev : next) as T;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    const old = new Map<string, unknown>();
    for (const item of prev as unknown[]) {
      const id = identity(item);
      if (id !== undefined) old.set(id, item);
    }
    const out = (next as unknown[]).map((item, i) => {
      const id = identity(item);
      return share(id === undefined ? (prev as unknown[])[i] : old.get(id), item);
    });
    return (out.length === prev.length && out.every((item, i) => item === (prev as unknown[])[i]) ? prev : out) as T;
  }
  if (next instanceof NaradaError) {
    const same = prev instanceof NaradaError && prev.code === next.code && prev.action === next.action && prev.status === next.status && share(prev.details, next.details) === prev.details;
    return (same ? prev : next) as T;
  }
  if (isPlain(next)) {
    if (!isPlain(prev)) return next;
    const keys = Object.keys(next);
    const out: Record<string, unknown> = {};
    let same = keys.length === Object.keys(prev).length;
    for (const key of keys) {
      out[key] = share(prev[key], next[key]);
      if (out[key] !== prev[key]) same = false;
    }
    return (same ? prev : out) as T;
  }
  return next;
}

// ── One live query ────────────────────────────────────────────────────────────────────────────

interface QueryOptions<T> {
  /** The tables and rooms the query reads: a notice that names none of them does not re-read it. */
  tables: readonly string[];
  rooms: readonly string[] | "all";
  /** What the hooks see until the first read ends. */
  initial: T;
  /** False for a query that reads no store (presence). */
  needsStore?: boolean;
  read(ctx: ClientContext): Promise<T>;
  /** Other things to listen to while subscribed; returns what undoes them. */
  sources?(refresh: () => void): (() => void)[];
  /** Milliseconds until the value should be read again because of the clock (an expiring permission). */
  refreshIn?(value: T, now: number): number | undefined;
}

class Query<T> implements Subscribable<T> {
  readonly kind: string;
  readonly roomId: string | undefined;
  private value: T;
  private readonly listeners = new Set<() => void>();
  private active: (() => void)[] | undefined;
  private running = false;
  private dirty = false;
  private timer: unknown;

  private readonly live: Live;
  private readonly options: QueryOptions<T>;
  private readonly key: string;

  constructor(live: Live, key: string, kind: string, roomId: string | undefined, options: QueryOptions<T>) {
    this.live = live;
    this.key = key;
    this.kind = kind;
    this.roomId = roomId;
    this.options = options;
    this.value = options.initial;
  }

  get(): T {
    return this.value;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    if (this.listeners.size === 1) this.activate();
    return () => {
      if (!this.listeners.delete(cb) || this.listeners.size > 0) return;
      this.deactivate();
    };
  }

  private activate(): void {
    const refresh = (): void => this.refresh();
    this.active = [
      this.live.bus.subscribe((notice) => {
        if (matches(notice, this.options.tables, this.options.rooms)) this.refresh();
      }),
      ...(this.options.sources?.(refresh) ?? []),
    ];
    this.live.register(this.key, this);
    this.refresh();
  }

  private deactivate(): void {
    for (const off of this.active ?? []) off();
    this.active = undefined;
    if (this.timer !== undefined) this.live.timers()?.clearTimeout(this.timer);
    this.timer = undefined;
    this.live.release(this.key, this);
  }

  /** Reads again (once the current read ends, when one is running). */
  refresh(): void {
    if (this.active === undefined) return;
    if (this.running) {
      this.dirty = true;
      return;
    }
    const ctx = this.live.context();
    if (ctx === undefined && this.options.needsStore !== false) return; // Live.start refreshes it
    this.running = true;
    void this.loop(ctx as ClientContext);
  }

  private async loop(ctx: ClientContext): Promise<void> {
    try {
      do {
        this.dirty = false;
        const next = await this.options.read(ctx);
        if (this.active === undefined) break;
        const merged = share(this.value, next);
        if (merged !== this.value) {
          this.value = merged;
          for (const cb of [...this.listeners]) cb();
        }
        this.schedule(ctx);
      } while (this.dirty && this.active !== undefined);
    } catch (err) {
      // A closed store (after logout) or a failed read: the snapshot stays as it was.
      ctx.log("live").debug("a live query could not be read", { query: this.kind, error: err });
    } finally {
      this.running = false;
    }
  }

  private schedule(ctx: ClientContext): void {
    if (this.timer !== undefined) ctx.timers.clearTimeout(this.timer);
    this.timer = undefined;
    const wait = this.options.refreshIn?.(this.value, ctx.now());
    if (wait === undefined || this.active === undefined) return;
    this.timer = ctx.timers.setTimeout(() => {
      this.timer = undefined;
      this.refresh();
    }, wait);
  }
}

// ── Reading rooms ─────────────────────────────────────────────────────────────────────────────

function toMember(m: ServerMember): Member {
  return { userId: m.user_id, subject: m.subject, role: m.role, displayName: m.display_name ?? "", avatarUrl: m.avatar_url };
}

function activeMembers(row: RoomRow): Member[] {
  return row.server.members.filter((m) => m.left_sequence === null).map(toMember);
}

function senderOf(members: ReadonlyMap<string, ServerMember>, userId: string): Sender {
  const m = members.get(userId);
  return { userId, displayName: m?.display_name ?? "", avatarUrl: m?.avatar_url ?? null };
}

function membersById(row: RoomRow | undefined): Map<string, ServerMember> {
  return new Map((row?.server.members ?? []).map((m) => [m.user_id, m]));
}

function allowed(value: boolean | number | undefined): boolean {
  return value === true || (typeof value === "number" && value > 0);
}

/** Whether a permission that is `true`, `false` or a window in seconds allows an action on a message made at `createdAt`. */
function withinWindow(value: boolean | number | undefined, createdAt: number, now: number): boolean {
  if (value === true) return true;
  return typeof value === "number" && now - createdAt <= value * 1000;
}

function parseTime(value: string | null): number | null {
  if (value === null) return null;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : at;
}

/** What the user's own unfinished room-level writes already say (the views show them at once). */
interface Overlay {
  muted: boolean | undefined;
  archived: boolean | undefined;
  hidden: boolean;
  /** The newest message position a `read` entry covers. */
  read: number | undefined;
}

function overlayOf(entries: readonly OutboxEntry[]): Overlay {
  const overlay: Overlay = { muted: undefined, archived: undefined, hidden: false, read: undefined };
  for (const e of [...entries].sort((a, b) => a.created_at - b.created_at)) {
    if (e.status !== "queued" && e.status !== "sending") continue;
    if (e.kind === "room_mute") overlay.muted = e.payload === true;
    else if (e.kind === "room_archive") overlay.archived = e.payload === true;
    else if (e.kind === "room_hide") overlay.hidden = true;
    else if (e.kind === "read") overlay.read = Math.max(overlay.read ?? 0, (e.payload as { sequence: number }).sequence);
  }
  return overlay;
}

function permissionsOf(row: RoomRow, now: number): RoomPermissions {
  const p = row.server.policy.permissions;
  const until = parseTime(row.server.policy.send_until);
  const open = until === null || now <= until;
  return {
    send: allowed(p["send"]) && open,
    react: allowed(p["react"]) && open,
    hideMessage: allowed(p["hide_message"]),
    hideRoom: allowed(p["hide_room"]),
    mute: allowed(p["mute"]),
    archive: allowed(p["archive"]),
    leave: allowed(p["leave"]),
    removeMember: allowed(p["remove_member"]),
  };
}

function roomView(ctx: ClientContext, row: RoomRow, me: string | undefined, overlay: Overlay): RoomView {
  const permissions = permissionsOf(row, ctx.now());
  const members = activeMembers(row);
  return {
    id: row.room_id,
    kind: row.server.kind,
    name: row.server.name,
    members,
    me: members.find((m) => m.userId === me),
    permissions,
    canUpload: permissions.send && ctx.server()?.features.attachments.enabled === true,
    frozen: row.server.policy.frozen,
    sendUntil: parseTime(row.server.policy.send_until),
    muted: overlay.muted ?? row.server.notifications_muted,
    archived: overlay.archived ?? row.server.archived,
    unreadCount: readCovers(overlay, row, me) ? 0 : row.server.unread_count,
  };
}

/**
 * Whether the user's unfinished `read` already covers what the room's count is made of. The count
 * never includes the user's own messages, so a newest message of the user's own changes nothing;
 * a newest message of someone else, past the read position, is still unread.
 */
function readCovers(overlay: Overlay, row: RoomRow, me: string | undefined): boolean {
  if (overlay.read === undefined) return false;
  return overlay.read >= row.server.last_message_sequence || (me !== undefined && row.server.last_message_sender_id === me);
}

// ── Reading messages ──────────────────────────────────────────────────────────────────────────

function toAttachment(a: StoredAttachment): Attachment {
  return hasDetails(a)
    ? { id: a.id, contentType: a.content_type, filename: a.filename, sizeBytes: a.size_bytes, metadata: a.metadata }
    : { id: a.id };
}

function reactionsOf(row: MessageRow, me: string | undefined): Message["reactions"] {
  const byEmoji = new Map<string, { emoji: string; count: number; mine: boolean }>();
  for (const r of row.reactions) {
    const entry = byEmoji.get(r.emoji) ?? { emoji: r.emoji, count: 0, mine: false };
    entry.count += 1;
    if (r.user_id === me) entry.mine = true;
    byEmoji.set(r.emoji, entry);
  }
  return [...byEmoji.values()];
}

const keyOfRow = (row: MessageRow): string => (row.client_message_id === null ? `id:${row.id}` : `c:${row.client_message_id}`);

/** A send of this client that is not in the cache (yet), with what its message needs. */
interface PendingSend {
  entry: OutboxEntry;
  files: FileRow[];
}

/** What a message needs from the room besides itself. */
interface Env {
  ctx: ClientContext;
  live: Live;
  roomId: string;
  me: string | undefined;
  members: ReadonlyMap<string, ServerMember>;
  permissions: Record<string, boolean | number>;
  now: number;
  /** The key of a message that is the parent of a reply, by id. */
  parents: ReadonlyMap<string, string>;
}

async function messageOfRow(env: Env, row: MessageRow): Promise<Message> {
  const createdAt = parseTime(row.created_at) ?? 0;
  const deleted = row.deleted_at !== null;
  const mine = env.me !== undefined && row.sender_id === env.me;
  const key = keyOfRow(row);
  return {
    key,
    id: row.id,
    roomId: env.roomId,
    sender: senderOf(env.members, row.sender_id),
    text: deleted || row.body === null ? null : await env.live.decode(env.ctx, env.roomId, row.sender_id, row.id, row.revision, row.body),
    type: row.type,
    custom: row.custom,
    replyToKey: row.reply_to_id === null ? null : (env.parents.get(row.reply_to_id) ?? `id:${row.reply_to_id}`),
    createdAt,
    editedAt: parseTime(row.edited_at),
    deleted,
    canEdit: mine && !deleted && withinWindow(env.permissions["edit_own"], createdAt, env.now),
    canDelete: mine && !deleted && withinWindow(env.permissions["delete_own"], createdAt, env.now),
    attachments: row.attachments.map(toAttachment),
    reactions: reactionsOf(row, env.me),
    status: "sent",
    retry: () => undefined,
    discard: () => undefined,
  };
}

function entryError(error: EntryError): NaradaError {
  return new NaradaError({ code: error.code, action: error.action as NaradaError["action"], details: error.details });
}

async function messageOfSend(env: Env, send: PendingSend): Promise<Message> {
  const { entry, files } = send;
  const payload = entry.payload as SendPayload;
  const key = `c:${entry.op_id}`;
  const progress = env.live.uploadProgress(entry.op_id);
  const failed = entry.status === "failed";
  const message: Message = {
    key,
    id: null,
    roomId: env.roomId,
    sender: senderOf(env.members, env.me ?? ""),
    text: payload.text === null ? null : await env.live.decodeText(env.ctx, payload.text, { roomId: env.roomId, senderId: env.me ?? "" }),
    type: payload.type,
    custom: payload.custom,
    replyToKey: payload.reply_to_op !== undefined ? `c:${payload.reply_to_op}` : payload.reply_to_id === null ? null : (env.parents.get(payload.reply_to_id) ?? `id:${payload.reply_to_id}`),
    createdAt: entry.created_at,
    editedAt: null,
    deleted: false,
    canEdit: false,
    canDelete: false,
    attachments: files.map((f) => ({ id: f.file_id, filename: f.name, contentType: f.type, sizeBytes: f.size })),
    reactions: [],
    status: failed ? "failed" : entry.status === "done" ? "sent" : "pending",
    retry: () => env.live.fireAndForget(env.live.actionsOf().retry(env.roomId, key)),
    discard: () => env.live.fireAndForget(env.live.actionsOf().discard(env.roomId, key)),
  };
  if (failed && entry.error !== undefined) message.error = entryError(entry.error);
  if (progress !== undefined && progress.total > 0) message.uploadProgress = progress.sent / progress.total;
  return message;
}

/** The keys of the messages that replies name by id: the message's own key when it is cached. */
async function replyKeys(tx: ReadTx, roomId: string, wanted: Iterable<string>, known: ReadonlyMap<string, string>): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const id of wanted) {
    const have = known.get(id);
    if (have !== undefined) {
      out.set(id, have);
      continue;
    }
    const rows = await tx.getAll("messages", "by_id", { lower: id, upper: id });
    const row = rows.find((r) => r["room_id"] === roomId) as unknown as MessageRow | undefined;
    if (row !== undefined) out.set(id, keyOfRow(row));
  }
  return out;
}

function repliedTo(rows: readonly MessageRow[], sends: readonly PendingSend[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) if (row.reply_to_id !== null) ids.add(row.reply_to_id);
  for (const { entry } of sends) {
    const id = (entry.payload as SendPayload).reply_to_id;
    if (id !== null) ids.add(id);
  }
  return ids;
}

/** What a message read touches (`meta` for the user id), and what a message query depends on (not `meta`: it changes with every sync page). */
const MESSAGE_READ = ["rooms", "messages", "hidden_messages", "outbox", "outbox_files", "meta"];
const MESSAGE_DEPS = ["rooms", "messages", "hidden_messages", "outbox", "outbox_files"];

interface RawMessages {
  me: string | undefined;
  room: RoomRow | undefined;
  /** The cached messages up to the range end, hidden ones left out, then the sends' own rows beyond it. */
  rows: MessageRow[];
  /** The sends the cache does not hold. */
  sends: PendingSend[];
  parents: Map<string, string>;
}

async function readMessages(tx: ReadTx, roomId: string): Promise<RawMessages> {
  const me = await getMeta<string>(tx, "user_id");
  const room = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
  const end = room?.local.range_end ?? null;
  const hidden = new Set((await tx.getAll("hidden_messages", null, { prefix: [roomId] })).map((r) => r["message_id"] as string));
  const stored = end === null ? [] : ((await tx.getAll("messages", null, { lower: [roomId], upper: [roomId, end] })) as unknown as MessageRow[]);
  const rows = stored.filter((r) => !hidden.has(r.id));
  const byClient = new Map(rows.filter((r) => r.client_message_id !== null).map((r) => [r.client_message_id as string, r]));
  const sends: PendingSend[] = [];
  for (const entry of await roomEntries(tx, roomId)) {
    if (entry.kind !== "send") continue;
    // A send whose message is cached shows as that message, in its place; a finished one may be
    // stored beyond the range end (the cursor has not reached it): it shows after the others.
    let row = byClient.get(entry.op_id);
    if (row === undefined && me !== undefined) {
      const [own] = await tx.getAll("messages", "by_client_message_id", { lower: [roomId, me, entry.op_id], upper: [roomId, me, entry.op_id] });
      row = own as unknown as MessageRow | undefined;
      if (row !== undefined && !hidden.has(row.id)) {
        rows.push(row);
        byClient.set(entry.op_id, row);
      } else row = undefined;
    }
    if (row === undefined) sends.push({ entry, files: await fileRowsOf(tx, entry) });
  }
  const known = new Map(rows.map((r) => [r.id, keyOfRow(r)]));
  const parents = await replyKeys(tx, roomId, repliedTo(rows, sends), known);
  return { me, room, rows, sends, parents };
}

function envOf(live: Live, ctx: ClientContext, roomId: string, raw: { me: string | undefined; room: RoomRow | undefined; parents: Map<string, string> }): Env {
  return {
    ctx,
    live,
    roomId,
    me: raw.me,
    members: membersById(raw.room),
    permissions: raw.room?.server.policy.permissions ?? {},
    now: ctx.now(),
    parents: raw.parents,
  };
}

/** The cached messages in sequence order with the pending sends merged in by `created_at` (stored first on a tie). */
function merge(stored: Message[], pending: Message[]): Message[] {
  const out: Message[] = [];
  let next = 0;
  for (const message of stored) {
    while (next < pending.length && (pending[next] as Message).createdAt < message.createdAt) out.push(pending[next++] as Message);
    out.push(message);
  }
  while (next < pending.length) out.push(pending[next++] as Message);
  return out;
}

async function loadMessages(live: Live, ctx: ClientContext, roomId: string): Promise<MessagesSnapshot> {
  const raw = await ctx.store.read(MESSAGE_READ, (tx) => readMessages(tx, roomId));
  const env = envOf(live, ctx, roomId, raw);
  const stored = await Promise.all(raw.rows.map((row) => messageOfRow(env, row)));
  const pending = (await Promise.all(raw.sends.map((send) => messageOfSend(env, send)))).sort((a, b) => a.createdAt - b.createdAt);
  return {
    messages: merge(stored, pending),
    hasOlder: raw.room === undefined ? false : hasOlder(raw.room.local),
    isLoadingOlder: live.isLoadingOlder(roomId),
    isLoading: raw.room === undefined || raw.room.local.range_start === null,
  };
}

async function loadMessage(live: Live, ctx: ClientContext, roomId: string, key: string): Promise<Message | undefined> {
  const raw = await ctx.store.read(MESSAGE_READ, async (tx) => {
    const me = await getMeta<string>(tx, "user_id");
    const room = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
    const subject = await resolveKey(tx, roomId, key, me);
    if (subject === undefined) return undefined;
    let row: MessageRow | undefined;
    let send: PendingSend | undefined;
    if (subject.kind === "message") {
      row = subject.row;
      if (row === undefined || (await tx.get("hidden_messages", [roomId, row.id])) !== undefined) return undefined;
    } else send = { entry: subject.entry, files: await fileRowsOf(tx, subject.entry) };
    const parents = await replyKeys(tx, roomId, repliedTo(row === undefined ? [] : [row], send === undefined ? [] : [send]), new Map());
    return { me, room, row, send, parents };
  });
  if (raw === undefined) return undefined;
  const env = envOf(live, ctx, roomId, raw);
  return raw.row !== undefined ? messageOfRow(env, raw.row) : messageOfSend(env, raw.send as PendingSend);
}

// ── The inbox and the room ────────────────────────────────────────────────────────────────────

async function loadInbox(live: Live, ctx: ClientContext, archived: boolean): Promise<InboxSnapshot> {
  const raw = await ctx.store.read(["rooms", "messages", "outbox", "meta"], async (tx) => {
    const rooms = (await tx.getAll("rooms", "by_activity")) as unknown as RoomRow[];
    const entries = await unfinishedEntries(tx);
    const newest = new Map<string, MessageRow>();
    for (const r of rooms) {
      const [row] = await tx.getAll("messages", null, { prefix: [r.room_id] }, { reverse: true, limit: 1 });
      if (row !== undefined) newest.set(r.room_id, row as unknown as MessageRow);
    }
    return { rooms, entries, newest, me: await getMeta<string>(tx, "user_id"), synced: (await getMeta<string>(tx, "sync_cursor")) !== undefined };
  });
  const rows = [...raw.rooms].sort((a, b) => (a.local.activity_key < b.local.activity_key ? 1 : a.local.activity_key > b.local.activity_key ? -1 : 0));
  const rooms: InboxRoom[] = [];
  for (const row of rows) {
    const entries = raw.entries.filter((e) => e.room_id === row.room_id);
    const overlay = overlayOf(entries);
    if (row.server.hidden || overlay.hidden || (overlay.archived ?? row.server.archived) !== archived) continue;
    const view = roomView(ctx, row, raw.me, overlay);
    rooms.push({
      id: row.room_id,
      kind: row.server.kind,
      name: row.server.name,
      members: view.members,
      me: view.me,
      preview: await previewOf(live, ctx, row, raw.newest.get(row.room_id), entries, raw.me),
      lastMessageSenderId: row.server.last_message_sender_id,
      lastMessageAt: parseTime(row.server.last_message_at),
      unreadCount: view.unreadCount,
      muted: view.muted,
      archived: view.archived,
    });
  }
  return { rooms, isLoading: !raw.synced };
}

/**
 * The preview of a room (see the design, "Codec boundary"): the user's own pending send; else the
 * cached newest message when it is at least as new as the room's last message; else the server's
 * preview. The text goes through `decode`.
 */
async function previewOf(live: Live, ctx: ClientContext, row: RoomRow, cached: MessageRow | undefined, entries: readonly OutboxEntry[], me: string | undefined): Promise<string | null> {
  const roomId = row.room_id;
  const pending = entries.filter((e) => e.kind === "send" && (e.status === "queued" || e.status === "sending")).sort((a, b) => b.created_at - a.created_at)[0];
  if (pending !== undefined) {
    const text = (pending.payload as SendPayload).text;
    return text === null ? null : live.decodeText(ctx, text, { roomId, senderId: me ?? "" });
  }
  if (cached !== undefined && cached.sequence >= row.server.last_message_sequence && cached.deleted_at === null && cached.body !== null) {
    return live.decode(ctx, roomId, cached.sender_id, cached.id, cached.revision, cached.body);
  }
  const server = row.server.last_message_preview;
  if (server === null) return null;
  return live.decodeText(ctx, server, { roomId, senderId: row.server.last_message_sender_id ?? "" }, `p:${roomId}:${row.server.version}`);
}

async function loadRoom(ctx: ClientContext, roomId: string): Promise<RoomSnapshot> {
  const raw = await ctx.store.read(["rooms", "outbox", "meta"], async (tx) => ({
    row: (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined,
    entries: await roomEntries(tx, roomId),
    me: await getMeta<string>(tx, "user_id"),
  }));
  if (raw.row === undefined) return { room: undefined, isLoading: true };
  return { room: roomView(ctx, raw.row, raw.me, overlayOf(raw.entries)), isLoading: false };
}

// ── The service ───────────────────────────────────────────────────────────────────────────────

export interface LiveDeps {
  bus: LiveBus;
  coordinator: Coordinator;
  timelines: Timelines;
  actions: Actions;
  uploads: Uploads;
  presence: PresenceState;
  attachments: Attachments;
}

export class Live implements Service, LiveApi {
  readonly bus: LiveBus;
  private ctx: ClientContext | undefined;
  private readonly queries = new Map<string, Query<unknown>>();
  private readonly decoded = new Map<string, Promise<string | null>>();
  private readonly older = new Set<string>();
  private unsubscribeUploads: (() => void) | undefined;
  private progressTimer: unknown;
  private progressDirty = false;

  private readonly deps: LiveDeps;

  constructor(deps: LiveDeps) {
    this.deps = deps;
    this.bus = deps.bus;
  }

  // ── Service ─────────────────────────────────────────────────────────────────────────────────

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.deps.presence.attach(ctx);
    this.deps.attachments.attach(ctx);
    this.unsubscribeUploads = this.deps.uploads.subscribe(() => {
      this.onProgress();
    });
    for (const query of this.queries.values()) query.refresh();
  }

  stop(): Promise<void> {
    this.unsubscribeUploads?.();
    this.unsubscribeUploads = undefined;
    if (this.progressTimer !== undefined) this.ctx?.timers.clearTimeout(this.progressTimer);
    this.progressTimer = undefined;
    this.progressDirty = false;
    this.deps.presence.detach();
    this.deps.attachments.detach();
    // The context stays: the store stays open and the cache stays readable (see `Client.stop`).
    return Promise.resolve();
  }

  // ── What the queries use ────────────────────────────────────────────────────────────────────

  context(): ClientContext | undefined {
    return this.ctx;
  }

  timers(): ClientContext["timers"] | undefined {
    return this.ctx?.timers;
  }

  register(key: string, query: Query<unknown>): void {
    this.queries.set(key, query);
  }

  release(key: string, query: Query<unknown>): void {
    if (this.queries.get(key) === query) this.queries.delete(key);
  }

  actionsOf(): Actions {
    return this.deps.actions;
  }

  fireAndForget(promise: Promise<unknown>): void {
    promise.catch((err: unknown) => {
      this.ctx?.log("live").warn("a message action failed", { error: toNaradaError(err) });
    });
  }

  uploadProgress(opId: string): { sent: number; total: number } | undefined {
    return this.deps.uploads.progress(opId);
  }

  isLoadingOlder(roomId: string): boolean {
    return this.older.has(roomId);
  }

  /** The decoded text of a message, cached by message id and revision. A body the codec cannot decode shows as null. */
  decode(ctx: ClientContext, roomId: string, senderId: string, messageId: string, revision: number, body: string): Promise<string | null> {
    return this.decodeText(ctx, body, { roomId, senderId, messageId }, `${messageId}:${revision}`);
  }

  decodeText(ctx: ClientContext, text: string, codecCtx: { roomId: string; senderId: string; messageId?: string }, cacheKey?: string): Promise<string | null> {
    const cached = cacheKey === undefined ? undefined : this.decoded.get(cacheKey);
    if (cached !== undefined) return cached;
    const result = ctx.codec.decode(text, codecCtx).then(
      (decoded): string | null => decoded,
      (err: unknown) => {
        ctx.log("live").warn("a message body could not be decoded", { error: toNaradaError(err) });
        if (cacheKey !== undefined) this.decoded.delete(cacheKey);
        return null;
      },
    );
    if (cacheKey !== undefined) {
      this.decoded.set(cacheKey, result);
      if (this.decoded.size > DECODE_CACHE_SIZE) this.decoded.delete(this.decoded.keys().next().value as string);
    }
    return result;
  }

  /** Upload progress: the message queries re-read at most once per PROGRESS_THROTTLE_MS. */
  private onProgress(): void {
    const ctx = this.ctx;
    if (ctx === undefined) return;
    if (this.progressTimer !== undefined) {
      this.progressDirty = true;
      return;
    }
    for (const query of this.queries.values()) if (query.kind === "messages" || query.kind === "message") query.refresh();
    this.progressTimer = ctx.timers.setTimeout(() => {
      this.progressTimer = undefined;
      if (!this.progressDirty) return;
      this.progressDirty = false;
      this.onProgress();
    }, PROGRESS_THROTTLE_MS);
  }

  // ── Queries ─────────────────────────────────────────────────────────────────────────────────

  private query<T>(key: string, kind: string, roomId: string | undefined, options: QueryOptions<T>): Subscribable<T> {
    let query = this.queries.get(key) as Query<T> | undefined;
    if (query === undefined) {
      query = new Query(this, key, kind, roomId, options);
      this.queries.set(key, query as Query<unknown>);
    }
    return query;
  }

  inbox(opts: { archived?: boolean } = {}): Subscribable<InboxSnapshot> {
    const archived = opts.archived === true;
    return this.query(`inbox:${archived}`, "inbox", undefined, {
      tables: ["rooms", "messages", "outbox", "meta"],
      rooms: "all",
      initial: { rooms: [], isLoading: true },
      read: (ctx) => loadInbox(this, ctx, archived),
    });
  }

  room(roomId: string): Subscribable<RoomSnapshot> {
    return this.query(`room:${roomId}`, "room", roomId, {
      tables: ["rooms", "outbox"],
      rooms: [roomId],
      initial: { room: undefined, isLoading: true },
      read: (ctx) => loadRoom(ctx, roomId),
      // `send` and `react` turn false when `send_until` passes.
      refreshIn: (value, now) => (value.room?.sendUntil != null && value.room.sendUntil > now ? value.room.sendUntil - now : undefined),
    });
  }

  messages(roomId: string): Subscribable<MessagesSnapshot> {
    return this.query(`messages:${roomId}`, "messages", roomId, {
      tables: MESSAGE_DEPS,
      rooms: [roomId],
      initial: { messages: [], hasOlder: false, isLoadingOlder: false, isLoading: true },
      read: (ctx) => loadMessages(this, ctx, roomId),
    });
  }

  message(roomId: string, key: string): Subscribable<Message | undefined> {
    return this.query(`message:${roomId}:${key}`, "message", roomId, {
      tables: MESSAGE_DEPS,
      rooms: [roomId],
      initial: undefined,
      read: (ctx) => loadMessage(this, ctx, roomId, key),
    });
  }

  typing(roomId: string): Subscribable<TypingSnapshot> {
    const presence = this.deps.presence;
    return this.query(`typing:${roomId}`, "typing", roomId, {
      tables: ["rooms"],
      rooms: [roomId],
      initial: { typingUsers: [] },
      read: async (ctx) => {
        const ids = presence.typingIds(roomId);
        if (ids.length === 0) return { typingUsers: [] };
        const row = await ctx.store.read(["rooms"], async (tx) => (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined);
        const members = membersById(row);
        return { typingUsers: ids.map((id) => senderOf(members, id)) };
      },
      sources: (refresh) => [presence.changes.subscribe(refresh)],
    });
  }

  presence(userIds: readonly string[]): Subscribable<PresenceSnapshot> {
    const ids = [...new Set(userIds)].sort();
    const presence = this.deps.presence;
    return this.query(`presence:${ids.join(",")}`, "presence", undefined, {
      tables: [],
      rooms: [],
      needsStore: false,
      initial: { statuses: presence.statusesOf(ids), intent: presence.intent() },
      read: () => Promise.resolve({ statuses: presence.statusesOf(ids), intent: presence.intent() }),
      sources: (refresh) => [presence.changes.subscribe(refresh), presence.watch(ids)],
    });
  }

  attachment(attachmentId: string): Subscribable<AttachmentSnapshot> {
    return this.deps.attachments.query(attachmentId);
  }

  // ── Actions ─────────────────────────────────────────────────────────────────────────────────

  mountRoom(roomId: string): () => void {
    return this.deps.coordinator.mountRoom(roomId);
  }

  async loadOlder(roomId: string): Promise<void> {
    if (this.older.has(roomId)) return;
    this.older.add(roomId);
    this.bus.emit({ tables: ["messages"], roomIds: [roomId] });
    try {
      await this.deps.timelines.loadOlder(roomId);
    } finally {
      this.older.delete(roomId);
      this.bus.emit({ tables: ["messages"], roomIds: [roomId] });
    }
  }

  async send(roomId: string, text: string, opts: SendOptions = {}): Promise<void> {
    await this.deps.actions.send(roomId, text, opts);
    // The server clears "typing…" on a send; the client says so too (see "Presence and typing").
    this.deps.presence.setTyping(roomId, false);
  }

  edit(roomId: string, key: string, text: string): Promise<void> {
    return this.deps.actions.edit(roomId, key, text);
  }

  remove(roomId: string, key: string): Promise<void> {
    return this.deps.actions.remove(roomId, key);
  }

  react(roomId: string, key: string, emoji: string, on: boolean): Promise<void> {
    return this.deps.actions.react(roomId, key, emoji, on);
  }

  hideMessage(roomId: string, key: string): Promise<void> {
    return this.deps.actions.hideMessage(roomId, key);
  }

  markRead(roomId: string, key?: string): Promise<void> {
    return this.deps.actions.markRead(roomId, key);
  }

  setMuted(roomId: string, muted: boolean): Promise<void> {
    return this.deps.actions.setMuted(roomId, muted);
  }

  setArchived(roomId: string, archived: boolean): Promise<void> {
    return this.deps.actions.setArchived(roomId, archived);
  }

  hide(roomId: string): Promise<void> {
    return this.deps.actions.hideRoom(roomId);
  }

  setTyping(roomId: string, typing: boolean): void {
    this.deps.presence.setTyping(roomId, typing);
  }

  setIntent(intent: PresenceIntent): Promise<void> {
    return this.deps.presence.setIntent(intent);
  }
}
