import type { ReactElement, ReactNode } from "react";
import { vi } from "vitest";
import type { Client, ConnectionStatus, Inspection, Message, Subscribable } from "@narada/core";
import { NaradaProvider } from "@narada/react";

/** A live query held by hand. */
export class Source<T> implements Subscribable<T> {
  private readonly listeners = new Set<() => void>();
  private value: T;
  constructor(value: T) {
    this.value = value;
  }
  get(): T {
    return this.value;
  }
  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => void this.listeners.delete(cb);
  }
  set(value: T): void {
    this.value = value;
    for (const cb of [...this.listeners]) cb();
  }
}

/** The few parts of a client the demo's own components use. */
export function fakeClient() {
  const api = {
    connection: new Source<ConnectionStatus>({ state: "online" }),
    edit: vi.fn<(roomId: string, key: string, text: string) => Promise<void>>(() => Promise.resolve()),
    remove: vi.fn<(roomId: string, key: string) => Promise<void>>(() => Promise.resolve()),
    inspect: vi.fn<() => Promise<Inspection>>(),
  };
  const client = api as unknown as Client;
  const wrapper = ({ children }: { children?: ReactNode }): ReactElement => <NaradaProvider client={client}>{children}</NaradaProvider>;
  return { api, client, wrapper };
}

/** An own, sent message with edit and delete allowed. */
export function ownMessage(over: Partial<Message> = {}): Message {
  return {
    key: "c:message1",
    id: "message1",
    roomId: "room1",
    sender: { userId: "user1", displayName: "Ada", avatarUrl: null },
    text: "hello",
    type: "text",
    custom: null,
    replyToKey: null,
    createdAt: Date.UTC(2030, 2, 5, 12),
    editedAt: null,
    deleted: false,
    canEdit: true,
    canDelete: true,
    attachments: [],
    reactions: [],
    status: "sent",
    retry: () => undefined,
    discard: () => undefined,
    ...over,
  };
}
