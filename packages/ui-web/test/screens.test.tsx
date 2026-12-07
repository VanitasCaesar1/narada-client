import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InboxRoom, Message } from "@narada/core";
import { InboxScreen, RoomScreen } from "../src";
import type { ComposerProps, MessageBubbleProps, RoomRowProps } from "../src";
import { ada, bo, fakeClient, roomView } from "./fake";
import { stubLayout } from "./layout";
import type { Layout } from "./layout";
import { message } from "./messages";

let layout: Layout;
beforeEach(() => {
  layout = stubLayout();
});
afterEach(() => {
  layout.restore();
  vi.useRealTimers();
});

function inboxRoom(over: Partial<InboxRoom> = {}): InboxRoom {
  return { id: "room1", kind: "group", name: "Team", members: [ada, bo], me: ada, preview: "See you there", lastMessageSenderId: "user2", lastMessageAt: Date.UTC(2030, 2, 5, 12), unreadCount: 0, muted: false, archived: false, ...over };
}

describe("InboxScreen", () => {
  function setup(rooms: InboxRoom[], isLoading = false, props: Partial<Parameters<typeof InboxScreen>[0]> = {}) {
    const fake = fakeClient();
    fake.sources.inbox.set({ rooms, isLoading });
    const Wrapper = fake.wrapper();
    const onOpenRoom = vi.fn();
    const utils = render(
      <Wrapper>
        <InboxScreen onOpenRoom={onOpenRoom} {...props} />
      </Wrapper>,
    );
    return { fake, onOpenRoom, ...utils };
  }

  it("shows each room with its name, newest message and unread count", () => {
    setup([inboxRoom({ unreadCount: 3 }), inboxRoom({ id: "room2", name: "Lunch", preview: "Noon?", unreadCount: 0 })]);
    const first = screen.getByRole("button", { name: /Team/ });
    expect(within(first).getByText("See you there")).toBeTruthy();
    expect(within(first).getByText("3")).toBeTruthy();
    expect(within(first).getByText(/unread/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Lunch/ })).toBeTruthy();
  });

  it("opens a room when its row is pressed", () => {
    const { onOpenRoom } = setup([inboxRoom({ id: "room7", name: "Team" })]);
    fireEvent.click(screen.getByRole("button", { name: /Team/ }));
    expect(onOpenRoom).toHaveBeenCalledWith("room7");
  });

  it("names a direct room without a name after the other member, not the user", () => {
    setup([inboxRoom({ name: null, kind: "direct" })]);
    expect(screen.getByRole("button", { name: /Bo/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ada/ })).toBeNull();
  });

  it("names a room without a name after all its members when the room does not list the user", () => {
    setup([inboxRoom({ name: null, kind: "direct", me: undefined })]);
    expect(screen.getByRole("button", { name: /Ada, Bo/ })).toBeTruthy();
  });

  it("shows a muted unread count as muted", () => {
    setup([inboxRoom({ unreadCount: 2, muted: true })]);
    expect(screen.getByText(/unread, muted/)).toBeTruthy();
  });

  it("shows placeholders for rows only after a moment of loading", () => {
    vi.useFakeTimers();
    const { container } = setup([], true);
    expect(container.querySelector(".narada-inbox-skeleton")).toBeNull();
    act(() => void vi.advanceTimersByTime(200));
    expect(container.querySelector(".narada-inbox-skeleton")?.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".narada-inbox-scroll")?.getAttribute("aria-busy")).toBe("true");
  });

  it("says so when there are no rooms", () => {
    setup([]);
    expect(screen.getByText("No conversations yet.")).toBeTruthy();
  });

  it("does not say so while it is still loading", () => {
    setup([], true);
    expect(screen.queryByText("No conversations yet.")).toBeNull();
  });

  it("lets an app replace the row, with the row's own props", () => {
    const seen: RoomRowProps[] = [];
    function Row(props: RoomRowProps): ReactElement {
      seen.push(props);
      return <button onClick={props.onPress}>custom {props.room.name}</button>;
    }
    const { onOpenRoom } = setup([inboxRoom({ id: "room3" })], false, { components: { RoomRow: Row } });
    fireEvent.click(screen.getByRole("button", { name: "custom Team" }));
    expect(onOpenRoom).toHaveBeenCalledWith("room3");
    expect(seen[0]?.room.id).toBe("room3");
    expect(screen.queryByText("See you there")).toBeNull();
  });
});

describe("RoomScreen", () => {
  function setup(opts: { messages?: Message[]; unread?: number; props?: Partial<Parameters<typeof RoomScreen>[0]> } = {}) {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ unreadCount: opts.unread ?? 0 }), isLoading: false });
    fake.sources.messages().set({ messages: opts.messages ?? [], hasOlder: false, isLoadingOlder: false, isLoading: false });
    const Wrapper = fake.wrapper();
    const utils = render(
      <Wrapper>
        <RoomScreen roomId="room1" {...opts.props} />
      </Wrapper>,
    );
    return { fake, ...utils };
  }

  const theirs = (text: string): Message => message({ text, sender: { userId: "user2", displayName: "Bo", avatarUrl: null } });

  it("is a room with its title, thread and composer", () => {
    setup({ messages: [theirs("Hello")] });
    expect(screen.getByRole("heading", { name: "Team" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Team" })).toBeTruthy();
    expect(screen.getByText("Hello")).toBeTruthy();
    expect(screen.getByLabelText("Message")).toBeTruthy();
  });

  it("names a room without a name after the other members", () => {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ name: null, members: [ada, bo] }), isLoading: false });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <RoomScreen roomId="room1" />
      </Wrapper>,
    );
    expect(screen.getByRole("heading", { name: "Bo" })).toBeTruthy();
  });

  it("shows who is typing", () => {
    const { fake } = setup();
    act(() => fake.sources.typing().set({ typingUsers: [{ userId: "user2", displayName: "Bo", avatarUrl: null }] }));
    expect(screen.getByText("Bo is typing")).toBeTruthy();
  });

  it("says when the connection is down, in a status region", () => {
    const { fake } = setup();
    act(() => fake.sources.connection.set({ state: "offline" }));
    expect(screen.getByRole("status").textContent).toBe("Offline. Messages send when you're back online.");
  });

  describe("changing room", () => {
    it("leaves the files and the reply of the last room behind", async () => {
      const fake = fakeClient();
      fake.sources.messages("room2").set({ messages: [], hasOlder: false, isLoadingOlder: false, isLoading: false });
      const Wrapper = fake.wrapper();
      const pick = (): Promise<never[]> => Promise.resolve([{ name: "a.png", type: "image/png", size: 1 }] as never[]);
      const ui = (roomId: string): ReactElement => (
        <Wrapper>
          <RoomScreen roomId={roomId} pickAttachments={pick} />
        </Wrapper>
      );
      const { rerender } = render(ui("room1"));
      fireEvent.click(screen.getByRole("button", { name: "Attach" }));
      await screen.findByRole("list", { name: "Files to send" });
      rerender(ui("room2"));
      expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
    });
  });

  describe("reading", () => {
    it("marks a room with unread messages as read while the user looks at it", () => {
      const { fake } = setup({ unread: 2 });
      expect(fake.api.markRead).toHaveBeenCalledWith("room1", undefined);
    });

    it("does nothing for a room with none", () => {
      const { fake } = setup({ unread: 0 });
      expect(fake.api.markRead).not.toHaveBeenCalled();
    });

    it("marks the room read again when its first page lands, as the unread count does not change", () => {
      const { fake } = setup({ unread: 1 });
      fake.sources.messages().set({ messages: [], hasOlder: false, isLoadingOlder: false, isLoading: true });
      fake.api.markRead.mockClear();
      act(() => fake.sources.messages().set({ messages: [theirs("Hello")], hasOlder: false, isLoadingOlder: false, isLoading: false }));
      expect(fake.api.markRead).toHaveBeenCalledTimes(1);
      expect(fake.api.markRead).toHaveBeenCalledWith("room1", undefined);
    });

    it("does not mark a room with no unread messages read when one arrives", () => {
      const { fake } = setup({ unread: 0 });
      act(() => fake.sources.messages().set({ messages: [theirs("Hello")], hasOlder: false, isLoadingOlder: false, isLoading: false }));
      expect(fake.api.markRead).not.toHaveBeenCalled();
    });

    it("waits until the page is the visible tab", () => {
      const state = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      const { fake } = setup({ unread: 2 });
      expect(fake.api.markRead).not.toHaveBeenCalled();
      state.mockReturnValue("visible");
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      expect(fake.api.markRead).toHaveBeenCalledTimes(1);
      state.mockRestore();
    });
  });

  describe("message actions", () => {
    const open = (): void => {
      fireEvent.contextMenu(screen.getByText("Hello").closest(".narada-bubble") as HTMLElement);
    };

    it("opens a sheet on a right click, with reactions and Reply", () => {
      setup({ messages: [theirs("Hello")] });
      open();
      const sheet = screen.getByRole("dialog", { name: "Message actions" });
      expect(within(sheet).getByRole("button", { name: "Reply" })).toBeTruthy();
      expect(within(sheet).getAllByRole("button", { name: /^React with/ })).toHaveLength(6);
    });

    it("starts a reply: the composer shows it and takes focus", () => {
      vi.useFakeTimers();
      const { fake } = setup({ messages: [theirs("Hello")] });
      open();
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      act(() => void vi.advanceTimersByTime(200));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(screen.getByLabelText("Message"));
      fireEvent.change(screen.getByLabelText("Message"), { target: { value: "answer" } });
      fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Enter" });
      expect(fake.api.send.mock.calls.at(-1)?.[2]).toEqual({ replyTo: expect.stringMatching(/^id:message/) });
    });

    it("cancels the reply on Escape", () => {
      vi.useFakeTimers();
      const { container } = setup({ messages: [theirs("Hello")] });
      open();
      fireEvent.click(screen.getByRole("button", { name: "Reply" }));
      act(() => void vi.advanceTimersByTime(200));
      expect(container.querySelector(".narada-reply")).not.toBeNull();
      fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Escape" });
      expect(container.querySelector(".narada-reply")).toBeNull();
    });

    it("reacts, and takes a reaction back", () => {
      vi.useFakeTimers();
      const mine = message({ text: "Hello", reactions: [{ emoji: "👍", count: 1, mine: true }], sender: { userId: "user2", displayName: "Bo", avatarUrl: null } });
      const { fake } = setup({ messages: [mine] });
      open();
      fireEvent.click(screen.getByRole("button", { name: "React with ❤️" }));
      expect(fake.api.react).toHaveBeenLastCalledWith("room1", mine.key, "❤️", true);
      act(() => void vi.advanceTimersByTime(200));
      open();
      fireEvent.click(screen.getByRole("button", { name: "React with 👍" }));
      expect(fake.api.react).toHaveBeenLastCalledWith("room1", mine.key, "👍", false);
    });

    it("closes on Escape, and returns focus to where it was", () => {
      vi.useFakeTimers();
      setup({ messages: [theirs("Hello")] });
      const more = screen.getByRole("button", { name: "Message actions" });
      more.focus();
      fireEvent.click(more);
      const sheet = screen.getByRole("dialog", { name: "Message actions" });
      expect(sheet.contains(document.activeElement)).toBe(true);
      fireEvent.keyDown(sheet, { key: "Escape" });
      act(() => void vi.advanceTimersByTime(200));
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.activeElement).toBe(more);
    });

    it("offers no reactions in a room that does not allow them", () => {
      const fake = fakeClient();
      fake.sources.room().set({ room: roomView({ permissions: { send: true, react: false, hideMessage: true, hideRoom: true, mute: true, archive: true, leave: true, removeMember: false } }), isLoading: false });
      fake.sources.messages().set({ messages: [theirs("Hello")], hasOlder: false, isLoadingOlder: false, isLoading: false });
      const Wrapper = fake.wrapper();
      render(
        <Wrapper>
          <RoomScreen roomId="room1" />
        </Wrapper>,
      );
      open();
      expect(screen.queryByRole("button", { name: /^React with/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    });
  });

  describe("slots", () => {
    it("replaces the bubble, through the thread", () => {
      const seen: MessageBubbleProps[] = [];
      function Bubble(props: MessageBubbleProps): ReactElement {
        seen.push(props);
        return <div data-testid="custom-bubble">{props.message.text}</div>;
      }
      setup({ messages: [theirs("Hello")], props: { components: { MessageBubble: Bubble } } });
      expect(screen.getByTestId("custom-bubble").textContent).toBe("Hello");
      expect(typeof seen[0]?.onLongPress).toBe("function");
    });

    it("replaces the composer, with the composer's own props", () => {
      const seen: ComposerProps[] = [];
      function Compose(props: ComposerProps): ReactElement {
        seen.push(props);
        return <div data-testid="custom-composer" />;
      }
      const pickAttachments = (): Promise<never[]> => Promise.resolve([]);
      setup({ props: { components: { Composer: Compose }, pickAttachments } });
      expect(screen.getByTestId("custom-composer")).toBeTruthy();
      expect(screen.queryByLabelText("Message")).toBeNull();
      expect(seen[0]?.roomId).toBe("room1");
      expect(seen[0]?.pickAttachments).toBe(pickAttachments);
      expect(seen[0]?.replyTo).toBeNull();
      expect(typeof seen[0]?.onCancelReply).toBe("function");
    });

    it("replaces the typing indicator, the banner, the list and the reaction bar", () => {
      const Typing = (props: { users: unknown[] }): ReactElement => <div data-testid="typing">{props.users.length}</div>;
      const Banner = (props: { state: { state: string } }): ReactElement => <div data-testid="banner">{props.state.state}</div>;
      const List = (props: { roomId: string }): ReactElement => <div data-testid="list">{props.roomId}</div>;
      setup({ props: { components: { TypingIndicator: Typing, ConnectionBanner: Banner, MessageList: List } as never } });
      expect(screen.getByTestId("typing").textContent).toBe("0");
      expect(screen.getByTestId("banner").textContent).toBe("online");
      expect(screen.getByTestId("list").textContent).toBe("room1");

      const Reactions = (props: { message: Message }): ReactElement => <div data-testid="reactions">{props.message.reactions.length}</div>;
      const withReactions = message({ text: "Hi", reactions: [{ emoji: "👍", count: 1, mine: false }] });
      cleanup();
      setup({ messages: [withReactions], props: { components: { ReactionBar: Reactions } as never } });
      expect(screen.getByTestId("reactions").textContent).toBe("1");
    });

    it("replaces the attachment grid and the viewer", () => {
      const Grid = (props: { attachments: unknown[]; onOpen(i: number): void }): ReactElement => (
        <button onClick={() => props.onOpen(0)}>grid of {props.attachments.length}</button>
      );
      const Viewer = (props: { attachmentIds: string[]; index: number; onClose(): void }): ReactElement => (
        <div role="dialog">
          viewer {props.attachmentIds.join()} at {props.index}
        </div>
      );
      setup({ messages: [message({ text: "Look", attachments: [{ id: "attachment1" }] })], props: { components: { AttachmentGrid: Grid, MediaViewer: Viewer } as never } });
      fireEvent.click(screen.getByRole("button", { name: "grid of 1" }));
      expect(screen.getByRole("dialog").textContent).toBe("viewer attachment1 at 0");
    });
  });
});
