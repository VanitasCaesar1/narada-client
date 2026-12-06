// Delivered receipts (see the design, "Timelines": "Delivered receipts"): a `receipt:delivered`
// event goes over the socket at most once per room per second, for the newest message received,
// outside the outbox, and only on a joined room channel.
//
// In stage 1, "delivered" means "received while the room was open on some tab or screen". A message
// that arrives while no view of the room is mounted (the channel is not joined, or only lingering)
// gets no receipt, and neither does one that was already sent for. The server drops a
// `receipt:delivered` over its rate limit and answers `{}`; the next one covers it, so nothing is
// retried or queued.

import type { Channels } from "./channels";
import type { ClientContext } from "./client";
import type { Logger } from "./log";
import { getMeta } from "./meta";

/** The shortest time between two `receipt:delivered` events of one room. */
export const RECEIPT_INTERVAL_MS = 1000;

/** A message another member sent, as the receipts need it. */
export interface ReceivedMessage {
  id: string;
  sequence: number;
  senderId: string;
}

interface RoomReceipts {
  /** The newest message received since the last send, not yet sent for. */
  pending?: { id: string; sequence: number };
  /** The highest sequence number a receipt was sent for. */
  sentSequence: number;
  lastSentAt?: number;
  timer?: unknown;
}

export class Receipts {
  private ctx: ClientContext | undefined;
  private log: Logger | undefined;
  private userId: string | undefined;
  private unsubscribeTicket: (() => void) | undefined;
  private readonly rooms = new Map<string, RoomReceipts>();

  private readonly channels: Channels;

  constructor(channels: Channels) {
    this.channels = channels;
  }

  start(ctx: ClientContext): void {
    this.ctx = ctx;
    this.log = ctx.log("receipts");
    this.userId = undefined;
    // The user's own messages need no receipt. `meta.user_id` is written by the network phase, which
    // ends after the services start: the stored one serves a restart, the ticket a first run.
    this.unsubscribeTicket = ctx.onTicket((ticket) => {
      this.userId = ticket.user_id;
    });
    ctx.store
      .read(["meta"], (tx) => getMeta<string>(tx, "user_id"))
      .then(
        (id) => {
          if (this.ctx === ctx) this.userId ??= id;
        },
        (err: unknown) => {
          this.log?.warn("the user id could not be read", { error: err });
        },
      );
  }

  stop(): void {
    this.unsubscribeTicket?.();
    this.unsubscribeTicket = undefined;
    for (const room of this.rooms.values()) this.clearTimer(room);
    this.rooms.clear();
    this.ctx = undefined;
    this.log = undefined;
  }

  /** Forgets what is waiting for a room (it was removed, or its cache was dropped). */
  forget(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room === undefined) return;
    this.clearTimer(room);
    this.rooms.delete(roomId);
  }

  /** A message of another member was received in the room, live or by replay. The newest one wins. */
  received(roomId: string, message: ReceivedMessage): void {
    const ctx = this.ctx;
    if (ctx === undefined || message.senderId === this.userId) return;
    let room = this.rooms.get(roomId);
    if (room === undefined) {
      room = { sentSequence: 0 };
      this.rooms.set(roomId, room);
    }
    if (message.sequence <= room.sentSequence) return;
    if (room.pending === undefined || message.sequence > room.pending.sequence) room.pending = { id: message.id, sequence: message.sequence };
    this.schedule(roomId, room, ctx);
  }

  private schedule(roomId: string, room: RoomReceipts, ctx: ClientContext): void {
    if (room.timer !== undefined) return;
    const wait = room.lastSentAt === undefined ? 0 : Math.max(0, room.lastSentAt + RECEIPT_INTERVAL_MS - ctx.now());
    if (wait === 0) {
      this.flush(roomId, room, ctx);
      return;
    }
    room.timer = ctx.timers.setTimeout(() => {
      delete room.timer;
      if (this.ctx === ctx) this.flush(roomId, room, ctx);
    }, wait);
  }

  private flush(roomId: string, room: RoomReceipts, ctx: ClientContext): void {
    const pending = room.pending;
    delete room.pending;
    if (pending === undefined) return;
    // Only a room that is open: a channel that lingers after its last view is not "open on a screen".
    if (this.channels.roomStatus(roomId) !== "joined") return;
    room.sentSequence = pending.sequence;
    room.lastSentAt = ctx.now();
    this.channels.push({ kind: "room", roomId }, "receipt:delivered", { message_id: pending.id }).catch((err: unknown) => {
      this.log?.debug("a delivered receipt could not be sent", { error: err });
    });
  }

  private clearTimer(room: RoomReceipts): void {
    if (room.timer !== undefined) this.ctx?.timers.clearTimeout(room.timer);
    delete room.timer;
  }
}
