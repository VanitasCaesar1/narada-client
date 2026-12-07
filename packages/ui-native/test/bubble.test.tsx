import { act, fireEvent, render, screen, within } from "@testing-library/react-native/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Message } from "@narada/core";
import { MessageBubble } from "../src";
import type { MessageBubbleProps } from "../src";
import { fakeClient, readyAttachment } from "./fake";
import { message } from "./messages";
import { styleOf, up } from "./helpers";

async function setup(over: Partial<Message> = {}, props: Partial<MessageBubbleProps> = {}) {
  const fake = fakeClient();
  const Wrapper = fake.wrapper();
  const msg = message(over);
  const utils = await render(
    <Wrapper>
      <MessageBubble message={msg} position="single" isMine={false} showSender={false} {...props} />
    </Wrapper>,
  );
  return { fake, msg, ...utils };
}

const bubble = () => screen.getByTestId("bubble");
const radii = (): Record<string, unknown> => {
  const s = styleOf(bubble());
  return { topStart: s.borderTopStartRadius, bottomStart: s.borderBottomStartRadius, topEnd: s.borderTopEndRadius, bottomEnd: s.borderBottomEndRadius };
};
// The default theme: `bubble` 18 and `bubbleJoined` 6.
const BUBBLE = 18;
const JOINED = 6;

afterEach(() => vi.useRealTimers());

describe("corner rules", () => {
  // The sender's side is the end for the user's own messages and the start for everyone else's.
  const cases: [string, "single" | "first" | "middle" | "last", { top: number; bottom: number }][] = [
    ["single", "single", { top: BUBBLE, bottom: BUBBLE }],
    ["first", "first", { top: BUBBLE, bottom: JOINED }],
    ["middle", "middle", { top: JOINED, bottom: JOINED }],
    ["last", "last", { top: JOINED, bottom: BUBBLE }],
  ];
  for (const [name, position, expected] of cases) {
    it(`someone else's ${name} bubble joins on the start side only`, async () => {
      await setup({}, { position, isMine: false });
      expect(radii()).toEqual({ topStart: expected.top, bottomStart: expected.bottom, topEnd: BUBBLE, bottomEnd: BUBBLE });
    });
    it(`the user's own ${name} bubble joins on the end side only`, async () => {
      await setup({}, { position, isMine: true });
      expect(radii()).toEqual({ topEnd: expected.top, bottomEnd: expected.bottom, topStart: BUBBLE, bottomStart: BUBBLE });
    });
  }

  it("uses logical corners, so the sender's side flips with the text direction, and continuous curves on iOS", async () => {
    await setup({}, { position: "first", isMine: true });
    const style = styleOf(bubble());
    expect(style.borderTopStartRadius).toBeDefined();
    expect(style.borderTopLeftRadius).toBeUndefined();
    expect(style.borderCurve).toBe("continuous");
  });

  it("paints the user's bubble and the others' in their own tokens", async () => {
    await setup({}, { isMine: true });
    expect(styleOf(bubble()).backgroundColor).toBe("#2457d6");
    await screen.unmount();
    await setup({}, { isMine: false });
    expect(styleOf(bubble()).backgroundColor).toBe("#eceef1");
  });
});

describe("content", () => {
  it("shows the text and the sender's name only when asked to", async () => {
    await setup({ text: "Hello there" }, { showSender: true });
    expect(screen.getByText("Hello there")).toBeTruthy();
    expect(screen.getByText("Ada")).toBeTruthy();
  });

  it("leaves the sender out by default", async () => {
    await setup({ text: "Hello there" });
    expect(screen.queryByText("Ada")).toBeNull();
  });

  it("shows the time on the last bubble of a group, not on the others, in tabular digits", async () => {
    const { msg, rerender } = await setup({}, { position: "first" });
    expect(screen.queryByText(/\d:\d\d/)).toBeNull();
    const Wrapper = fakeClient().wrapper();
    await rerender(
      <Wrapper>
        <MessageBubble message={msg} position="last" isMine={false} showSender={false} />
      </Wrapper>,
    );
    expect(styleOf(screen.getByText(/\d:\d\d/)).fontVariant).toEqual(["tabular-nums"]);
  });

  it("shows a deleted message as such, without its text or files", async () => {
    await setup({ deleted: true, text: null, attachments: [{ id: "attachment1", filename: "a.png" }] });
    expect(screen.getByText("Message deleted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Open/ })).toBeNull();
  });

  it("says when a message was edited", async () => {
    await setup({ editedAt: Date.UTC(2030, 2, 5, 13) }, { position: "first" });
    expect(screen.getByText("Edited")).toBeTruthy();
  });

  it("shows a system message as a plain centered line", async () => {
    await setup({ type: "system", text: "Bo joined" });
    expect(screen.getByText("Bo joined")).toBeTruthy();
    expect(screen.queryByTestId("bubble")).toBeNull();
    expect(styleOf(screen.getByText("Bo joined")).textAlign).toBe("center");
  });
});

describe("the state of a send", () => {
  it("shows a pending send as sending, dimmed", async () => {
    await setup({ status: "pending" });
    expect(screen.getByText("Sending…")).toBeTruthy();
    expect(styleOf(bubble()).opacity).toBe(0.7);
  });

  it("shows upload progress while the files go up", async () => {
    await setup({ status: "pending", uploadProgress: 0.4 });
    const bar = screen.getByRole("progressbar", { name: "Uploading" });
    expect(bar.props["accessibilityValue"]).toEqual({ min: 0, max: 100, now: 40 });
  });

  it("offers Retry and Discard on a failed send, and outlines the bubble", async () => {
    const retry = vi.fn();
    const discard = vi.fn();
    await setup({ status: "failed", retry, discard });
    expect(screen.getByText("Not sent")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByRole("button", { name: "Discard" }));
    expect(discard).toHaveBeenCalledTimes(1);
    expect(bubble().children.some((c) => typeof c !== "string" && styleOf(c).borderColor === "#c42b1c")).toBe(true);
  });

  it("hands Retry to onRetry when the app gives one", async () => {
    const retry = vi.fn();
    const onRetry = vi.fn();
    const { msg } = await setup({ status: "failed", retry }, { onRetry });
    await fireEvent.press(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledWith(msg);
    expect(retry).not.toHaveBeenCalled();
  });
});

describe("replies", () => {
  async function reply(target: Message | undefined) {
    const fake = fakeClient();
    const Wrapper = fake.wrapper();
    const msg = message({ replyToKey: "id:original" });
    fake.sources.message("room1", "id:original").set(target);
    await render(
      <Wrapper>
        <MessageBubble message={msg} position="single" isMine={false} showSender={false} />
      </Wrapper>,
    );
  }

  it("quotes the first line of the message it answers", async () => {
    await reply(message({ text: "First line\nsecond line", sender: { userId: "user2", displayName: "Bo", avatarUrl: null } }));
    expect(screen.getByText("Bo")).toBeTruthy();
    expect(screen.getByText("First line")).toBeTruthy();
  });

  it("uses its own words for a deleted message", async () => {
    await reply(message({ deleted: true, text: null }));
    expect(screen.getByText("Message deleted")).toBeTruthy();
  });

  it("uses its own word for an attachment-only message whose files have no name", async () => {
    await reply(message({ text: null, attachments: [{ id: "attachment1" }] }));
    expect(screen.getByText("Attachment")).toBeTruthy();
  });

  it("quotes the first file name of an attachment-only message", async () => {
    await reply(message({ text: null, attachments: [{ id: "attachment1", filename: "plan.pdf" }] }));
    expect(screen.getByText("plan.pdf")).toBeTruthy();
  });

  it("says so when the message it answers is not loaded", async () => {
    await reply(undefined);
    expect(screen.getByText("Earlier message")).toBeTruthy();
  });

  it("does not look up a message for one that answers none", async () => {
    const { fake } = await setup();
    expect(fake.api.message).not.toHaveBeenCalled();
  });
});

describe("reactions", () => {
  it("adds the user's reaction, or takes it back", async () => {
    const { fake, msg } = await setup({ reactions: [{ emoji: "👍", count: 2, mine: true }, { emoji: "😂", count: 1, mine: false }] });
    await fireEvent.press(screen.getByRole("button", { name: /😂/ }));
    expect(fake.api.react).toHaveBeenLastCalledWith("room1", msg.key, "😂", true);
    await fireEvent.press(screen.getByRole("button", { name: /👍/ }));
    expect(fake.api.react).toHaveBeenLastCalledWith("room1", msg.key, "👍", false);
  });

  it("shows nothing for a message without reactions", async () => {
    await setup();
    expect(screen.queryByRole("button", { name: /👍/ })).toBeNull();
  });
});

describe("actions", () => {
  it("opens on a long press, after half a second, and dims the bubble while it is held", async () => {
    const onLongPress = vi.fn();
    const { msg } = await setup({}, { onLongPress });
    const press = up(bubble(), "onLongPress");
    expect(press.props["delayLongPress"]).toBe(500);
    await fireEvent(press, "pressIn");
    expect(styleOf(bubble()).opacity).toBe(0.85);
    await fireEvent(press, "longPress");
    expect(onLongPress).toHaveBeenCalledWith(msg);
    await fireEvent(press, "pressOut");
    expect(styleOf(bubble()).opacity).toBe(1);
  });

  it("opens from the accessibility action, which a screen reader lists as Message actions", async () => {
    const onLongPress = vi.fn();
    const { msg } = await setup({}, { onLongPress });
    const press = up(bubble(), "onAccessibilityAction");
    expect(press.props["accessibilityActions"]).toEqual([{ name: "actions", label: "Message actions" }]);
    await fireEvent(press, "accessibilityAction", { nativeEvent: { actionName: "actions" } });
    expect(onLongPress).toHaveBeenCalledWith(msg);
    await fireEvent(press, "accessibilityAction", { nativeEvent: { actionName: "other" } });
    expect(onLongPress).toHaveBeenCalledTimes(1);
  });

  it("offers no actions without a handler, or on a deleted or failed message", async () => {
    await setup();
    expect(bubble().props["onLongPress"]).toBeUndefined();
    await screen.unmount();
    await setup({ deleted: true, text: null }, { onLongPress: vi.fn() });
    expect(bubble().props["onLongPress"]).toBeUndefined();
    await screen.unmount();
    await setup({ status: "failed" }, { onLongPress: vi.fn() });
    expect(bubble().props["onLongPress"]).toBeUndefined();
  });
});

describe("attachments", () => {
  it("opens the media viewer on the chosen file and closes it again", async () => {
    vi.useFakeTimers();
    const { fake } = await setup({ attachments: [{ id: "attachment1", contentType: "image/png" }, { id: "attachment2", contentType: "image/png" }] });
    await act(async () => {
      fake.sources.attachment("attachment1").set(readyAttachment({ filename: "a.png" }));
      fake.sources.attachment("attachment2").set(readyAttachment({ filename: "b.png", url: "https://files.example.com/b" }));
    });
    await fireEvent.press(screen.getByRole("imagebutton", { name: "Open b.png" }));
    const [viewer] = screen.getAllByLabelText("b.png");
    if (viewer === undefined) throw new Error("no viewer");
    expect(within(viewer).getByText("2 / 2")).toBeTruthy();
    await fireEvent.press(within(viewer).getByRole("button", { name: "Close" }));
    await act(async () => void vi.advanceTimersByTime(120));
    expect(screen.queryByText("2 / 2")).toBeNull();
  });

  it("names a tile after the file's details once they are known", async () => {
    await setup({ attachments: [{ id: "attachment1" }] });
    expect(screen.getByRole("imagebutton", { name: "Open photo.png" })).toBeTruthy();
  });
});
