// Message grouping and the items of a thread. The rules are the design's "Layout rules":
//  - messages group when they have the same sender, fall on the same day, the later one is at most
//    5 minutes after the earlier, and neither is a system message;
//  - a bubble uses the `bubble` radius everywhere except on the sender's side where it joins its
//    neighbor, where it uses `bubbleJoined`;
//  - a day separator goes before the first message of each day.

import type { Message } from "@narada/core";
import { dayKey, sameDay } from "./days";

/** Where a message sits in its group. */
export type GroupPosition = "single" | "first" | "middle" | "last";

export const GROUP_GAP_MS = 5 * 60 * 1000;

export interface ThreadOptions {
  /** An IANA time zone for the days; the local one when absent. */
  timeZone?: string;
}

export interface ThreadMessage {
  kind: "message";
  /** The message's own `key`. */
  key: string;
  message: Message;
  position: GroupPosition;
}

export interface ThreadDay {
  kind: "day";
  /** `"day:" + dayKey`, unique in the thread. */
  key: string;
  /** The day, `YYYY-MM-DD`. */
  day: string;
  /** The time of the first message of the day. */
  at: number;
}

export type ThreadItem = ThreadMessage | ThreadDay;

function isSystem(message: Message): boolean {
  return message.type === "system";
}

/** True when `later` joins the group of `earlier`. */
export function groupsWith(earlier: Message, later: Message, opts: ThreadOptions = {}): boolean {
  return (
    !isSystem(earlier) &&
    !isSystem(later) &&
    earlier.sender.userId === later.sender.userId &&
    Math.abs(later.createdAt - earlier.createdAt) <= GROUP_GAP_MS &&
    sameDay(earlier.createdAt, later.createdAt, opts.timeZone)
  );
}

/** The position of each message in its group, in the order given (oldest first). */
export function groupPositions(messages: readonly Message[], opts: ThreadOptions = {}): GroupPosition[] {
  const joinsNext = messages.map((m, i) => {
    const next = messages[i + 1];
    return next !== undefined && groupsWith(m, next, opts);
  });
  return messages.map((_, i) => {
    const joinsPrevious = i > 0 && joinsNext[i - 1] === true;
    const next = joinsNext[i] === true;
    if (joinsPrevious) return next ? "middle" : "last";
    return next ? "first" : "single";
  });
}

export type CornerStyle = "bubble" | "bubbleJoined";

/** The radius token of each corner of a bubble. `start` is the side the sender's bubbles are not on, `end` the side they are. */
export interface BubbleCorners {
  topStart: CornerStyle;
  topEnd: CornerStyle;
  bottomStart: CornerStyle;
  bottomEnd: CornerStyle;
}

/**
 * The corners of a bubble: `bubbleJoined` on the sender's side where it joins a neighbor (the top
 * when a message comes before it in the group, the bottom when one comes after), `bubble` elsewhere.
 * The sender's side is the end for the user's own messages and the start for everyone else's.
 */
export function bubbleCorners(position: GroupPosition, mine: boolean): BubbleCorners {
  const top: CornerStyle = position === "middle" || position === "last" ? "bubbleJoined" : "bubble";
  const bottom: CornerStyle = position === "first" || position === "middle" ? "bubbleJoined" : "bubble";
  return mine
    ? { topStart: "bubble", topEnd: top, bottomStart: "bubble", bottomEnd: bottom }
    : { topStart: top, topEnd: "bubble", bottomStart: bottom, bottomEnd: "bubble" };
}

/** The messages with their group positions and a day item before the first message of each day. */
export function threadItems(messages: readonly Message[], opts: ThreadOptions = {}): ThreadItem[] {
  const positions = groupPositions(messages, opts);
  const items: ThreadItem[] = [];
  let day: string | undefined;
  messages.forEach((message, i) => {
    const today = dayKey(message.createdAt, opts.timeZone);
    if (today !== day) {
      day = today;
      items.push({ kind: "day", key: `day:${today}`, day: today, at: message.createdAt });
    }
    items.push({ kind: "message", key: message.key, message, position: positions[i] ?? "single" });
  });
  return items;
}
