import type { Member, PresenceStatus } from "@narada/core";

const WORDS: Record<PresenceStatus, string> = { online: "online", idle: "idle", dnd: "busy", offline: "offline" };

/**
 * One line about the other members of a room: how a person is, or how many of a group are online.
 * A user the server did not report is offline.
 */
export function presenceLabel(others: readonly Member[], statuses: Readonly<Record<string, PresenceStatus>>): string {
  const [only] = others;
  if (only === undefined) return "";
  if (others.length === 1) return `${only.displayName === "" ? "Someone" : only.displayName} is ${WORDS[statuses[only.userId] ?? "offline"]}`;
  const online = others.filter((m) => statuses[m.userId] === "online").length;
  return `${online} of ${others.length} online`;
}
