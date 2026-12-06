// The one cached range of a room's messages (see the design, "Timelines": "One cached range per
// room" and "The range while events apply"). `range_start` and `range_end` are sequence numbers in
// `rooms.local`; both are null when the room has none. A room never has holes: what cannot be kept
// contiguous is dropped.
//
// An empty room (a first page with no messages) has the range `[cursor + 1, cursor]`: nothing is
// cached because there is nothing to cache, and `message.created` for the next sequence number
// lands inside it.

import type { LocalRoom, RoomRow } from "../sync";
import type { WriteTx } from "../store/types";

/** The newest page of the first-open path (`GET /history`, `limit`), and the size of a `loadOlder` page. */
export const PAGE_SIZE = 50;
/** A gap of more events than this is not replayed: the room's cache is dropped and its newest page loaded. */
export const LARGE_GAP = 1000;

/** What a history page says about its range. */
export interface PageRange {
  /** The page's oldest message sequence number; undefined when the page is empty. */
  oldest: number | undefined;
  /** `has_more` of the page: whether older messages exist. */
  hasMore: boolean;
}

/** Whether `loadOlder` can find more: false until a range exists, and once a page said there is no more. */
export function hasOlder(local: LocalRoom): boolean {
  return local.range_start !== null && local.has_older !== false;
}

/** First open: the page is the range, ending at the cursor (the join reply's `high_water_sequence`). */
export function openRange(local: LocalRoom, cursor: number, page: PageRange): LocalRoom {
  return {
    ...local,
    cursor,
    range_start: page.oldest ?? cursor + 1,
    range_end: cursor,
    has_older: page.oldest !== undefined && page.hasMore,
  };
}

/**
 * Event number `sequence` (the cursor plus one, or the end of a replay page) was applied: the
 * cursor and the range end move up to it. A cursor never moves down.
 */
export function advance(local: LocalRoom, sequence: number): LocalRoom {
  if (local.cursor !== null && sequence <= local.cursor) return local;
  return { ...local, cursor: sequence, range_end: local.range_start === null ? null : sequence };
}

/** `loadOlder` stored a page: `range_start` goes down to its oldest message, and `hasOlder` follows its `has_more`. */
export function lowerStart(local: LocalRoom, page: PageRange): LocalRoom {
  const start = local.range_start;
  const lowered = page.oldest === undefined || start === null ? start : Math.min(start, page.oldest);
  return { ...local, range_start: lowered, has_older: page.oldest !== undefined && page.hasMore };
}

/** The cursor and the range of a room that has none. */
function clearedRange(local: LocalRoom): LocalRoom {
  return { ...local, cursor: null, range_start: null, range_end: null, has_older: false };
}

/**
 * Drops the room's cached messages and clears its cursor and range (the large-gap rule, and the
 * answer to `cursor_below_floor` and `cursor_after_high_water`): the next open takes the first-open
 * path. Does nothing for a room that is not stored.
 */
export async function dropRange(tx: WriteTx, roomId: string): Promise<void> {
  const row = (await tx.get("rooms", roomId)) as unknown as RoomRow | undefined;
  if (row === undefined) return;
  await tx.deleteRange("messages", null, { prefix: [roomId] });
  await tx.put("rooms", { ...row, local: clearedRange(row.local) } as unknown as Record<string, unknown>);
}
