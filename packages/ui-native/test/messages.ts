import type { Message } from "@narada/core";

let counter = 0;

/** A sent message with defaults; `over` replaces any field. `createdAt` defaults to 12:00 UTC on 2030-03-05 plus the counter in seconds. */
export function message(over: Partial<Message> = {}): Message {
  counter += 1;
  const id = `message${counter}`;
  return {
    key: `id:${id}`,
    id,
    roomId: "room1",
    sender: { userId: "user1", displayName: "Ada", avatarUrl: null },
    text: `text ${counter}`,
    type: "text",
    custom: null,
    replyToKey: null,
    createdAt: Date.UTC(2030, 2, 5, 12, 0, counter),
    editedAt: null,
    deleted: false,
    canEdit: false,
    canDelete: false,
    attachments: [],
    reactions: [],
    status: "sent",
    retry: () => undefined,
    discard: () => undefined,
    ...over,
  };
}

export const MINUTE = 60_000;
