import { act, fireEvent, render, screen } from "@testing-library/react-native/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaViewer } from "../src";
import { fakeClient, readyAttachment } from "./fake";
import { animations, linked, scrolls, setReduceMotion, setWindow } from "./mocks/react-native";
import { up } from "./helpers";

async function setup(index = 0, ids = ["attachment1", "attachment2", "attachment3"]) {
  const fake = fakeClient();
  fake.sources.attachment("attachment1").set(readyAttachment({ filename: "one.png", url: "https://files.example.com/one" }));
  fake.sources.attachment("attachment2").set(readyAttachment({ filename: "two.mp4", contentType: "video/mp4", url: "https://files.example.com/two" }));
  fake.sources.attachment("attachment3").set(readyAttachment({ filename: "three.pdf", contentType: "application/pdf", url: "https://files.example.com/three" }));
  const Wrapper = fake.wrapper();
  const onClose = vi.fn();
  const utils = await render(
    <Wrapper>
      <MediaViewer attachmentIds={ids} index={index} onClose={onClose} />
    </Wrapper>,
  );
  return { fake, onClose, ...utils };
}

const modal = () => up(screen.getAllByLabelText("one.png")[0] as never, "onRequestClose");
const advance = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
const flush = (): void => void vi.useFakeTimers();

afterEach(() => vi.useRealTimers());

describe("the viewer", () => {
  it("is a modal named after the file, with its caption and a Close button", async () => {
    await setup();
    const viewer = screen.getAllByLabelText("one.png")[0] as never as Parameters<typeof up>[0];
    expect(viewer.props["accessibilityViewIsModal"]).toBe(true);
    expect(screen.getByText("one.png")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close" })).toBeTruthy();
  });

  it("fades in over the enter time, with a pop", async () => {
    await setup();
    expect(animations[0]).toMatchObject({ toValue: 1, duration: 200, useNativeDriver: true, easing: { bezier: [0.22, 1, 0.36, 1] } });
  });

  it("only fades, with a plain curve, when the user asked for less motion", async () => {
    setReduceMotion(true);
    await setup();
    await act(async () => undefined);
    expect(animations.at(-1)).toMatchObject({ toValue: 1, easing: { bezier: [0, 0, 0.58, 1] } });
  });

  it("closes with its button after an exit shorter than the enter", async () => {
    flush();
    const { onClose } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "Close" }));
    expect(animations.at(-1)).toMatchObject({ toValue: 0, duration: 120, easing: { bezier: [0.4, 0, 1, 1] } });
    await advance(119);
    expect(onClose).not.toHaveBeenCalled();
    await advance(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on the system's back gesture, and once however many times it is asked", async () => {
    flush();
    const { onClose } = await setup();
    await fireEvent(modal(), "requestClose");
    await fireEvent(modal(), "requestClose");
    await fireEvent.press(screen.getByRole("button", { name: "Close" }));
    await advance(300);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on VoiceOver's escape gesture", async () => {
    flush();
    const { onClose } = await setup();
    await fireEvent(screen.getAllByLabelText("one.png")[0] as never, "accessibilityEscape");
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("pulling it down", () => {
  const content = () => screen.getAllByLabelText("one.png")[0] as never as Parameters<typeof up>[0];
  const pull = (dy: number, vy = 0.1) => ({ dx: 0, dy, vx: 0, vy });

  it("takes over a pull that is mostly downward, and leaves a sideways swipe to the pages", async () => {
    await setup();
    const move = content().props["onMoveShouldSetResponder"] as (event: unknown, gesture: unknown) => boolean;
    expect(move({}, { dx: 2, dy: 20, vx: 0, vy: 0 })).toBe(true);
    expect(move({}, { dx: 60, dy: 20, vx: 0, vy: 0 })).toBe(false);
    expect(move({}, { dx: 0, dy: 3, vx: 0, vy: 0 })).toBe(false);
    expect(move({}, { dx: 0, dy: -30, vx: 0, vy: 0 })).toBe(false);
  });

  it("closes when released past the threshold, carrying on out at the finger's pace", async () => {
    flush();
    const { onClose } = await setup();
    await fireEvent(content(), "responderMove", {}, pull(200));
    await fireEvent(content(), "responderRelease", {}, pull(200, 2));
    const out = animations.at(-1);
    expect(out).toMatchObject({ toValue: 844, easing: { bezier: [0.4, 0, 1, 1] } });
    expect(out?.duration).toBeLessThanOrEqual(120);
    expect(onClose).not.toHaveBeenCalled();
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a quick flick even when short", async () => {
    flush();
    const { onClose } = await setup();
    await fireEvent(content(), "responderRelease", {}, pull(30, 1.5));
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("settles back when released short of it", async () => {
    flush();
    const { onClose } = await setup();
    await fireEvent(content(), "responderRelease", {}, pull(40, 0.2));
    expect(animations.at(-1)).toMatchObject({ toValue: 0, duration: 200, easing: { bezier: [0.22, 1, 0.36, 1] } });
    await advance(500);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("still follows the finger with reduced motion: that is the user's own movement", async () => {
    flush();
    setReduceMotion(true);
    const { onClose } = await setup();
    await act(async () => undefined);
    await fireEvent(content(), "responderRelease", {}, pull(300, 1));
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("moving between files", () => {
  it("starts at the given index and shows the count", async () => {
    await setup(1);
    expect(screen.getByText("2 / 3")).toBeTruthy();
    expect(screen.getByText("two.mp4")).toBeTruthy();
  });

  it("steps with the buttons, around the ends, and scrolls the page into view", async () => {
    await setup(0);
    await fireEvent.press(screen.getByRole("button", { name: "Previous" }));
    expect(screen.getByText("3 / 3")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByText("1 / 3")).toBeTruthy();
    expect(scrolls).toEqual([
      { index: 2, animated: true },
      { index: 0, animated: true },
    ]);
  });

  it("does not animate the scroll with reduced motion", async () => {
    setReduceMotion(true);
    await setup(0);
    await act(async () => undefined);
    await fireEvent.press(screen.getByRole("button", { name: "Next" }));
    expect(scrolls.at(-1)).toEqual({ index: 1, animated: false });
  });

  it("follows a swipe: the page it settles on is the one it shows", async () => {
    setWindow(400, 800);
    await setup(0);
    const list = up(screen.getByText("Open two.mp4"), "onMomentumScrollEnd");
    await fireEvent(list, "momentumScrollEnd", { nativeEvent: { contentOffset: { x: 800, y: 0 } } });
    expect(screen.getByText("3 / 3")).toBeTruthy();
    expect(screen.getByText("three.pdf")).toBeTruthy();
  });

  it("has no count or buttons for one file", async () => {
    await setup(0, ["attachment1"]);
    expect(screen.queryByText(/\d \/ \d/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Previous" })).toBeNull();
  });

  it("renders nothing for no files", async () => {
    const { toJSON } = await setup(0, []);
    expect(JSON.stringify(toJSON())).not.toMatch(/Modal/);
  });
});

describe("what it shows", () => {
  it("shows an image from the URL useAttachment returns, cached by the attachment's id", async () => {
    await setup();
    const shown = screen.getAllByLabelText("one.png").find((el) => el.type === "Image");
    expect(shown?.props["source"]).toEqual({ uri: "https://files.example.com/one", cacheKey: "attachment1" });
    expect(shown?.props["contentFit"]).toBe("contain");
  });

  it("opens a video with the system, as the kit has no player", async () => {
    await setup(1);
    await fireEvent.press(screen.getByRole("link", { name: "Open two.mp4" }));
    expect(linked).toEqual(["https://files.example.com/two"]);
  });

  it("links to any other file the same way", async () => {
    await setup(2);
    await fireEvent.press(screen.getByRole("link", { name: "Open three.pdf" }));
    expect(linked).toEqual(["https://files.example.com/three"]);
  });

  it("shows a placeholder while the URL is on its way", async () => {
    const { fake } = await setup(0);
    await act(async () => fake.sources.attachment("attachment1").set({ url: undefined, contentType: undefined, filename: "one.png", status: "loading", refresh: () => Promise.resolve() } as never));
    expect(screen.queryAllByLabelText("one.png").some((el) => el.type === "Image")).toBe(false);
    expect(screen.queryByText("Can't load this file.")).toBeNull();
    expect(screen.getAllByRole("link")).toHaveLength(2);
  });

  it("offers a retry when the URL could not be had", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { fake } = await setup(0);
    await act(async () => fake.sources.attachment("attachment1").set({ url: undefined, contentType: undefined, filename: "one.png", status: "error", refresh } as never));
    expect(screen.getByText("Can't load this file.")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("expired URLs", () => {
  it("asks for a new URL when the image fails to load, once per URL", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { fake } = await setup();
    await act(async () => fake.sources.attachment("attachment1").set(readyAttachment({ filename: "one.png", refresh })));
    const shown = screen.getAllByLabelText("one.png").find((el) => el.type === "Image");
    if (shown === undefined) throw new Error("no image");
    await fireEvent(shown, "error");
    await fireEvent(shown, "error");
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
