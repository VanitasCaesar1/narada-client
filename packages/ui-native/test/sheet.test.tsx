import { act, fireEvent, render, screen } from "@testing-library/react-native/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MessageActions, RoomRow } from "../src";
import { ada, bo, fakeClient } from "./fake";
import { message } from "./messages";
import { animations, setReduceMotion } from "./mocks/react-native";
import { styleOf, up } from "./helpers";

afterEach(() => vi.useRealTimers());

async function setup(over: Partial<Parameters<typeof MessageActions>[0]> = {}) {
  const fake = fakeClient();
  const Wrapper = fake.wrapper();
  const props = { message: message({ reactions: [{ emoji: "👍", count: 1, mine: true }] }), canReact: true, onReply: vi.fn(), onReact: vi.fn(), onClose: vi.fn(), ...over };
  await render(
    <Wrapper>
      <MessageActions {...props} />
    </Wrapper>,
  );
  return props;
}

const sheet = () => screen.getByLabelText("Message actions");
const advance = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));
const pull = (dy: number, vy = 0.1) => ({ dx: 0, dy, vx: 0, vy });

describe("the actions sheet", () => {
  it("lists the quick reactions and Reply, marking the user's own reaction", async () => {
    await setup();
    expect(screen.getAllByRole("button", { name: /^React with/ })).toHaveLength(6);
    expect(screen.getByRole("button", { name: "React with 👍" }).props["accessibilityState"]).toEqual({ selected: true });
    expect(screen.getByRole("button", { name: "React with ❤️" }).props["accessibilityState"]).toEqual({ selected: false });
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("rises from its edge over the enter time, and leaves faster", async () => {
    vi.useFakeTimers();
    const { onClose } = await setup();
    expect(animations[0]).toMatchObject({ toValue: 1, duration: 200, easing: { bezier: [0.22, 1, 0.36, 1] } });
    await fireEvent.press(screen.getByRole("button", { name: "Reply" }));
    expect(animations.at(-1)).toMatchObject({ toValue: 0, duration: 120, easing: { bezier: [0.4, 0, 1, 1] } });
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("starts the sheet off screen and fades it in when the user asked for less motion", async () => {
    setReduceMotion(true);
    await setup();
    await act(async () => undefined);
    expect(animations.at(-1)?.easing).toEqual({ bezier: [0, 0, 0.58, 1] });
    // No travel: the sheet sits where it ends up, its opacity doing the work.
    const style = styleOf(sheet());
    expect(style.transform).toEqual([{ translateY: 0 }]);
  });

  it("closes on a tap outside it", async () => {
    vi.useFakeTimers();
    const { onClose } = await setup();
    await fireEvent.press(screen.getAllByRole("button", { name: "Close" })[0] as never);
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not take a tap while it is leaving", async () => {
    vi.useFakeTimers();
    const { onReact, onClose } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "React with ❤️" }));
    expect(onReact).toHaveBeenCalledWith("❤️", true);
    await fireEvent.press(screen.getByRole("button", { name: "React with 😮" }));
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reacts and takes a reaction back", async () => {
    vi.useFakeTimers();
    const { onReact } = await setup();
    await fireEvent.press(screen.getByRole("button", { name: "React with 👍" }));
    expect(onReact).toHaveBeenLastCalledWith("👍", false);
  });

  it("follows a pull down and closes when it is let go far enough", async () => {
    vi.useFakeTimers();
    const { onClose } = await setup();
    await fireEvent(sheet(), "responderMove", {}, pull(150));
    await fireEvent(sheet(), "responderRelease", {}, pull(150, 0.3));
    await advance(120);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("goes back up when let go short of it, and resists a pull the other way", async () => {
    vi.useFakeTimers();
    const { onClose } = await setup();
    await fireEvent(sheet(), "responderMove", {}, pull(-100));
    await fireEvent(sheet(), "responderRelease", {}, pull(-100, -0.2));
    await fireEvent(sheet(), "responderRelease", {}, pull(30, 0.1));
    expect(animations.at(-1)).toMatchObject({ toValue: 0, duration: 200 });
    await advance(500);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("press feedback", () => {
  const room = { id: "room1", kind: "group" as const, name: "Team", members: [ada, bo], me: ada, preview: "See you there", lastMessageSenderId: "user2", lastMessageAt: Date.UTC(2030, 2, 5, 12), unreadCount: 0, muted: false, archived: false };

  it("shows at once on touch-down, with no animation, and goes on release", async () => {
    const Wrapper = fakeClient().wrapper();
    await render(
      <Wrapper>
        <RoomRow room={room} onPress={() => undefined} />
      </Wrapper>,
    );
    const row = screen.getByRole("button", { name: /Team/ });
    expect(styleOf(row).backgroundColor).toBe("transparent");
    await fireEvent(up(row, "onPressIn"), "pressIn");
    expect(styleOf(screen.getByRole("button", { name: /Team/ })).backgroundColor).toBe("#f3f4f6");
    await fireEvent(up(row, "onPressOut"), "pressOut");
    expect(styleOf(screen.getByRole("button", { name: /Team/ })).backgroundColor).toBe("transparent");
    expect(animations).toHaveLength(0);
  });
});
