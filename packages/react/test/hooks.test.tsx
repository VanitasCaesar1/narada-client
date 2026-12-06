import { StrictMode } from "react";
import type { ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type {
  AttachmentSnapshot,
  Client,
  ConnectionState,
  InboxSnapshot,
  Message,
  MessagesSnapshot,
  PresenceSnapshot,
  RoomSnapshot,
  Subscribable,
  TypingSnapshot,
} from "@narada/core";
import {
  NaradaProvider,
  useAttachment,
  useClient,
  useConnection,
  useInbox,
  useMessage,
  useMessages,
  usePresence,
  useRoom,
  useSend,
  useTyping,
} from "../src";
import { message } from "./messages";

/** A live query by hand: a value, and a count of who listens. */
class Source<T> implements Subscribable<T> {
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

const room = {
  id: "room1",
  kind: "group",
  name: "Team",
  members: [{ userId: "user1", displayName: "Ada", avatarUrl: null, subject: "ada", role: "member" }],
  me: { userId: "user1", displayName: "Ada", avatarUrl: null, subject: "ada", role: "member" },
  permissions: { send: true, react: true, hideMessage: true, hideRoom: true, mute: true, archive: true, leave: true, removeMember: false },
  canUpload: true,
  frozen: false,
  sendUntil: null,
  muted: false,
  archived: false,
  unreadCount: 0,
};

function fake() {
  const sources = {
    connection: new Source<ConnectionState>({ state: "connecting" }),
    inbox: new Source<InboxSnapshot>({ rooms: [], isLoading: true }),
    room: new Source<RoomSnapshot>({ room: undefined, isLoading: true }),
    messages: new Source<MessagesSnapshot>({ messages: [], hasOlder: false, isLoadingOlder: false, isLoading: true }),
    message: new Source<Message | undefined>(undefined),
    typing: new Source<TypingSnapshot>({ typingUsers: [] }),
    presence: new Source<PresenceSnapshot>({ statuses: {}, intent: undefined }),
    attachment: new Source<AttachmentSnapshot>({ url: undefined, contentType: undefined, filename: undefined, status: "loading", refresh: () => Promise.resolve() }),
  };
  const unmount = vi.fn();
  const mounted: string[] = [];
  const api = {
    connection: sources.connection,
    inbox: vi.fn(() => sources.inbox),
    room: vi.fn(() => sources.room),
    messages: vi.fn(() => sources.messages),
    message: vi.fn(() => sources.message),
    typing: vi.fn(() => sources.typing),
    presence: vi.fn(() => sources.presence),
    attachment: vi.fn(() => sources.attachment),
    mountRoom: vi.fn((roomId: string) => {
      mounted.push(roomId);
      return () => {
        mounted.splice(mounted.indexOf(roomId), 1);
        unmount(roomId);
      };
    }),
    loadOlder: vi.fn(() => Promise.resolve()),
    send: vi.fn(() => Promise.resolve()),
    edit: vi.fn(() => Promise.resolve()),
    remove: vi.fn(() => Promise.resolve()),
    react: vi.fn(() => Promise.resolve()),
    hideMessage: vi.fn(() => Promise.resolve()),
    markRead: vi.fn(() => Promise.resolve()),
    setMuted: vi.fn(() => Promise.resolve()),
    setArchived: vi.fn(() => Promise.resolve()),
    hide: vi.fn(() => Promise.resolve()),
    setTyping: vi.fn(),
    setIntent: vi.fn(() => Promise.resolve()),
  };
  const wrapper = ({ children }: { children?: ReactNode }): ReactNode => <NaradaProvider client={api as unknown as Client}>{children}</NaradaProvider>;
  return { api, sources, wrapper, mounted, unmount };
}

describe("provider", () => {
  it("gives the client to useClient", () => {
    const { api, wrapper } = fake();
    expect(renderHook(() => useClient(), { wrapper }).result.current).toBe(api);
  });

  it("makes a hook outside a provider fail with a message that names the provider", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() => renderHook(() => useConnection())).toThrow("NaradaProvider");
    spy.mockRestore();
  });
});

describe("useConnection", () => {
  it("follows the connection state", () => {
    const { sources, wrapper } = fake();
    const { result } = renderHook(() => useConnection(), { wrapper });
    expect(result.current).toEqual({ state: "connecting" });
    act(() => sources.connection.set({ state: "signed_out", reason: "logged_out" }));
    expect(result.current).toEqual({ state: "signed_out", reason: "logged_out" });
  });

  it("stops listening on unmount", () => {
    const { sources, wrapper } = fake();
    const { unmount } = renderHook(() => useConnection(), { wrapper });
    expect(sources.connection.listeners.size).toBe(1);
    unmount();
    expect(sources.connection.listeners.size).toBe(0);
  });
});

describe("useInbox", () => {
  it("asks the client once per option set, however often it renders", () => {
    const { api, sources, wrapper } = fake();
    const { result, rerender } = renderHook((p: { archived?: boolean }) => useInbox({ ...p }), { wrapper, initialProps: { archived: true } });
    rerender({ archived: true });
    act(() => sources.inbox.set({ rooms: [], isLoading: false }));
    expect(result.current.isLoading).toBe(false);
    expect(api.inbox).toHaveBeenCalledTimes(1);
    expect(api.inbox).toHaveBeenCalledWith({ archived: true });
    rerender({ archived: false });
    expect(api.inbox).toHaveBeenLastCalledWith({ archived: false });
  });

  it("asks with no options for the default inbox", () => {
    const { api, wrapper } = fake();
    renderHook(() => useInbox(), { wrapper });
    expect(api.inbox).toHaveBeenCalledWith(undefined);
  });

  it("does not render again when the snapshot did not change", () => {
    const { sources, wrapper } = fake();
    let renders = 0;
    renderHook(
      () => {
        renders += 1;
        return useInbox();
      },
      { wrapper },
    );
    const before = renders;
    act(() => sources.inbox.set(sources.inbox.value));
    expect(renders).toBe(before);
  });
});

describe("useRoom", () => {
  it("returns the room, members, own membership and permissions, and loads while it has no row", () => {
    const { sources, wrapper } = fake();
    const { result } = renderHook(() => useRoom("room1"), { wrapper });
    expect(result.current).toMatchObject({ room: undefined, members: [], me: undefined, permissions: undefined, isLoading: true });
    act(() => sources.room.set({ room, isLoading: false }));
    expect(result.current.room).toBe(room);
    expect(result.current.members).toBe(room.members);
    expect(result.current.me).toBe(room.me);
    expect(result.current.permissions).toBe(room.permissions);
    expect(result.current.isLoading).toBe(false);
  });

  it("mounts the room while the component is mounted and releases it on unmount", () => {
    const { api, mounted, wrapper } = fake();
    const { unmount } = renderHook(() => useRoom("room1"), { wrapper });
    expect(api.mountRoom).toHaveBeenCalledWith("room1");
    expect(mounted).toEqual(["room1"]);
    unmount();
    expect(mounted).toEqual([]);
  });

  it("moves the mount when the room changes", () => {
    const { mounted, unmount, wrapper } = fake();
    const { rerender } = renderHook(({ id }) => useRoom(id), { wrapper, initialProps: { id: "room1" } });
    rerender({ id: "room2" });
    expect(mounted).toEqual(["room2"]);
    expect(unmount).toHaveBeenCalledWith("room1");
  });

  it("leaves nothing mounted after StrictMode's extra mount", () => {
    const { mounted, wrapper } = fake();
    const strict = ({ children }: { children?: ReactNode }): ReactNode => <StrictMode>{wrapper({ children })}</StrictMode>;
    const { unmount } = renderHook(() => useRoom("room1"), { wrapper: strict });
    expect(mounted).toEqual(["room1"]);
    unmount();
    expect(mounted).toEqual([]);
  });

  it("calls the actions for its own room, with the same functions on every render", () => {
    const { api, wrapper } = fake();
    const { result, rerender } = renderHook(() => useRoom("room1"), { wrapper });
    const first = result.current;
    rerender();
    expect(result.current.markRead).toBe(first.markRead);
    void result.current.markRead("id:message1");
    void result.current.markRead();
    void result.current.setMuted(true);
    void result.current.setArchived(true);
    void result.current.hide();
    expect(api.markRead).toHaveBeenNthCalledWith(1, "room1", "id:message1");
    expect(api.markRead).toHaveBeenNthCalledWith(2, "room1", undefined);
    expect(api.setMuted).toHaveBeenCalledWith("room1", true);
    expect(api.setArchived).toHaveBeenCalledWith("room1", true);
    expect(api.hide).toHaveBeenCalledWith("room1");
  });
});

describe("useMessages", () => {
  it("returns the messages with the paging fields, and keeps the same result while nothing changed", () => {
    const { sources, wrapper } = fake();
    const { result, rerender } = renderHook(() => useMessages("room1"), { wrapper });
    expect(result.current).toMatchObject({ messages: [], isLoading: true, hasOlder: false, isLoadingOlder: false });
    const m = message();
    act(() => sources.messages.set({ messages: [m], hasOlder: true, isLoadingOlder: false, isLoading: false }));
    const current = result.current;
    expect(current.messages).toEqual([m]);
    expect(current.hasOlder).toBe(true);
    rerender();
    expect(result.current).toBe(current);
  });

  it("mounts the room and releases it on unmount", () => {
    const { mounted, wrapper } = fake();
    const { unmount } = renderHook(() => useMessages("room1"), { wrapper });
    expect(mounted).toEqual(["room1"]);
    unmount();
    expect(mounted).toEqual([]);
  });

  it("loads older messages of its room", async () => {
    const { api, wrapper } = fake();
    const { result } = renderHook(() => useMessages("room1"), { wrapper });
    await act(() => result.current.loadOlder());
    expect(api.loadOlder).toHaveBeenCalledWith("room1");
  });

  it("holds the room once when a room screen uses both hooks, and keeps it while one is left", () => {
    const { mounted, wrapper } = fake();
    const both = renderHook(
      () => {
        useRoom("room1");
        useMessages("room1");
      },
      { wrapper },
    );
    expect(mounted).toEqual(["room1", "room1"]);
    both.unmount();
    expect(mounted).toEqual([]);
  });
});

describe("useSend", () => {
  it("calls the client's actions for its room", async () => {
    const { api, wrapper } = fake();
    const { result } = renderHook(() => useSend("room1"), { wrapper });
    await result.current.send("hello", { replyTo: "id:message1", custom: { a: 1 } });
    await result.current.send("plain");
    await result.current.edit("c:client1", "fixed");
    await result.current.remove("c:client1");
    await result.current.react("id:message1", "👍", true);
    await result.current.hideMessage("id:message1");
    expect(api.send).toHaveBeenNthCalledWith(1, "room1", "hello", { replyTo: "id:message1", custom: { a: 1 } });
    expect(api.send).toHaveBeenNthCalledWith(2, "room1", "plain", undefined);
    expect(api.edit).toHaveBeenCalledWith("room1", "c:client1", "fixed");
    expect(api.remove).toHaveBeenCalledWith("room1", "c:client1");
    expect(api.react).toHaveBeenCalledWith("room1", "id:message1", "👍", true);
    expect(api.hideMessage).toHaveBeenCalledWith("room1", "id:message1");
  });

  it("returns the client's rejection", async () => {
    const { api, wrapper } = fake();
    api.send.mockRejectedValueOnce(new Error("limit"));
    const { result } = renderHook(() => useSend("room1"), { wrapper });
    await expect(result.current.send("x")).rejects.toThrow("limit");
  });

  it("is the same object across renders and a new one for another room", () => {
    const { wrapper } = fake();
    const { result, rerender } = renderHook(({ id }) => useSend(id), { wrapper, initialProps: { id: "room1" } });
    const first = result.current;
    rerender({ id: "room1" });
    expect(result.current).toBe(first);
    rerender({ id: "room2" });
    expect(result.current).not.toBe(first);
  });

  it("does not mount the room", () => {
    const { api, wrapper } = fake();
    renderHook(() => useSend("room1"), { wrapper });
    expect(api.mountRoom).not.toHaveBeenCalled();
  });
});

describe("useTyping", () => {
  it("lists who is typing", () => {
    const { sources, wrapper } = fake();
    const { result } = renderHook(() => useTyping("room1"), { wrapper });
    expect(result.current.typingUsers).toEqual([]);
    const grace = { userId: "user2", displayName: "Grace", avatarUrl: null };
    act(() => sources.typing.set({ typingUsers: [grace] }));
    expect(result.current.typingUsers).toEqual([grace]);
  });

  it("sends the typing state of its room", () => {
    const { api, wrapper } = fake();
    const { result } = renderHook(() => useTyping("room1"), { wrapper });
    result.current.setTyping(true);
    expect(api.setTyping).toHaveBeenCalledWith("room1", true);
  });

  it("sends false when the component unmounts, and for the old room when the room changes", () => {
    const { api, wrapper } = fake();
    const { rerender, unmount } = renderHook(({ id }) => useTyping(id), { wrapper, initialProps: { id: "room1" } });
    expect(api.setTyping).not.toHaveBeenCalled();
    rerender({ id: "room2" });
    expect(api.setTyping).toHaveBeenCalledWith("room1", false);
    unmount();
    expect(api.setTyping).toHaveBeenLastCalledWith("room2", false);
  });
});

describe("usePresence", () => {
  it("returns the statuses and the user's own intent", () => {
    const { sources, wrapper } = fake();
    const { result } = renderHook(() => usePresence(["user1", "user2"]), { wrapper });
    expect(result.current.statuses).toEqual({});
    act(() => sources.presence.set({ statuses: { user1: "online", user2: "offline" }, intent: "dnd" }));
    expect(result.current.statuses).toEqual({ user1: "online", user2: "offline" });
    expect(result.current.intent).toBe("dnd");
  });

  it("asks once for a list that is a new array with the same users, in any order", () => {
    const { api, wrapper } = fake();
    const { rerender } = renderHook(({ ids }) => usePresence(ids), { wrapper, initialProps: { ids: ["user1", "user2"] } });
    rerender({ ids: ["user1", "user2"] });
    rerender({ ids: ["user2", "user1", "user2"] });
    expect(api.presence).toHaveBeenCalledTimes(1);
    expect(api.presence).toHaveBeenCalledWith(["user1", "user2"]);
    rerender({ ids: ["user1", "user3"] });
    expect(api.presence).toHaveBeenCalledTimes(2);
    expect(api.presence).toHaveBeenLastCalledWith(["user1", "user3"]);
  });

  it("sets the intent through the client and passes its rejection on", async () => {
    const { api, wrapper } = fake();
    const { result } = renderHook(() => usePresence([]), { wrapper });
    await result.current.setIntent("idle");
    expect(api.setIntent).toHaveBeenCalledWith("idle");
    api.setIntent.mockRejectedValueOnce(Object.assign(new Error("conflict"), { code: "version_conflict" }));
    await expect(result.current.setIntent("dnd")).rejects.toMatchObject({ code: "version_conflict" });
  });
});

describe("useMessage and useAttachment", () => {
  it("useMessage follows one message", () => {
    const { api, sources, wrapper } = fake();
    const { result } = renderHook(() => useMessage("room1", "id:message1"), { wrapper });
    expect(result.current).toBeUndefined();
    expect(api.message).toHaveBeenCalledWith("room1", "id:message1");
    const m = message();
    act(() => sources.message.set(m));
    expect(result.current).toBe(m);
  });

  it("useAttachment follows one attachment's URL and can refresh it", async () => {
    const { api, sources, wrapper } = fake();
    const refresh = vi.fn(() => Promise.resolve());
    const { result } = renderHook(() => useAttachment("attachment1"), { wrapper });
    expect(result.current.status).toBe("loading");
    expect(api.attachment).toHaveBeenCalledWith("attachment1");
    act(() => sources.attachment.set({ url: "https://files.example.com/a", contentType: "image/png", filename: "a.png", status: "ready", refresh }));
    expect(result.current).toMatchObject({ url: "https://files.example.com/a", status: "ready" });
    await result.current.refresh();
    expect(refresh).toHaveBeenCalled();
  });

  it("stops listening when the component goes", () => {
    const { sources, wrapper } = fake();
    const a = renderHook(() => useAttachment("attachment1"), { wrapper });
    const b = renderHook(() => useMessage("room1", "id:message1"), { wrapper });
    expect(sources.attachment.listeners.size).toBe(1);
    expect(sources.message.listeners.size).toBe(1);
    a.unmount();
    b.unmount();
    expect(sources.attachment.listeners.size).toBe(0);
    expect(sources.message.listeners.size).toBe(0);
  });
});
