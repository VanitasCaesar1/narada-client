// The actions behind `useSend` and `useRoom` (see the design, "Public API and hooks") and
// `Message.retry()` / `Message.discard()`. Each one turns a user action into outbox entries
// (outbox/entries.ts has the rules) and resolves once the write is stored, not once it is sent.
//
// Keys. A message's `key` is `"c:" + client_message_id` (every message this client sends, pending or
// sent) or `"id:" + id`. A `c:` key names the send entry while its send is unfinished, then the
// message the entry's result (or the cached row) names; an `id:` key names the message.
//
// Sequence of an action that has async work before its write (a send, an edit):
//   1. a read transaction resolves the key and reads the message's state (`not_editable` for an edit
//      of a failed send);
//   2. the text goes through `encode` and the pre-send limits are checked (limits.ts);
//   3. one write transaction resolves the key again, applies the write rules and writes the entry;
//   4. the scheduler is kicked.
// An action with nothing to wait for does steps 1 and 3 in one write transaction. Every outbox
// write goes through `write()` below.

import { NaradaError, networkError, sdkError } from "./errors";
import type { ClientContext, Service } from "./client";
import { checkSendLimits, normalizeContentType } from "./limits";
import { getMeta } from "./meta";
import {
  OUTBOX_TABLES,
  getEntry,
  removeWithDependants,
  retryEntry,
  writeDelete,
  writeEdit,
  writeHideMessage,
  writeHideRoom,
  writeRead,
  writeReaction,
  writeRoomState,
  writeSend,
} from "./outbox/entries";
import type { FileRow, Subject, WriteEnv } from "./outbox/entries";
import type { RoomRow } from "./sync";
import type { MessageRow } from "./timeline/apply";
import type { ReadTx, WriteTx } from "./store/types";

/** What `send` takes besides the text. The file picker's references are `PickedFile`s (adapter.ts). */
export interface SendOptions {
  attachments?: import("./adapter").PickedFile[];
  /** The key of the message this one replies to. */
  replyTo?: string;
  custom?: Record<string, unknown>;
  /** `text` (the default) or `custom`. */
  type?: string;
}

function notFound(): NaradaError {
  return new NaradaError({ code: "message_not_found", action: "give_up", message: "The message is not known to this device." });
}

// ── Keys ──────────────────────────────────────────────────────────────────────────────────────

async function messageById(tx: ReadTx, roomId: string, id: string): Promise<MessageRow | undefined> {
  const rows = await tx.getAll("messages", "by_id", { lower: id, upper: id });
  return rows.find((r) => r["room_id"] === roomId) as unknown as MessageRow | undefined;
}

/** The cached message with this client id: this user's first, then any sender's. */
async function messageByClientId(tx: ReadTx, roomId: string, clientId: string, userId: string | undefined): Promise<MessageRow | undefined> {
  if (userId !== undefined) {
    const key = [roomId, userId, clientId];
    const [own] = await tx.getAll("messages", "by_client_message_id", { lower: key, upper: key });
    if (own !== undefined) return own as unknown as MessageRow;
  }
  const rows = await tx.getAll("messages", null, { prefix: [roomId] });
  return rows.find((r) => r["client_message_id"] === clientId) as unknown as MessageRow | undefined;
}

/**
 * What a key names: an unfinished send of this client, or a message. Undefined for a `c:` key that
 * names nothing this device knows. An `id:` key is a message even when it is not cached.
 */
export async function resolveKey(tx: ReadTx, roomId: string, key: string, userId: string | undefined): Promise<Subject | undefined> {
  if (key.startsWith("id:")) {
    const id = key.slice(3);
    return { kind: "message", messageId: id, row: await messageById(tx, roomId, id) };
  }
  if (!key.startsWith("c:")) return undefined;
  const clientId = key.slice(2);
  const entry = await getEntry(tx, clientId);
  if (entry !== undefined && entry.kind === "send" && entry.room_id === roomId) {
    if (entry.status !== "done") return { kind: "send", entry };
    const id = entry.result?.message_id;
    if (id !== undefined) return { kind: "message", messageId: id, row: await messageById(tx, roomId, id) };
  }
  const row = await messageByClientId(tx, roomId, clientId, userId);
  return row === undefined ? undefined : { kind: "message", messageId: row.id, row };
}

async function need(tx: ReadTx, roomId: string, key: string, userId: string | undefined): Promise<Subject> {
  const subject = await resolveKey(tx, roomId, key, userId);
  if (subject === undefined) throw notFound();
  return subject;
}

/** A QuotaExceededError (a store write, a Blob in IndexedDB) or an ENOSPC (a copy into app storage): the device is full. */
function asStorageFull(err: unknown): unknown {
  const full = err instanceof Error && (err.name === "QuotaExceededError" || (err as { code?: unknown }).code === "ENOSPC");
  return full ? sdkError("storage_full") : err;
}

// ── The service ───────────────────────────────────────────────────────────────────────────────

/** What Actions asks of the scheduler: the scheduler itself in the leader tab, a bus message to it in a follower (coordinator.ts). */
export interface OutboxControl {
  /** Something was written: run what is ready. */
  kick(): void;
  /** Stop the call of an entry that was removed. */
  cancel(opId: string): void;
  /** Remove the kept files of sends that are gone. */
  collect(): void;
}

export class Actions implements Service {
  private ctx: ClientContext | undefined;
  private readonly outbox: OutboxControl;

  constructor(outbox: OutboxControl) {
    this.outbox = outbox;
  }

  start(ctx: ClientContext): void {
    this.ctx = ctx;
  }

  stop(): Promise<void> {
    this.ctx = undefined;
    return Promise.resolve();
  }

  private running(): ClientContext {
    if (this.ctx === undefined) throw networkError("The client is not running.");
    return this.ctx;
  }

  /** One write transaction over the outbox's tables, with the rules' environment; kicks the scheduler once it commits. */
  private async write<T>(ctx: ClientContext, fn: (tx: WriteTx, env: WriteEnv) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await ctx.store.write(OUTBOX_TABLES, async (tx) =>
        fn(tx, { now: ctx.now(), uuid: () => ctx.adapter.randomUUID(), userId: await getMeta<string>(tx, "user_id") }),
      );
    } catch (err) {
      throw asStorageFull(err);
    }
    this.outbox.kick();
    return result;
  }

  // ── useSend ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Queues a send. Rejects with `limit_exceeded`, `not_supported` or `storage_full` before anything
   * is stored. Attachments are kept first (outside any transaction) under the send's op id, and the
   * entry and their `outbox_files` rows are written in one transaction; a failure after `keep`
   * removes the kept copies again.
   */
  async send(roomId: string, text: string, opts: SendOptions = {}): Promise<void> {
    const ctx = this.running();
    const picks = opts.attachments ?? [];
    if (picks.length > 0) {
      const server = ctx.server();
      if (server !== undefined && !server.features.attachments.enabled) throw sdkError("not_supported");
    }
    const custom = opts.custom ?? {};
    const userId = await ctx.store.read(["meta"], (tx) => getMeta<string>(tx, "user_id"));
    const body = await ctx.codec.encode(text, { roomId, senderId: userId ?? "" });
    checkSendLimits(ctx.server(), { body, custom, files: picks });
    const opId = ctx.adapter.randomUUID();
    const kept: Omit<FileRow, "op_id">[] = [];
    try {
      for (const pick of picks) {
        kept.push({
          file_id: ctx.adapter.randomUUID(),
          name: pick.name,
          type: normalizeContentType(pick.type),
          size: pick.size,
          kept: await ctx.adapter.files.keep(pick, opId),
        });
      }
      await this.write(ctx, async (tx, env) => {
        let replyToId: string | null = null;
        let replyToOp: string | undefined;
        if (opts.replyTo !== undefined) {
          const parent = await need(tx, roomId, opts.replyTo, env.userId);
          if (parent.kind === "message") replyToId = parent.messageId;
          else if (parent.entry.status === "failed") throw sdkError("dependency_failed", { op_id: parent.entry.op_id });
          else replyToOp = parent.entry.op_id;
        }
        await writeSend(
          tx,
          env,
          roomId,
          {
            // A message of files only carries no body.
            text: picks.length > 0 && body === "" ? null : body,
            type: opts.type ?? "text",
            custom,
            reply_to_id: replyToId,
            ...(replyToOp === undefined ? {} : { reply_to_op: replyToOp }),
            file_ids: kept.map((f) => f.file_id),
          },
          picks.length > 0 ? { opId, files: kept } : undefined,
        );
      });
    } catch (err) {
      for (const file of kept) {
        try {
          await ctx.adapter.files.remove(file.kept);
        } catch (removeErr) {
          ctx.log("actions").warn("a kept file could not be removed after a failed send", { error: removeErr });
        }
      }
      throw asStorageFull(err);
    }
  }

  /** Edits a message. A queued send is rewritten; a failed one is `not_editable`. */
  async edit(roomId: string, key: string, text: string): Promise<void> {
    const ctx = this.running();
    const { subject, userId } = await ctx.store.read(OUTBOX_TABLES, async (tx) => {
      const userId = await getMeta<string>(tx, "user_id");
      return { userId, subject: await need(tx, roomId, key, userId) };
    });
    if (subject.kind === "send" && subject.entry.status === "failed") throw sdkError("not_editable");
    const body = await ctx.codec.encode(text, {
      roomId,
      senderId: userId ?? "",
      ...(subject.kind === "message" ? { messageId: subject.messageId } : {}),
    });
    checkSendLimits(ctx.server(), { body, custom: {} });
    await this.write(ctx, async (tx, env) => {
      await writeEdit(tx, env, roomId, await need(tx, roomId, key, env.userId), body);
    });
  }

  /** Deletes a message; on a failed send this is `discard()`. A send that is uploading stops uploading. */
  async remove(roomId: string, key: string): Promise<void> {
    const ctx = this.running();
    const removed = await this.write(ctx, async (tx, env) => writeDelete(tx, env, roomId, await need(tx, roomId, key, env.userId)));
    for (const entry of removed) if (entry.status === "sending") this.outbox.cancel(entry.op_id);
    this.outbox.collect();
  }

  async react(roomId: string, key: string, emoji: string, on: boolean): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, async (tx, env) => {
      await writeReaction(tx, env, roomId, await need(tx, roomId, key, env.userId), emoji, on);
    });
  }

  /** Hides a message for this user. It leaves the cache at once. A send that is not finished is not hidden: delete it instead. */
  async hideMessage(roomId: string, key: string): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, async (tx, env) => {
      const subject = await need(tx, roomId, key, env.userId);
      if (subject.kind === "message") await writeHideMessage(tx, env, roomId, subject.messageId);
    });
  }

  // ── useRoom ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Marks the room read up to the message `key` names, or up to the newest cached message when
   * there is no key. A pending message is skipped. The position never goes down.
   */
  async markRead(roomId: string, key?: string): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, async (tx, env) => {
      const room = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
      let message: MessageRow | undefined;
      if (key !== undefined) {
        const subject = await need(tx, roomId, key, env.userId);
        if (subject.kind === "send") return;
        message = subject.row;
        if (message === undefined) throw notFound();
      } else if (room?.local.range_end !== null && room?.local.range_end !== undefined) {
        const [newest] = await tx.getAll("messages", null, { lower: [roomId], upper: [roomId, room.local.range_end] }, { reverse: true, limit: 1 });
        message = newest as unknown as MessageRow | undefined;
      }
      if (message === undefined) return;
      await writeRead(tx, env, roomId, message.id, message.sequence, room?.server.last_read_sequence ?? 0);
    });
  }

  async setMuted(roomId: string, muted: boolean): Promise<void> {
    await this.roomState(roomId, "room_mute", muted);
  }

  async setArchived(roomId: string, archived: boolean): Promise<void> {
    await this.roomState(roomId, "room_archive", archived);
  }

  private async roomState(roomId: string, kind: "room_mute" | "room_archive", value: boolean): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, async (tx, env) => {
      const room = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
      const server = room === undefined ? undefined : kind === "room_mute" ? room.server.notifications_muted : room.server.archived;
      await writeRoomState(tx, env, roomId, kind, value, server);
    });
  }

  async hideRoom(roomId: string): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, (tx, env) => writeHideRoom(tx, env, roomId));
  }

  // ── Message.retry() and Message.discard() ───────────────────────────────────────────────────

  /** `retry()` of a failed send: it runs again, with its counters reset. */
  async retry(roomId: string, key: string): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, async (tx, env) => {
      const subject = await resolveKey(tx, roomId, key, env.userId);
      if (subject?.kind === "send") await retryEntry(tx, subject.entry);
    });
  }

  /** `discard()` of a failed send: it is deleted, with what depends on it. It can leave a message the server did record. */
  async discard(roomId: string, key: string): Promise<void> {
    const ctx = this.running();
    await this.write(ctx, async (tx, env) => {
      const subject = await resolveKey(tx, roomId, key, env.userId);
      if (subject?.kind === "send" && subject.entry.status === "failed") await removeWithDependants(tx, subject.entry);
    });
    this.outbox.collect();
  }
}
