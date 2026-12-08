import { act, fireEvent, render, screen } from "@testing-library/react-native/pure";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@narada/core";
import { MessageList } from "../src";
import type { MessageBubbleProps, MessageListProps } from "../src";
import { ada, bo, fakeClient, roomView } from "./fake";
import { message } from "./messages";
import { Text } from "react-native";
import { animations, setReduceMotion } from "./mocks/react-native";

afterEach(() => vi.useRealTimers());

/** `count` messages, one a minute apart from `start`, the sender alternating unless given. */
function thread(count: number, start = Date.UTC(2030, 2, 5, 12, 0, 0), sender = bo): Message[] {
  return Array.from({ length: count }, (_, i) =>
    message({ text: `message at ${start + i * 60_000}`, createdAt: start + i * 60_000, sender: { userId: sender.userId, displayName: sender.displayName, avatarUrl: null } }),
  );
}

type Extra = Partial<{ hasOlder: boolean; isLoadingOlder: boolean; isLoading: boolean }>;

async function setup(messages: Message[], extra: Extra = {}, props: Partial<MessageListProps> = {}) {
  const fake = fakeClient();
  fake.sources.messages().set({ messages, hasOlder: false, isLoadingOlder: false, isLoading: false, ...extra });
  const Wrapper = fake.wrapper();
  const utils = await render(
    <Wrapper>
      <MessageList roomId="room1" {...props} />
    </Wrapper>,
  );
  const list = () => screen.getByTestId("messages");
  const set = (next: Message[], more: Extra = {}) => act(async () => fake.sources.messages().set({ messages: next, hasOlder: false, isLoadingOlder: false, isLoading: false, ...extra, ...more }));
  const endReached = () => fireEvent(list(), "endReached", { distanceFromEnd: 0 });
  return { fake, list, set, endReached, ...utils };
}

describe("the list", () => {
  it("is inverted, takes the thread newest first, and keeps its place when messages arrive at the bottom", async () => {
    const { list } = await setup(thread(3));
    expect(list().props["inverted"]).toBe(true);
    expect(list().props["maintainVisibleContentPosition"]).toEqual({ minIndexForVisible: 0, autoscrollToTopThreshold: 48 });
    const texts = screen.getAllByText(/^message at/).map((t) => t.props["children"] as string);
    const times = texts.map((t) => Number(t.replace("message at ", "")));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(times).toHaveLength(3);
  });
});

describe("day separators", () => {
  it("puts one before the first message of each day, which is after it in the newest-first data", async () => {
    const day1 = thread(2, Date.UTC(2030, 2, 5, 12));
    const day2 = thread(2, Date.UTC(2030, 2, 6, 12));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2030, 2, 6, 13));
    await setup([...day1, ...day2]);
    const order = screen.getAllByText(/^(message at|Today$|Yesterday$)/).map((t) => (t.props["children"] as string).replace(/\d+$/, ""));
    // Top of the screen last: Yesterday's label comes after its messages in the data, so it sits above them.
    expect(order).toEqual(["message at ", "message at ", "Today", "message at ", "message at ", "Yesterday"]);
  });
});

describe("wiring to the bubble", () => {
  function capture() {
    const seen: MessageBubbleProps[] = [];
    function Bubble(props: MessageBubbleProps): ReactElement {
      seen.push(props);
      return <Text testID="bubble">{props.message.text}</Text>;
    }
    return { seen, Bubble };
  }

  it("gives a slot the same props as the built-in bubble", async () => {
    const { seen, Bubble } = capture();
    const onRetry = vi.fn();
    const onLongPress = vi.fn();
    const mine = message({ text: "mine", sender: { userId: ada.userId, displayName: "Ada", avatarUrl: null }, createdAt: Date.UTC(2030, 2, 5, 12, 20) });
    await setup([...thread(3), mine], {}, { components: { MessageBubble: Bubble }, onRetry, onLongPress });
    expect(screen.getAllByTestId("bubble")).toHaveLength(4);
    const last = seen.filter((p) => p.message.text === "mine").at(-1);
    expect(last?.isMine).toBe(true);
    expect(last?.position).toBe("single");
    expect(last?.showSender).toBe(false);
    expect(last?.onRetry).toBe(onRetry);
    expect(last?.onLongPress).toBe(onLongPress);
  });

  it("passes the group positions", async () => {
    const { seen, Bubble } = capture();
    await setup(thread(3), {}, { components: { MessageBubble: Bubble } });
    const positions = [...new Map(seen.map((p) => [p.message.key, p.position])).values()];
    expect(positions.sort()).toEqual(["first", "last", "middle"]);
  });

  it("names the sender above the first bubble of someone else's group in a room of several people", async () => {
    const { seen, Bubble } = capture();
    await setup(thread(3), {}, { components: { MessageBubble: Bubble } });
    const byPosition = new Map(seen.map((p) => [p.position, p.showSender]));
    expect(byPosition.get("first")).toBe(true);
    expect(byPosition.get("middle")).toBe(false);
    expect(byPosition.get("last")).toBe(false);
  });

  it("names no sender in a room of two", async () => {
    const { seen, Bubble } = capture();
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ members: [ada, bo] }), isLoading: false });
    fake.sources.messages().set({ messages: thread(3), hasOlder: false, isLoadingOlder: false, isLoading: false });
    const Wrapper = fake.wrapper();
    await render(
      <Wrapper>
        <MessageList roomId="room1" components={{ MessageBubble: Bubble }} />
      </Wrapper>,
    );
    expect(seen.every((p) => !p.showSender)).toBe(true);
  });
});

describe("older pages", () => {
  it("asks for the next page at the end of the data, once at a time", async () => {
    const { fake, endReached } = await setup(thread(30), { hasOlder: true });
    let finish: () => void = () => undefined;
    fake.api.loadOlder.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    await endReached();
    await endReached();
    await endReached();
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(1);
    expect(fake.api.loadOlder).toHaveBeenCalledWith("room1");
    await act(async () => finish());
  });

  it("does not ask when there is nothing older", async () => {
    const { fake, endReached } = await setup(thread(30), { hasOlder: false });
    await endReached();
    expect(fake.api.loadOlder).not.toHaveBeenCalled();
  });

  it("does not ask while a page is already loading", async () => {
    const { fake, endReached } = await setup(thread(30), { hasOlder: true, isLoadingOlder: true });
    await endReached();
    expect(fake.api.loadOlder).not.toHaveBeenCalled();
  });

  it("does not try again by itself after a failure, but does once the user drags the list", async () => {
    const { fake, list, endReached } = await setup(thread(2), { hasOlder: true });
    fake.api.loadOlder.mockRejectedValue(new Error("offline"));
    await endReached();
    await act(async () => undefined);
    await endReached();
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(1);
    await fireEvent(list(), "scrollBeginDrag");
    await endReached();
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(2);
  });

  it("shows a bar at the top while a page loads", async () => {
    const { set } = await setup(thread(30));
    expect(screen.queryByTestId("loading-older")).toBeNull();
    await set(thread(30), { isLoadingOlder: true });
    expect(screen.getByTestId("loading-older")).toBeTruthy();
  });
});

describe("new messages", () => {
  const arrival = (): Message => thread(1, Date.UTC(2030, 2, 5, 13))[0] as Message;

  it("slide in when they arrive at the end, and the first page does not", async () => {
    vi.useFakeTimers();
    const first = thread(5);
    const { set } = await setup(first);
    expect(animations).toHaveLength(0);
    await set([...first, arrival()]);
    expect(animations).toHaveLength(1);
    // Crisp: the short enter, a curve that decelerates, on the native driver.
    expect(animations[0]).toMatchObject({ toValue: 1, duration: 200, useNativeDriver: true, easing: { bezier: [0.22, 1, 0.36, 1] } });
  });

  it("become a fade with reduced motion", async () => {
    vi.useFakeTimers();
    setReduceMotion(true);
    const first = thread(5);
    const { set } = await setup(first);
    await act(async () => undefined);
    await set([...first, arrival()]);
    expect(animations.at(-1)?.easing).toEqual({ bezier: [0, 0, 0.58, 1] });
  });

  it("do not slide when an older page arrives at the start, once they have arrived", async () => {
    vi.useFakeTimers();
    const newer = thread(5, Date.UTC(2030, 2, 5, 12, 30));
    const { set } = await setup(newer);
    const older = thread(3, Date.UTC(2030, 2, 5, 12, 0));
    await set([...older, ...newer]);
    expect(animations).toHaveLength(0);
    const late = arrival();
    await set([...older, ...newer, late]);
    expect(animations).toHaveLength(1);
    // Another older page, and the same thread again: neither replays the arrival.
    await set([...thread(3, Date.UTC(2030, 2, 5, 11, 0)), ...older, ...newer, late]);
    await set([...thread(3, Date.UTC(2030, 2, 5, 11, 0)), ...older, ...newer, late]);
    expect(animations).toHaveLength(1);
  });
});

describe("the media viewer", () => {
  it("is drawn by the list, so a bubble that scrolls away does not take it along", async () => {
    const withFile = message({ text: "with a file", attachments: [{ id: "attachment1", filename: "a.png", contentType: "image/png" }] });
    await setup([withFile]);
    await fireEvent.press(screen.getByRole("imagebutton", { name: "Open photo.png" }));
    // The viewer is a sibling of the list's rows, not a child of the bubble.
    const viewer = screen.getAllByLabelText("photo.png")[0];
    expect(viewer).toBeTruthy();
    expect(screen.getByTestId("messages").parent?.children.includes(viewer as never)).toBe(false);
  });

  it("is the app's viewer when it gives one, with the ids of that message's files", async () => {
    const seen: { attachmentIds: string[]; index: number }[] = [];
    const Viewer = (props: { attachmentIds: string[]; index: number }): ReactElement => {
      seen.push({ attachmentIds: props.attachmentIds, index: props.index });
      return <Text testID="viewer">viewer</Text>;
    };
    const withFiles = message({ text: "files", attachments: [{ id: "attachment1", contentType: "image/png" }, { id: "attachment2", contentType: "image/png" }] });
    await setup([withFiles], {}, { components: { MediaViewer: Viewer as never } });
    await fireEvent.press(screen.getAllByRole("imagebutton", { name: /^Open/ })[1] as never);
    expect(seen.at(-1)).toEqual({ attachmentIds: ["attachment1", "attachment2"], index: 1 });
  });
});

describe("loading", () => {
  it("shows placeholders only after a moment, and says the list is busy", async () => {
    vi.useFakeTimers();
    const { list } = await setup([], { isLoading: true });
    expect(screen.queryByTestId("thread-skeleton")).toBeNull();
    await act(async () => void vi.advanceTimersByTime(199));
    expect(screen.queryByTestId("thread-skeleton")).toBeNull();
    await act(async () => void vi.advanceTimersByTime(1));
    expect(screen.getByTestId("thread-skeleton", { includeHiddenElements: true }).props["importantForAccessibility"]).toBe("no-hide-descendants");
    expect(list().props["accessibilityState"]).toEqual({ busy: true });
  });

  it("shows no placeholder for a load that is quick", async () => {
    vi.useFakeTimers();
    const { set } = await setup([], { isLoading: true });
    await act(async () => void vi.advanceTimersByTime(100));
    await set(thread(3), { isLoading: false });
    await act(async () => void vi.advanceTimersByTime(500));
    expect(screen.queryByTestId("thread-skeleton")).toBeNull();
  });
});
