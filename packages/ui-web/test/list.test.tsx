import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@narada/core";
import { MessageList } from "../src";
import type { MessageBubbleProps, MessageListProps } from "../src";
import { anchoredScrollTop } from "../src/components/MessageList";
import { ada, bo, fakeClient, roomView } from "./fake";
import { VIEWPORT, ROW, stubLayout } from "./layout";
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

/** `count` messages, one a minute apart from `start`, the sender alternating unless given. */
function thread(count: number, start = Date.UTC(2030, 2, 5, 12, 0, 0), sender = bo): Message[] {
  return Array.from({ length: count }, (_, i) =>
    message({ text: `message at ${start + i * 60_000}`, createdAt: start + i * 60_000, sender: { userId: sender.userId, displayName: sender.displayName, avatarUrl: null } }),
  );
}

function setup(messages: Message[], extra: Partial<{ hasOlder: boolean; isLoadingOlder: boolean; isLoading: boolean }> = {}, props: Partial<MessageListProps> = {}) {
  const fake = fakeClient();
  fake.sources.messages().set({ messages, hasOlder: false, isLoadingOlder: false, isLoading: false, ...extra });
  const Wrapper = fake.wrapper();
  const ui = (): ReactElement => (
    <Wrapper>
      <MessageList roomId="room1" {...props} />
    </Wrapper>
  );
  const utils = render(ui());
  const list = (): HTMLElement => screen.getByRole("region", { name: "Conversation" });
  /** What the browser does after a scroll: tell the list. */
  const scrollTo = (top: number): void => {
    list().scrollTop = top;
  };
  const set = (next: Message[], more: Partial<{ hasOlder: boolean; isLoadingOlder: boolean; isLoading: boolean }> = {}): void =>
    void act(() => fake.sources.messages().set({ messages: next, hasOlder: false, isLoadingOlder: false, isLoading: false, ...extra, ...more }));
  const end = (): number => list().scrollHeight - VIEWPORT;
  const rowOf = (text: string): HTMLElement | null => {
    const el = screen.queryByText(text);
    return el?.closest<HTMLElement>(".narada-row") ?? null;
  };
  const top = (row: HTMLElement | null): number => Number.parseFloat(/translateY\((-?[\d.]+)px\)/.exec(row?.style.transform ?? "")?.[1] ?? "NaN");
  return { fake, list, scrollTo, set, end, rowOf, top, ...utils };
}

describe("semantics", () => {
  it("is a list of messages, each item saying where it stands", () => {
    setup(thread(3));
    const list = screen.getByRole("list", { name: "Messages" });
    const items = within(list).getAllByRole("listitem");
    // A day separator and three messages.
    expect(items).toHaveLength(4);
    expect(items.map((i) => i.getAttribute("aria-posinset"))).toEqual(["1", "2", "3", "4"]);
    expect(items.every((i) => i.getAttribute("aria-setsize") === "4")).toBe(true);
  });

  it("has no live region: new messages are not announced", () => {
    const { container } = setup(thread(3));
    expect(container.querySelector("[aria-live]")).toBeNull();
    expect(container.querySelector("[role='status'], [role='alert'], [role='log']")).toBeNull();
  });

  it("can be scrolled with the keyboard", () => {
    setup(thread(3));
    expect(screen.getByRole("region", { name: "Conversation" }).tabIndex).toBe(0);
  });

  it("renders only the rows near the viewport", () => {
    setup(thread(200));
    const rendered = screen.getAllByRole("listitem").length;
    expect(rendered).toBeLessThan(40);
  });
});

describe("day separators", () => {
  it("puts one before the first message of each day", () => {
    const day1 = thread(2, Date.UTC(2030, 2, 5, 12));
    const day2 = thread(2, Date.UTC(2030, 2, 6, 12));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.UTC(2030, 2, 6, 13));
    setup([...day1, ...day2]);
    const times = Array.from(document.querySelectorAll(".narada-day time"));
    expect(times.map((t) => t.getAttribute("datetime"))).toEqual(["2030-03-05", "2030-03-06"]);
    expect(times.map((t) => t.textContent)).toEqual(["Yesterday", "Today"]);
  });
});

describe("wiring to the bubble", () => {
  function capture() {
    const seen: MessageBubbleProps[] = [];
    function Bubble(props: MessageBubbleProps): ReactElement {
      seen.push(props);
      return <div data-testid="bubble">{props.message.text}</div>;
    }
    return { seen, Bubble };
  }

  it("gives a slot the same props as the built-in bubble", () => {
    const { seen, Bubble } = capture();
    const onRetry = vi.fn();
    const onLongPress = vi.fn();
    const mine = message({ text: "mine", sender: { userId: ada.userId, displayName: "Ada", avatarUrl: null }, createdAt: Date.UTC(2030, 2, 5, 12, 20) });
    setup([...thread(3), mine], {}, { components: { MessageBubble: Bubble }, onRetry, onLongPress });
    expect(screen.getAllByTestId("bubble")).toHaveLength(4);
    const last = seen.filter((p) => p.message.text === "mine").at(-1);
    expect(last?.isMine).toBe(true);
    expect(last?.position).toBe("single");
    expect(last?.showSender).toBe(false);
    expect(last?.onRetry).toBe(onRetry);
    expect(last?.onLongPress).toBe(onLongPress);
  });

  it("passes the group positions", () => {
    const { seen, Bubble } = capture();
    setup(thread(3), {}, { components: { MessageBubble: Bubble } });
    const positions = thread.length >= 0 ? [...new Map(seen.map((p) => [p.message.key, p.position])).values()] : [];
    expect(positions).toEqual(["first", "middle", "last"]);
  });

  it("names the sender above the first bubble of someone else's group in a room of several people", () => {
    const { seen, Bubble } = capture();
    setup(thread(3), {}, { components: { MessageBubble: Bubble } });
    const byPosition = new Map(seen.map((p) => [p.position, p.showSender]));
    expect(byPosition.get("first")).toBe(true);
    expect(byPosition.get("middle")).toBe(false);
    expect(byPosition.get("last")).toBe(false);
  });

  it("names no sender in a room of two", () => {
    const { seen, Bubble } = capture();
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ members: [ada, bo] }), isLoading: false });
    fake.sources.messages().set({ messages: thread(3), hasOlder: false, isLoadingOlder: false, isLoading: false });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <MessageList roomId="room1" components={{ MessageBubble: Bubble }} />
      </Wrapper>,
    );
    expect(seen.every((p) => !p.showSender)).toBe(true);
  });
});

describe("anchored to the bottom", () => {
  it("opens at the newest message", () => {
    const { list, end } = setup(thread(30));
    expect(list().scrollTop).toBe(end());
    expect(end()).toBeGreaterThan(0);
  });

  it("follows a new message when it was at the end", () => {
    const { list, set, end } = setup(thread(30));
    const before = end();
    set([...thread(30), ...thread(1, Date.UTC(2030, 2, 5, 13))]);
    expect(end()).toBeGreaterThan(before);
    expect(list().scrollTop).toBe(end());
  });

  it("stays where it is for a new message when the user has scrolled up", () => {
    const first = thread(30);
    const { list, set, scrollTo, rowOf, top } = setup(first);
    scrollTo(600);
    const watched = (first[10] as Message).text ?? "";
    const offset = top(rowOf(watched)) - list().scrollTop;
    const before = list().scrollTop;
    set([...first, ...thread(1, Date.UTC(2030, 2, 5, 13))]);
    expect(list().scrollTop).toBe(before);
    expect(top(rowOf(watched)) - list().scrollTop).toBe(offset);
  });

  it("keeps following after the user scrolls back to the end", () => {
    const { list, set, scrollTo, end } = setup(thread(30));
    scrollTo(600);
    scrollTo(end() - 10);
    set([...thread(30), ...thread(1, Date.UTC(2030, 2, 5, 13))]);
    expect(list().scrollTop).toBe(end());
  });

  it("keeps the row in view where it was when an older page loads above", () => {
    const newer = thread(30, Date.UTC(2030, 2, 5, 12, 30));
    const { list, set, scrollTo, rowOf, top } = setup(newer);
    scrollTo(630);
    // Watch the 10th message (the day separator is row 0): it is in view, a little above or below the top.
    const watched = (newer[9] as Message).text ?? "";
    const offset = top(rowOf(watched)) - list().scrollTop;
    expect(Number.isFinite(offset)).toBe(true);
    const before = list().scrollTop;
    set([...thread(10, Date.UTC(2030, 2, 5, 12, 0)), ...newer]);
    // Ten rows came in above, so the list moved down by about their height...
    expect(list().scrollTop).toBeGreaterThan(before + 9 * 40);
    // ...and the message is exactly where it was in the viewport.
    expect(top(rowOf(watched)) - list().scrollTop).toBe(offset);
  });

  it("does not move when an older page loads and the list is at the end", () => {
    const newer = thread(30, Date.UTC(2030, 2, 5, 12, 30));
    const { list, set, end } = setup(newer);
    set([...thread(10, Date.UTC(2030, 2, 5, 12, 0)), ...newer]);
    expect(list().scrollTop).toBe(end());
  });

  it("keeps at the end when rows turn out taller than estimated", () => {
    let height = ROW;
    layout.restore();
    layout = stubLayout(() => height);
    const { list, end } = setup(thread(30));
    const before = end();
    height = 90;
    act(() => layout.resize());
    expect(end()).toBeGreaterThan(before);
    expect(list().scrollTop).toBe(end());
  });

  it("does not drag the user back to the end when rows resize while they are reading higher up", () => {
    let height = ROW;
    layout.restore();
    layout = stubLayout(() => height);
    const { list, scrollTo, end } = setup(thread(30));
    scrollTo(300);
    const before = end();
    height = 90;
    act(() => layout.resize());
    expect(end()).toBeGreaterThan(before);
    expect(list().scrollTop).toBeLessThan(end());
  });
});

describe("older pages", () => {
  it("asks for the next page near the top, once at a time", () => {
    const { fake, scrollTo } = setup(thread(30), { hasOlder: true });
    expect(fake.api.loadOlder).not.toHaveBeenCalled();
    let finish: () => void = () => undefined;
    fake.api.loadOlder.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    scrollTo(100);
    scrollTo(90);
    scrollTo(80);
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(1);
    expect(fake.api.loadOlder).toHaveBeenCalledWith("room1");
    act(() => finish());
  });

  it("does not ask when there is nothing older", () => {
    const { fake, scrollTo } = setup(thread(30), { hasOlder: false });
    scrollTo(0);
    expect(fake.api.loadOlder).not.toHaveBeenCalled();
  });

  it("does not ask when the list is not near the top", () => {
    const { fake, scrollTo } = setup(thread(30), { hasOlder: true });
    scrollTo(700);
    expect(fake.api.loadOlder).not.toHaveBeenCalled();
  });

  it("asks at once when there is too little to scroll", () => {
    const { fake } = setup(thread(2), { hasOlder: true });
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(1);
  });

  it("does not try again by itself after a failure, but does when the user scrolls", async () => {
    const fake = fakeClient();
    fake.api.loadOlder.mockRejectedValue(new Error("offline"));
    fake.sources.messages().set({ messages: thread(2), hasOlder: true, isLoadingOlder: false, isLoading: false });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <MessageList roomId="room1" />
      </Wrapper>,
    );
    await act(() => Promise.resolve());
    // The state changes around the failed load (loading, then not): still one try.
    act(() => fake.sources.messages().set({ messages: thread(2), hasOlder: true, isLoadingOlder: true, isLoading: false }));
    act(() => fake.sources.messages().set({ messages: thread(2), hasOlder: true, isLoadingOlder: false, isLoading: false }));
    await act(() => Promise.resolve());
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(1);
    fireEvent.scroll(screen.getByRole("region", { name: "Conversation" }));
    expect(fake.api.loadOlder).toHaveBeenCalledTimes(2);
  });

  it("shows a bar over the top, taking no room, while a page loads", () => {
    const { container, set } = setup(thread(30));
    expect(container.querySelector(".narada-list-older")).toBeNull();
    set(thread(30), { isLoadingOlder: true });
    expect(container.querySelector(".narada-list-older")?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("new messages", () => {
  it("slide in when they arrive at the end, and the first page does not", () => {
    vi.useFakeTimers();
    const first = thread(30);
    const { set, scrollTo, end } = setup(first);
    scrollTo(end());
    expect(document.querySelectorAll("[data-enter]")).toHaveLength(0);
    const arrival = thread(1, Date.UTC(2030, 2, 5, 13))[0] as Message;
    set([...first, arrival]);
    scrollTo(end());
    const entering = document.querySelectorAll("[data-enter]");
    expect(entering).toHaveLength(1);
    expect(entering[0]?.textContent).toContain(arrival.text);
  });

  it("stop being marked once they have arrived, so scrolling back does not replay them", () => {
    vi.useFakeTimers();
    const first = thread(30);
    const { set, scrollTo, end } = setup(first);
    const arrival = thread(1, Date.UTC(2030, 2, 5, 13))[0] as Message;
    set([...first, arrival]);
    scrollTo(end());
    expect(document.querySelectorAll("[data-enter]")).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(300));
    expect(document.querySelectorAll("[data-enter]")).toHaveLength(0);
  });

  it("do not slide when an older page arrives at the start", () => {
    vi.useFakeTimers();
    const newer = thread(30, Date.UTC(2030, 2, 5, 12, 30));
    const { set, scrollTo } = setup(newer);
    scrollTo(100);
    set([...thread(10, Date.UTC(2030, 2, 5, 12, 0)), ...newer]);
    scrollTo(0);
    expect(document.querySelectorAll("[data-enter]")).toHaveLength(0);
  });
});

describe("the media viewer", () => {
  it("stays open when the list scrolls the message it came from out of the window", () => {
    const withFile = message({ text: "with a file", createdAt: Date.UTC(2030, 2, 5, 11, 0), attachments: [{ id: "attachment1", filename: "a.png", contentType: "image/png" }] });
    const { scrollTo, end, rowOf } = setup([withFile, ...thread(40)]);
    scrollTo(0);
    expect(rowOf("with a file")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open photo.png" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    // New content moves the list to its end; the message with the file is no longer rendered.
    scrollTo(end());
    expect(rowOf("with a file")).toBeNull();
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("is the app's viewer when it gives one, with the ids of that message's files", () => {
    const seen: { attachmentIds: string[]; index: number }[] = [];
    const Viewer = (props: { attachmentIds: string[]; index: number }): ReactElement => {
      seen.push({ attachmentIds: props.attachmentIds, index: props.index });
      return <div data-testid="viewer" />;
    };
    const withFiles = message({ text: "files", attachments: [{ id: "attachment1", contentType: "image/png" }, { id: "attachment2", contentType: "image/png" }] });
    setup([withFiles], {}, { components: { MediaViewer: Viewer as never } });
    fireEvent.click(screen.getAllByRole("button", { name: /^Open/ })[1] as HTMLElement);
    expect(seen.at(-1)).toEqual({ attachmentIds: ["attachment1", "attachment2"], index: 1 });
  });
});

describe("loading", () => {
  it("shows placeholders only after a moment, and says the list is busy", () => {
    vi.useFakeTimers();
    const { container } = setup([], { isLoading: true });
    expect(container.querySelector(".narada-skeleton-thread")).toBeNull();
    act(() => void vi.advanceTimersByTime(199));
    expect(container.querySelector(".narada-skeleton-thread")).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    expect(container.querySelector(".narada-skeleton-thread")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("region", { name: "Conversation" }).getAttribute("aria-busy")).toBe("true");
  });

  it("shows no placeholder for a load that is quick", () => {
    vi.useFakeTimers();
    const { container, set } = setup([], { isLoading: true });
    act(() => void vi.advanceTimersByTime(100));
    set(thread(3), { isLoading: false });
    act(() => void vi.advanceTimersByTime(500));
    expect(container.querySelector(".narada-skeleton-thread")).toBeNull();
  });
});

describe("anchoredScrollTop", () => {
  it("puts the anchor back at its offset", () => {
    expect(anchoredScrollTop({ key: "a", offset: -30 }, () => 1200)).toBe(1230);
  });
  it("does nothing when the row is gone or there was no anchor", () => {
    expect(anchoredScrollTop({ key: "a", offset: 0 }, () => undefined)).toBeUndefined();
    expect(anchoredScrollTop(undefined, () => 5)).toBeUndefined();
  });
});
