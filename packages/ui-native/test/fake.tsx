import type { ReactElement, ReactNode } from "react";
import { vi } from "vitest";
import type {
  AttachmentSnapshot,
  Client,
  ConnectionState,
  InboxSnapshot,
  Member,
  Message,
  MessagesSnapshot,
  PresenceSnapshot,
  RoomSnapshot,
  RoomView,
  Subscribable,
  TypingSnapshot,
} from "@narada/core";
import { NaradaProvider } from "@narada/react";
import { NaradaThemeProvider } from "../src";
import type { NaradaThemeProviderProps } from "../src";

/** A live query by hand: a value, and who listens. */
export class Source<T> implements Subscribable<T> {
  value: T;
  listeners = new Set<() => void>();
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

export const ada: Member = { userId: "user1", displayName: "Ada", avatarUrl: null, subject: "ada", role: "member" };
export const bo: Member = { userId: "user2", displayName: "Bo", avatarUrl: null, subject: "bo", role: "member" };
export const cy: Member = { userId: "user3", displayName: "Cy", avatarUrl: null, subject: "cy", role: "member" };

export function roomView(over: Partial<RoomView> = {}): RoomView {
  return {
    id: "room1",
    kind: "group",
    name: "Team",
    members: [ada, bo, cy],
    me: ada,
    permissions: { send: true, react: true, hideMessage: true, hideRoom: true, mute: true, archive: true, leave: true, removeMember: false },
    canUpload: true,
    frozen: false,
    sendUntil: null,
    muted: false,
    archived: false,
    unreadCount: 0,
    ...over,
  };
}

export function readyAttachment(over: Partial<AttachmentSnapshot> = {}): AttachmentSnapshot {
  return { url: "https://files.example.com/a", contentType: "image/png", filename: "photo.png", status: "ready", refresh: () => Promise.resolve(), ...over };
}

/** A client of live queries held by hand. Rooms, messages, attachments and messages by key are looked up per id. */
export function fakeClient() {
  const connection = new Source<ConnectionState>({ state: "online" });
  const inbox = new Source<InboxSnapshot>({ rooms: [], isLoading: false });
  const rooms = new Map<string, Source<RoomSnapshot>>();
  const messages = new Map<string, Source<MessagesSnapshot>>();
  const typing = new Map<string, Source<TypingSnapshot>>();
  const single = new Map<string, Source<Message | undefined>>();
  const attachments = new Map<string, Source<AttachmentSnapshot>>();
  const presence = new Source<PresenceSnapshot>({ statuses: {}, intent: undefined });

  const pick = <T,>(map: Map<string, Source<T>>, id: string, initial: T): Source<T> => {
    let source = map.get(id);
    if (source === undefined) {
      source = new Source(initial);
      map.set(id, source);
    }
    return source;
  };

  const api = {
    connection,
    inbox: vi.fn(() => inbox),
    room: vi.fn((id: string) => pick(rooms, id, { room: roomView({ id }), isLoading: false })),
    messages: vi.fn((id: string) => pick(messages, id, { messages: [], hasOlder: false, isLoadingOlder: false, isLoading: false })),
    message: vi.fn((id: string, key: string) => pick(single, `${id}/${key}`, undefined)),
    typing: vi.fn((id: string) => pick(typing, id, { typingUsers: [] })),
    presence: vi.fn(() => presence),
    attachment: vi.fn((id: string) => pick(attachments, id, readyAttachment())),
    mountRoom: vi.fn(() => () => undefined),
    loadOlder: vi.fn(() => Promise.resolve()),
    send: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
    edit: vi.fn(() => Promise.resolve()),
    remove: vi.fn(() => Promise.resolve()),
    react: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
    hideMessage: vi.fn(() => Promise.resolve()),
    markRead: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
    setMuted: vi.fn(() => Promise.resolve()),
    setArchived: vi.fn(() => Promise.resolve()),
    hide: vi.fn(() => Promise.resolve()),
    setTyping: vi.fn(),
    setIntent: vi.fn(() => Promise.resolve()),
  };

  const client = api as unknown as Client;
  const wrapper = (props: Omit<NaradaThemeProviderProps, "children"> = {}) =>
    function Wrapper({ children }: { children?: ReactNode }): ReactElement {
      return (
        <NaradaProvider client={client}>
          <NaradaThemeProvider {...props}>{children}</NaradaThemeProvider>
        </NaradaProvider>
      );
    };

  return {
    api,
    client,
    wrapper,
    sources: {
      connection,
      inbox,
      room: (id = "room1") => pick(rooms, id, { room: roomView({ id }), isLoading: false }),
      messages: (id = "room1") => pick(messages, id, { messages: [], hasOlder: false, isLoadingOlder: false, isLoading: false }),
      message: (id: string, key: string) => pick(single, `${id}/${key}`, undefined),
      typing: (id = "room1") => pick(typing, id, { typingUsers: [] }),
      attachment: (id: string) => pick(attachments, id, readyAttachment()),
    },
  };
}
