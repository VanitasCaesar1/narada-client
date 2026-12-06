import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@narada/core";
import { MessageBubble } from "../src";
import type { MessageBubbleProps } from "../src";
import { fakeClient, readyAttachment } from "./fake";
import { message } from "./messages";

function setup(over: Partial<Message> = {}, props: Partial<MessageBubbleProps> = {}) {
  const fake = fakeClient();
  const Wrapper = fake.wrapper();
  const msg = message(over);
  const utils = render(
    <Wrapper>
      <MessageBubble message={msg} position="single" isMine={false} showSender={false} {...props} />
    </Wrapper>,
  );
  const bubble = utils.container.querySelector<HTMLElement>(".narada-bubble");
  return { fake, msg, bubble, ...utils };
}

const corner = (el: HTMLElement | null, name: string): string => el?.style.getPropertyValue(`--narada-corner-${name}`) ?? "";
const BUBBLE = "var(--narada-radius-bubble)";
const JOINED = "var(--narada-radius-bubbleJoined)";

afterEach(() => vi.useRealTimers());

describe("corner rules", () => {
  // The sender's side is the end for the user's own messages and the start for everyone else's.
  const cases: [string, "single" | "first" | "middle" | "last", { top: string; bottom: string }][] = [
    ["single", "single", { top: BUBBLE, bottom: BUBBLE }],
    ["first", "first", { top: BUBBLE, bottom: JOINED }],
    ["middle", "middle", { top: JOINED, bottom: JOINED }],
    ["last", "last", { top: JOINED, bottom: BUBBLE }],
  ];
  for (const [name, position, expected] of cases) {
    it(`someone else's ${name} bubble joins on the start side only`, () => {
      const { bubble } = setup({}, { position, isMine: false });
      expect(corner(bubble, "top-start")).toBe(expected.top);
      expect(corner(bubble, "bottom-start")).toBe(expected.bottom);
      expect(corner(bubble, "top-end")).toBe(BUBBLE);
      expect(corner(bubble, "bottom-end")).toBe(BUBBLE);
    });
    it(`the user's own ${name} bubble joins on the end side only`, () => {
      const { bubble } = setup({}, { position, isMine: true });
      expect(corner(bubble, "top-end")).toBe(expected.top);
      expect(corner(bubble, "bottom-end")).toBe(expected.bottom);
      expect(corner(bubble, "top-start")).toBe(BUBBLE);
      expect(corner(bubble, "bottom-start")).toBe(BUBBLE);
    });
  }

  it("marks the position and the side for the stylesheet", () => {
    const { container } = setup({}, { position: "middle", isMine: true });
    const root = container.querySelector<HTMLElement>(".narada-message");
    expect(root?.dataset["position"]).toBe("middle");
    expect(root?.dataset["mine"]).toBe("true");
  });
});

describe("content", () => {
  it("shows the text and the sender's name only when asked to", () => {
    setup({ text: "Hello there" }, { showSender: true });
    expect(screen.getByText("Hello there")).toBeTruthy();
    expect(screen.getByText("Ada")).toBeTruthy();
  });

  it("leaves the sender out by default", () => {
    setup({ text: "Hello there" });
    expect(screen.queryByText("Ada")).toBeNull();
  });

  it("shows the time on the last bubble of a group, not on the others", () => {
    const { container, rerender, msg } = setup({}, { position: "first" });
    expect(container.querySelector("time")).toBeNull();
    const Wrapper = fakeClient().wrapper();
    rerender(
      <Wrapper>
        <MessageBubble message={msg} position="last" isMine={false} showSender={false} />
      </Wrapper>,
    );
    expect(container.querySelector("time")?.className).toContain("narada-num");
  });

  it("shows a deleted message as such, without its text or files", () => {
    setup({ deleted: true, text: null, attachments: [{ id: "attachment1", filename: "a.png" }] });
    expect(screen.getByText("Message deleted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open/ })).toBeNull();
  });

  it("says when a message was edited", () => {
    setup({ editedAt: Date.UTC(2030, 2, 5, 13) }, { position: "first" });
    expect(screen.getByText("Edited")).toBeTruthy();
  });

  it("shows a system message as a plain centered line", () => {
    const { container } = setup({ type: "system", text: "Bo joined" });
    expect(screen.getByText("Bo joined")).toBeTruthy();
    expect(container.querySelector(".narada-bubble")).toBeNull();
  });
});

describe("the state of a send", () => {
  it("shows a pending send as sending", () => {
    setup({ status: "pending" });
    expect(screen.getByText("Sending…")).toBeTruthy();
  });

  it("shows upload progress while the files go up", () => {
    setup({ status: "pending", uploadProgress: 0.4 });
    const bar = screen.getByLabelText("Uploading") as HTMLProgressElement;
    expect(bar.value).toBeCloseTo(0.4);
  });

  it("offers Retry and Discard on a failed send", () => {
    const retry = vi.fn();
    const discard = vi.fn();
    setup({ status: "failed", retry, discard });
    expect(screen.getByText("Not sent")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("hands Retry to onRetry when the app gives one", () => {
    const retry = vi.fn();
    const onRetry = vi.fn();
    const { msg } = setup({ status: "failed", retry }, { onRetry });
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith(msg);
    expect(retry).not.toHaveBeenCalled();
  });
});

describe("replies", () => {
  function reply(target: Message | undefined) {
    const fake = fakeClient();
    const Wrapper = fake.wrapper();
    const msg = message({ replyToKey: "id:original" });
    fake.sources.message("room1", "id:original").set(target);
    render(
      <Wrapper>
        <MessageBubble message={msg} position="single" isMine={false} showSender={false} />
      </Wrapper>,
    );
  }

  it("quotes the first line of the message it answers", () => {
    reply(message({ text: "First line\nsecond line", sender: { userId: "user2", displayName: "Bo", avatarUrl: null } }));
    expect(screen.getByText("Bo")).toBeTruthy();
    expect(screen.getByText("First line")).toBeTruthy();
  });

  it("uses its own words for a deleted message", () => {
    reply(message({ deleted: true, text: null }));
    expect(screen.getByText("Message deleted")).toBeTruthy();
  });

  it("uses its own word for an attachment-only message whose files have no name", () => {
    reply(message({ text: null, attachments: [{ id: "attachment1" }] }));
    expect(screen.getByText("Attachment")).toBeTruthy();
  });

  it("quotes the first file name of an attachment-only message", () => {
    reply(message({ text: null, attachments: [{ id: "attachment1", filename: "plan.pdf" }] }));
    expect(screen.getByText("plan.pdf")).toBeTruthy();
  });

  it("says so when the message it answers is not loaded", () => {
    reply(undefined);
    expect(screen.getByText("Earlier message")).toBeTruthy();
  });

  it("does not look up a message for one that answers none", () => {
    const { fake } = setup();
    expect(fake.api.message).not.toHaveBeenCalled();
  });
});

describe("reactions", () => {
  it("adds the user's reaction, or takes it back", () => {
    const { fake, msg } = setup({ reactions: [{ emoji: "👍", count: 2, mine: false }, { emoji: "❤️", count: 1, mine: true }] });
    const chips = screen.getAllByRole("button", { pressed: undefined });
    expect(chips).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: /👍/ }));
    expect(fake.api.react).toHaveBeenLastCalledWith("room1", msg.key, "👍", true);
    fireEvent.click(screen.getByRole("button", { name: /❤️/ }));
    expect(fake.api.react).toHaveBeenLastCalledWith("room1", msg.key, "❤️", false);
  });

  it("shows nothing for a message without reactions", () => {
    const { container } = setup();
    expect(container.querySelector(".narada-reactions")).toBeNull();
  });
});

describe("actions", () => {
  it("opens on a right click", () => {
    const onLongPress = vi.fn();
    const { bubble, msg } = setup({}, { onLongPress });
    const proceeded = fireEvent.contextMenu(bubble as HTMLElement);
    expect(proceeded).toBe(false);
    expect(onLongPress).toHaveBeenCalledWith(msg);
  });

  it("opens from the Message actions button", () => {
    const onLongPress = vi.fn();
    const { msg } = setup({}, { onLongPress });
    fireEvent.click(screen.getByRole("button", { name: "Message actions" }));
    expect(onLongPress).toHaveBeenCalledWith(msg);
  });

  it("opens on a long press of a finger", () => {
    vi.useFakeTimers();
    const onLongPress = vi.fn();
    const { bubble, msg } = setup({}, { onLongPress });
    fireEvent.pointerDown(bubble as HTMLElement, { pointerType: "touch", clientX: 10, clientY: 10 });
    act(() => void vi.advanceTimersByTime(499));
    expect(onLongPress).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(onLongPress).toHaveBeenCalledWith(msg);
  });

  it("does not open when the finger moves or lifts first", () => {
    vi.useFakeTimers();
    const onLongPress = vi.fn();
    const { bubble } = setup({}, { onLongPress });
    fireEvent.pointerDown(bubble as HTMLElement, { pointerType: "touch", clientX: 10, clientY: 10 });
    fireEvent.pointerMove(bubble as HTMLElement, { pointerType: "touch", clientX: 40, clientY: 10 });
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerDown(bubble as HTMLElement, { pointerType: "touch", clientX: 10, clientY: 10 });
    fireEvent.pointerUp(bubble as HTMLElement, { pointerType: "touch" });
    act(() => void vi.advanceTimersByTime(600));
    fireEvent.pointerDown(bubble as HTMLElement, { pointerType: "mouse", clientX: 10, clientY: 10 });
    act(() => void vi.advanceTimersByTime(600));
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it("offers no actions without a handler, or on a deleted or failed message", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Message actions" })).toBeNull();
    setup({ deleted: true, text: null }, { onLongPress: vi.fn() });
    setup({ status: "failed" }, { onLongPress: vi.fn() });
    expect(screen.queryByRole("button", { name: "Message actions" })).toBeNull();
  });
});

describe("attachments", () => {
  it("opens the media viewer on the chosen file and closes it again", () => {
    vi.useFakeTimers();
    const { fake } = setup({ attachments: [{ id: "attachment1", contentType: "image/png" }, { id: "attachment2", contentType: "image/png" }] });
    act(() => {
      fake.sources.attachment("attachment1").set(readyAttachment({ filename: "a.png" }));
      fake.sources.attachment("attachment2").set(readyAttachment({ filename: "b.png", url: "https://files.example.com/b" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "Open b.png" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("2 / 2")).toBeTruthy();
    fireEvent.keyDown(dialog, { key: "Escape" });
    act(() => void vi.advanceTimersByTime(200));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("names a tile after the file's details once they are known", () => {
    setup({ attachments: [{ id: "attachment1" }] });
    expect(screen.getByRole("button", { name: "Open photo.png" })).toBeTruthy();
  });
});
