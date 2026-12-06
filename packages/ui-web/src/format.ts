// Text the kit formats for people: times, day labels, sizes, names. Everything goes through Intl,
// so the browser's locale decides the wording and the order.

import { dayKey } from "@narada/react";
import type { InboxRoom, Sender } from "@narada/core";

const DAY_MS = 86_400_000;

const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekdayShort = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dateShort = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const dateShortYear = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric" });
const dateLong = new Intl.DateTimeFormat(undefined, { weekday: "long", month: "long", day: "numeric" });
const dateLongYear = new Intl.DateTimeFormat(undefined, { weekday: "long", year: "numeric", month: "long", day: "numeric" });
const relativeDay = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const list = new Intl.ListFormat(undefined, { style: "long", type: "conjunction" });

/** The time of day, "3:07 PM". */
export function formatClock(at: number): string {
  return clock.format(at);
}

/** Whole days from `day` (`YYYY-MM-DD`) to the day `now` falls on; 0 for today, 1 for yesterday. */
function daysBefore(day: string, now: number): number {
  const utc = (key: string): number => {
    const [y = 0, m = 1, d = 1] = key.split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((utc(dayKey(now)) - utc(day)) / DAY_MS);
}

function localDate(day: string): Date {
  const [y = 0, m = 1, d = 1] = day.split("-").map(Number);
  return new Date(y, m - 1, d, 12);
}

function capitalize(text: string): string {
  return text === "" ? text : text.charAt(0).toLocaleUpperCase() + text.slice(1);
}

/** The label of a day separator: "Today", "Yesterday", then the date with its weekday (and the year when it is not this year's). */
export function formatDayLabel(day: string, now: number = Date.now()): string {
  const ago = daysBefore(day, now);
  if (ago === 0 || ago === 1) return capitalize(relativeDay.format(-ago, "day"));
  const sameYear = day.slice(0, 4) === dayKey(now).slice(0, 4);
  return (sameYear ? dateLong : dateLongYear).format(localDate(day));
}

/** The time an inbox row shows: the time of day today, "Yesterday", the weekday within the week, else the date. */
export function formatRowTime(at: number, now: number = Date.now()): string {
  const day = dayKey(at);
  const ago = daysBefore(day, now);
  if (ago <= 0) return formatClock(at);
  if (ago === 1) return capitalize(relativeDay.format(-1, "day"));
  if (ago < 7) return weekdayShort.format(at);
  return (day.slice(0, 4) === dayKey(now).slice(0, 4) ? dateShort : dateShortYear).format(at);
}

const UNITS = ["B", "kB", "MB", "GB"] as const;

/** A file size: "412 kB". */
export function formatBytes(bytes: number): string {
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < UNITS.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${new Intl.NumberFormat(undefined, { maximumFractionDigits: value < 10 && unit > 0 ? 1 : 0 }).format(value)} ${UNITS[unit]}`;
}

/** What a room is called: its name, or its members' names. `exclude` is the user's own id, when the caller knows it. */
export function roomTitle(room: Pick<InboxRoom, "name" | "members">, exclude?: string): string {
  if (room.name !== null && room.name.trim() !== "") return room.name;
  const names = room.members.filter((m) => m.userId !== exclude).map((m) => m.displayName).filter((n) => n !== "");
  return names.length > 0 ? names.join(", ") : "Conversation";
}

/** One or two letters for an avatar without a picture. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return "?";
  const first = Array.from(words[0] ?? "")[0] ?? "?";
  const last = words.length > 1 ? (Array.from(words[words.length - 1] ?? "")[0] ?? "") : "";
  return (first + last).toLocaleUpperCase();
}

/** "Ada is typing", "Ada and Bo are typing", "Ada, Bo and 2 others are typing". */
export function typingLabel(users: readonly Sender[]): string {
  const names = users.map((u) => (u.displayName === "" ? "Someone" : u.displayName));
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} others`] : names;
  return `${list.format(shown)} ${names.length === 1 ? "is" : "are"} typing`;
}
