import { act, fireEvent, render, screen, within } from "@testing-library/react-native/pure";
import type { ReactElement } from "react";
import { Pressable, Text, View } from "react-native";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InboxRoom, Message } from "@narada/core";
import { InboxScreen, RoomScreen } from "../src";
import type { ComposerProps, MessageBubbleProps, RoomRowProps } from "../src";
import { ada, bo, fakeClient, roomView } from "./fake";
import { message } from "./messages";
import { setAppState, focused } from "./mocks/react-native";
import { up } from "./helpers";

afterEach(() => vi.useRealTimers());

const advance = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

function inboxRoom(over: Partial<InboxRoom> = {}): InboxRoom {
  return { id: "room1", kind: "group", name: "Team", members: [ada, bo], me: ada, preview: "See you there", lastMessageSenderId: "user2", lastMessageAt: Date.UTC(2030, 2, 5, 12), unreadCount: 0, muted: false, archived: false, ...over };
}

describe("InboxScreen", () => {
  async function setup(rooms: InboxRoom[], isLoading = false, props: Partial<Parameters<typeof InboxScreen>[0]> = {}) {
    const fake = fakeClient();
    fake.sources.inbox.set({ rooms, isLoading });
    const Wrapper = fake.wrapper();
    const onOpenRoom = vi.fn();
    const utils = await render(
      <Wrapper>
        <InboxScreen onOpenRoom={onOpenRoom} {...props} />
      </Wrapper>,
    );
    return { fake, onOpenRoom, ...utils };
  }

  it("shows each room with its name, newest message and unread count", async () => {
    await setup([inboxRoom({ unreadCount: 3 }), inboxRoom({ id: "room2", name: "Lunch", preview: "Noon?", unreadCount: 0 })]);
    const first = screen.getByRole("button", { name: /Team/ });
    expect(within(first).getByText("See you there")).toBeTruthy();
    expect(within(first).getByText("3")).toBeTruthy();
    // A screen reader hears the count with what it counts, as one label.
    expect(first.props["accessibilityLabel"]).toBe("Team, See you there, 3 unread");
    expect(screen.getByRole("button", { name: /Lunch/ })).toBeTruthy();
    expect(screen.getByRole("header", { name: "Chats" })).toBeTruthy();
  });

  it("opens a room when its row is pressed", async () => {
    const { onOpenRoom } = await setup([inboxRoom({ id: "room7", name: "Team" })]);
    await fireEvent.press(screen.getByRole("button", { name: /Team/ }));
    expect(onOpenRoom).toHaveBeenCalledWith("room7");
  });

  it("names a direct room without a name after the other member, not the user", async () => {
    await setup([inboxRoom({ name: null, kind: "direct" })]);
    expect(screen.getByRole("button", { name: /Bo/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ada/ })).toBeNull();
  });

  it("names a room without a name after all its members when the room does not list the user", async () => {
    await setup([inboxRoom({ name: null, kind: "direct", me: undefined })]);
    expect(screen.getByRole("button", { name: /Ada, Bo/ })).toBeTruthy();
  });

  it("shows a muted unread count as muted", async () => {
    await setup([inboxRoom({ unreadCount: 2, muted: true })]);
    expect(screen.getByRole("button", { name: /2 unread, muted/ })).toBeTruthy();
  });

  it("shows placeholders for rows only after a moment of loading", async () => {
    vi.useFakeTimers();
    await setup([], true);
    expect(screen.queryByTestId("inbox-skeleton")).toBeNull();
    await advance(199);
    expect(screen.queryByTestId("inbox-skeleton")).toBeNull();
    await advance(1);
    const skeleton = screen.getByTestId("inbox-skeleton", { includeHiddenElements: true });
    expect(skeleton.props["importantForAccessibility"]).toBe("no-hide-descendants");
    expect(screen.queryByText("No conversations yet.")).toBeNull();
  });

  it("says so when there are no rooms", async () => {
    await setup([]);
    expect(screen.getByText("No conversations yet.")).toBeTruthy();
  });

  it("does not say so while it is still loading", async () => {
    await setup([], true);
    expect(screen.queryByText("No conversations yet.")).toBeNull();
  });

  it("lets an app replace the row, with the row's own props", async () => {
    const seen: RoomRowProps[] = [];
    function Row(props: RoomRowProps): ReactElement {
      seen.push(props);
      return (
        <Pressable accessibilityRole="button" onPress={props.onPress}>
          <Text>custom {props.room.name}</Text>
        </Pressable>
      );
    }
    const { onOpenRoom } = await setup([inboxRoom({ id: "room3" })], false, { components: { RoomRow: Row } });
    await fireEvent.press(screen.getByText("custom Team"));
    expect(onOpenRoom).toHaveBeenCalledWith("room3");
    expect(seen[0]?.room.id).toBe("room3");
    expect(screen.queryByText("See you there")).toBeNull();
  });
});

describe("RoomScreen", () => {
  async function setup(opts: { messages?: Message[]; unread?: number; props?: Partial<Parameters<typeof RoomScreen>[0]> } = {}) {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ unreadCount: opts.unread ?? 0 }), isLoading: false });
    fake.sources.messages().set({ messages: opts.messages ?? [], hasOlder: false, isLoadingOlder: false, isLoading: false });
    const Wrapper = fake.wrapper();
    const utils = await render(
      <Wrapper>
        <RoomScreen roomId="room1" {...opts.props} />
      </Wrapper>,
    );
    return { fake, ...utils };
  }

  const theirs = (text: string): Message => message({ text, sender: { userId: "user2", displayName: "Bo", avatarUrl: null } });

  it("is a room with its title, thread and composer", async () => {
    await setup({ messages: [theirs("Hello")] });
    expect(screen.getByRole("header", { name: "Team" })).toBeTruthy();
    expect(screen.getByLabelText("Team")).toBeTruthy();
    expect(screen.getByText("Hello")).toBeTruthy();
    expect(screen.getByLabelText("Message")).toBeTruthy();
  });

  it("names a room without a name after the other members", async () => {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ name: null, members: [ada, bo] }), isLoading: false });
    const Wrapper = fake.wrapper();
    await render(
      <Wrapper>
        <RoomScreen roomId="room1" />
      </Wrapper>,
    );
    expect(screen.getByRole("header", { name: "Bo" })).toBeTruthy();
  });

  it("makes room for the keyboard, below whatever header the app has", async () => {
    await setup({ props: { keyboardVerticalOffset: 88 } });
    const avoiding = screen.getByLabelText("Team");
    expect(avoiding.props["behavior"]).toBe("padding");
    expect(avoiding.props["keyboardVerticalOffset"]).toBe(88);
  });

  it("shows who is typing", async () => {
    const { fake } = await setup();
    await act(async () => fake.sources.typing().set({ typingUsers: [{ userId: "user2", displayName: "Bo", avatarUrl: null }] }));
    expect(screen.getByText("Bo is typing")).toBeTruthy();
  });

  it("says when the connection is down", async () => {
    const { fake } = await setup();
    expect(screen.queryByText(/Offline/)).toBeNull();
    await act(async () => fake.sources.connection.set({ state: "offline" }));
    expect(screen.getByText("Offline. Messages send when you're back online.")).toBeTruthy();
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
      const { rerender } = await render(ui("room1"));
      await fireEvent.press(screen.getByRole("button", { name: "Attach" }));
      expect(await screen.findByLabelText("Files to send")).toBeTruthy();
      await rerender(ui("room2"));
      expect(screen.queryByLabelText("Files to send")).toBeNull();
    });
  });

  describe("reading", () => {
    it("marks a room with unread messages as read while the user looks at it", async () => {
      const { fake } = await setup({ unread: 2 });
      expect(fake.api.markRead).toHaveBeenCalledWith("room1", undefined);
    });

    it("does nothing for a room with none", async () => {
      const { fake } = await setup({ unread: 0 });
      expect(fake.api.markRead).not.toHaveBeenCalled();
    });

    it("marks the room read again when its first page lands, as the unread count does not change", async () => {
      const { fake } = await setup({ unread: 1 });
      fake.sources.messages().set({ messages: [], hasOlder: false, isLoadingOlder: false, isLoading: true });
      fake.api.markRead.mockClear();
      await act(async () => fake.sources.messages().set({ messages: [theirs("Hello")], hasOlder: false, isLoadingOlder: false, isLoading: false }));
      expect(fake.api.markRead).toHaveBeenCalledTimes(1);
      expect(fake.api.markRead).toHaveBeenCalledWith("room1", undefined);
    });

    it("marks it read again each time the newest message changes while it is unread", async () => {
      const { fake } = await setup({ unread: 1, messages: [theirs("One")] });
      fake.api.markRead.mockClear();
      await act(async () => fake.sources.messages().set({ messages: [theirs("One"), theirs("Two")], hasOlder: false, isLoadingOlder: false, isLoading: false }));
      expect(fake.api.markRead).toHaveBeenCalledTimes(1);
    });

    it("does not mark a room with no unread messages read when one arrives", async () => {
      const { fake } = await setup({ unread: 0 });
      await act(async () => fake.sources.messages().set({ messages: [theirs("Hello")], hasOlder: false, isLoadingOlder: false, isLoading: false }));
      expect(fake.api.markRead).not.toHaveBeenCalled();
    });

    it("waits until the app is in the foreground", async () => {
      setAppState("background");
      const { fake } = await setup({ unread: 2 });
      expect(fake.api.markRead).not.toHaveBeenCalled();
      await act(async () => setAppState("active"));
      expect(fake.api.markRead).toHaveBeenCalledTimes(1);
    });
  });

  describe("message actions", () => {
    const open = async (text = "Hello"): Promise<void> => {
      await fireEvent(screen.getByText(text), "longPress");
    };

    it("opens a sheet on a long press, with reactions and Reply", async () => {
      await setup({ messages: [theirs("Hello")] });
      await open();
      const sheet = screen.getByLabelText("Message actions");
      expect(within(sheet).getByRole("button", { name: "Reply" })).toBeTruthy();
      expect(within(sheet).getAllByRole("button", { name: /^React with/ })).toHaveLength(6);
    });

    it("opens from the bubble's accessibility action, for a screen reader", async () => {
      await setup({ messages: [theirs("Hello")] });
      await fireEvent(up(screen.getByText("Hello"), "onAccessibilityAction"), "accessibilityAction", { nativeEvent: { actionName: "actions" } });
      expect(screen.getByLabelText("Message actions")).toBeTruthy();
    });

    it("starts a reply: the composer shows it, and the next message answers it", async () => {
      vi.useFakeTimers();
      const { fake } = await setup({ messages: [theirs("Hello")] });
      await open();
      await fireEvent.press(screen.getByRole("button", { name: "Reply" }));
      await advance(200);
      expect(screen.queryByLabelText("Message actions")).toBeNull();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
      expect(focused).toEqual(["Message"]);
      await fireEvent.changeText(screen.getByLabelText("Message"), "answer");
      await fireEvent.press(screen.getByRole("button", { name: "Send" }));
      expect(fake.api.send.mock.calls.at(-1)?.[2]).toEqual({ replyTo: expect.stringMatching(/^id:message/) });
    });

    it("reacts, and takes a reaction back", async () => {
      vi.useFakeTimers();
      const mine = message({ text: "Hello", reactions: [{ emoji: "👍", count: 1, mine: true }], sender: { userId: "user2", displayName: "Bo", avatarUrl: null } });
      const { fake } = await setup({ messages: [mine] });
      await open();
      await fireEvent.press(screen.getByRole("button", { name: "React with ❤️" }));
      expect(fake.api.react).toHaveBeenLastCalledWith("room1", mine.key, "❤️", true);
      await advance(200);
      await open();
      await fireEvent.press(screen.getByRole("button", { name: "React with 👍" }));
      expect(fake.api.react).toHaveBeenLastCalledWith("room1", mine.key, "👍", false);
    });

    it("closes with the system back gesture, after its exit", async () => {
      vi.useFakeTimers();
      await setup({ messages: [theirs("Hello")] });
      await open();
      await fireEvent(up(screen.getByLabelText("Message actions"), "onRequestClose"), "requestClose");
      expect(screen.getByLabelText("Message actions")).toBeTruthy();
      await advance(120);
      expect(screen.queryByLabelText("Message actions")).toBeNull();
    });

    it("offers no reactions in a room that does not allow them", async () => {
      const fake = fakeClient();
      fake.sources.room().set({ room: roomView({ permissions: { send: true, react: false, hideMessage: true, hideRoom: true, mute: true, archive: true, leave: true, removeMember: false } }), isLoading: false });
      fake.sources.messages().set({ messages: [theirs("Hello")], hasOlder: false, isLoadingOlder: false, isLoading: false });
      const Wrapper = fake.wrapper();
      await render(
        <Wrapper>
          <RoomScreen roomId="room1" />
        </Wrapper>,
      );
      await open();
      expect(screen.queryByRole("button", { name: /^React with/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    });
  });

  describe("slots", () => {
    it("replaces the bubble, through the thread", async () => {
      const seen: MessageBubbleProps[] = [];
      function Bubble(props: MessageBubbleProps): ReactElement {
        seen.push(props);
        return <Text testID="custom-bubble">{props.message.text}</Text>;
      }
      await setup({ messages: [theirs("Hello")], props: { components: { MessageBubble: Bubble } } });
      expect(screen.getByTestId("custom-bubble").props["children"]).toBe("Hello");
      expect(typeof seen[0]?.onLongPress).toBe("function");
    });

    it("replaces the composer, with the composer's own props", async () => {
      const seen: ComposerProps[] = [];
      function Compose(props: ComposerProps): ReactElement {
        seen.push(props);
        return <View testID="custom-composer" />;
      }
      const pickAttachments = (): Promise<never[]> => Promise.resolve([]);
      await setup({ props: { components: { Composer: Compose }, pickAttachments } });
      expect(screen.getByTestId("custom-composer")).toBeTruthy();
      expect(screen.queryByLabelText("Message")).toBeNull();
      expect(seen[0]?.roomId).toBe("room1");
      expect(seen[0]?.pickAttachments).toBe(pickAttachments);
      expect(seen[0]?.replyTo).toBeNull();
      expect(typeof seen[0]?.onCancelReply).toBe("function");
    });

    it("replaces the typing indicator, the banner, the list and the reaction bar", async () => {
      const Typing = (props: { users: unknown[] }): ReactElement => <Text testID="typing">{String(props.users.length)}</Text>;
      const Banner = (props: { state: { state: string } }): ReactElement => <Text testID="banner">{props.state.state}</Text>;
      const List = (props: { roomId: string }): ReactElement => <Text testID="list">{props.roomId}</Text>;
      await setup({ props: { components: { TypingIndicator: Typing, ConnectionBanner: Banner, MessageList: List } as never } });
      expect(screen.getByTestId("typing").props["children"]).toBe("0");
      expect(screen.getByTestId("banner").props["children"]).toBe("online");
      expect(screen.getByTestId("list").props["children"]).toBe("room1");
    });

    it("replaces the reaction bar", async () => {
      const Reactions = (props: { message: Message }): ReactElement => <Text testID="reactions">{String(props.message.reactions.length)}</Text>;
      const withReactions = message({ text: "Hi", reactions: [{ emoji: "👍", count: 1, mine: false }] });
      await setup({ messages: [withReactions], props: { components: { ReactionBar: Reactions } as never } });
      expect(screen.getByTestId("reactions").props["children"]).toBe("1");
    });

    it("replaces the attachment grid and the viewer", async () => {
      const Grid = (props: { attachments: unknown[]; onOpen(i: number): void }): ReactElement => (
        <Pressable accessibilityRole="button" onPress={() => props.onOpen(0)}>
          <Text>grid of {props.attachments.length}</Text>
        </Pressable>
      );
      const Viewer = (props: { attachmentIds: string[]; index: number; onClose(): void }): ReactElement => (
        <Text testID="viewer">
          viewer {props.attachmentIds.join()} at {props.index}
        </Text>
      );
      await setup({ messages: [message({ text: "Look", attachments: [{ id: "attachment1" }] })], props: { components: { AttachmentGrid: Grid, MediaViewer: Viewer } as never } });
      await fireEvent.press(screen.getByText("grid of 1"));
      expect(screen.getByTestId("viewer").props["children"].join("")).toBe("viewer attachment1 at 0");
    });
  });
});
