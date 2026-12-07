import { act, fireEvent, render, screen } from "@testing-library/react-native/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionState } from "@narada/core";
import { AttachmentGrid, ConnectionBanner, ReactionBar, TypingIndicator } from "../src";
import { fakeClient, readyAttachment } from "./fake";
import { message } from "./messages";
import { announcements, setReduceMotion } from "./mocks/react-native";
import { styleOf } from "./helpers";

afterEach(() => vi.useRealTimers());

/** Renders `ui` inside a client and the theme: every part reads its tokens from the provider. */
async function show(ui: React.ReactElement) {
  const fake = fakeClient();
  const Wrapper = fake.wrapper();
  const utils = await render(<Wrapper>{ui}</Wrapper>);
  return { fake, ...utils };
}

describe("ConnectionBanner", () => {
  const banner = (state: ConnectionState) => show(<ConnectionBanner state={state} />);

  it("says nothing for a client that is starting, online or stopped", async () => {
    for (const state of ["starting", "online", "stopped"] as const) {
      const { toJSON, unmount } = await banner({ state });
      expect(JSON.stringify(toJSON())).not.toMatch(/Text/);
      await unmount();
    }
    expect(announcements).toEqual([]);
  });

  it("tells the user they are offline and that sends wait, and announces it", async () => {
    await banner({ state: "offline" });
    expect(screen.getByText("Offline. Messages send when you're back online.")).toBeTruthy();
    expect(announcements).toEqual(["Offline. Messages send when you're back online."]);
  });

  it("waits a second before saying it is connecting", async () => {
    vi.useFakeTimers();
    await banner({ state: "connecting" });
    expect(screen.queryByText("Connecting…")).toBeNull();
    await act(async () => void vi.advanceTimersByTime(999));
    expect(screen.queryByText("Connecting…")).toBeNull();
    await act(async () => void vi.advanceTimersByTime(1));
    expect(screen.getByText("Connecting…")).toBeTruthy();
  });

  it("explains a sign-out by its reason, and marks it as an alert", async () => {
    await banner({ state: "signed_out", reason: "account_suspended" });
    const text = screen.getByText("This account is suspended.");
    expect(text).toBeTruthy();
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  it("marks plain connection news as polite, not an alert", async () => {
    await banner({ state: "offline" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("explains each reason in its own words, as the web kit does", async () => {
    const cases: [ConnectionState, string][] = [
      [{ state: "signed_out", reason: "device_revoked" }, "This device was signed out."],
      [{ state: "signed_out", reason: "logged_out" }, "You've been signed out."],
      [{ state: "signed_out" }, "You've been signed out."],
      [{ state: "blocked", reason: "server_too_old" }, "This server is too old for this app."],
      [{ state: "blocked" }, "This app can't open its local data."],
    ];
    for (const [state, text] of cases) {
      const { unmount } = await banner(state);
      expect(screen.getByText(text)).toBeTruthy();
      await unmount();
    }
  });
});

describe("TypingIndicator", () => {
  const sender = (name: string) => ({ userId: `user-${name}`, displayName: name, avatarUrl: null });
  const typing = (...names: string[]) => show(<TypingIndicator users={names.map(sender)} />);

  it("names one, two or three people", async () => {
    await typing("Ada");
    expect(screen.getByText("Ada is typing")).toBeTruthy();
    await screen.unmount();
    await typing("Ada", "Bo");
    expect(screen.getByText("Ada and Bo are typing")).toBeTruthy();
    await screen.unmount();
    await typing("Ada", "Bo", "Cy");
    expect(screen.getByText("Ada, Bo, and Cy are typing")).toBeTruthy();
  });

  it("counts the rest beyond three", async () => {
    await typing("Ada", "Bo", "Cy", "Di", "Ed");
    expect(screen.getByText("Ada, Bo, and 3 others are typing")).toBeTruthy();
  });

  it("calls someone with no name Someone", async () => {
    await show(<TypingIndicator users={[{ userId: "user1", displayName: "", avatarUrl: null }]} />);
    expect(screen.getByText("Someone is typing")).toBeTruthy();
  });

  it("keeps its height, empty, when nobody is typing", async () => {
    await typing();
    expect(styleOf(screen.getByTestId("typing")).minHeight).toBe(24);
    expect(screen.queryByText(/typing/)).toBeNull();
  });
});

describe("ReactionBar", () => {
  const reactions = [
    { emoji: "👍", count: 2, mine: true },
    { emoji: "❤️", count: 1, mine: false },
  ];

  it("shows each reaction with its count, selected when it is the user's", async () => {
    await show(<ReactionBar message={message({ reactions })} onReact={() => undefined} />);
    const up = screen.getByRole("button", { name: /👍/ });
    expect(up.props["accessibilityState"]).toEqual({ selected: true });
    expect(screen.getByRole("button", { name: /❤️/ }).props["accessibilityState"]).toEqual({ selected: false });
    expect(screen.getByText("2")).toBeTruthy();
    expect(styleOf(screen.getByText("2")).fontVariant).toEqual(["tabular-nums"]);
  });

  it("asks to add the user's reaction, or to take it back", async () => {
    const onReact = vi.fn();
    await show(<ReactionBar message={message({ reactions })} onReact={onReact} />);
    await fireEvent.press(screen.getByRole("button", { name: /❤️/ }));
    expect(onReact).toHaveBeenLastCalledWith("❤️", true);
    await fireEvent.press(screen.getByRole("button", { name: /👍/ }));
    expect(onReact).toHaveBeenLastCalledWith("👍", false);
  });

  it("renders nothing without reactions", async () => {
    const { toJSON } = await show(<ReactionBar message={message()} onReact={() => undefined} />);
    expect(JSON.stringify(toJSON())).not.toMatch(/button/);
  });
});

describe("AttachmentGrid", () => {
  async function setup(attachments: Parameters<typeof AttachmentGrid>[0]["attachments"]) {
    const onOpen = vi.fn();
    const utils = await show(<AttachmentGrid attachments={attachments} onOpen={onOpen} />);
    return { onOpen, ...utils };
  }
  const imageOf = (name: string) => screen.getByRole("imagebutton", { name }).children.find((c) => typeof c !== "string" && c.type === "Image");

  it("shows an image from the URL useAttachment returns, cached by the attachment's id, and opens it", async () => {
    const { fake, onOpen } = await setup([{ id: "attachment1" }, { id: "attachment2" }]);
    await act(async () => fake.sources.attachment("attachment2").set(readyAttachment({ url: "https://files.example.com/second", filename: "second.png" })));
    const tile = screen.getByRole("imagebutton", { name: "Open second.png" });
    const image = tile.children.find((c) => typeof c !== "string" && c.type === "Image");
    expect(image && typeof image !== "string" && image.props["source"]).toEqual({ uri: "https://files.example.com/second", cacheKey: "attachment2" });
    await fireEvent.press(tile);
    expect(onOpen).toHaveBeenCalledWith(1);
  });

  it("keeps the box the picture's shape, and fades the picture in", async () => {
    await setup([{ id: "attachment1", metadata: { width: 800, height: 400 } }]);
    const tile = screen.getByRole("imagebutton", { name: "Open photo.png" });
    expect(styleOf(tile).aspectRatio).toBe(2);
    const image = imageOf("Open photo.png");
    expect(image && typeof image !== "string" && image.props["transition"]).toBe(200);
    expect(image && typeof image !== "string" && image.props["contentFit"]).toBe("cover");
  });

  it("fades in with no transition when the user asked for less motion", async () => {
    setReduceMotion(true);
    await setup([{ id: "attachment1" }]);
    await act(async () => undefined);
    const image = imageOf("Open photo.png");
    expect(image && typeof image !== "string" && image.props["transition"]).toBe(0);
  });

  it("gives a picture of unknown shape the default box", async () => {
    await setup([{ id: "attachment1" }]);
    expect(styleOf(screen.getByRole("imagebutton", { name: "Open photo.png" })).aspectRatio).toBeCloseTo(4 / 3);
  });

  it("does not fetch a URL for a file that is not media", async () => {
    const { fake } = await setup([{ id: "attachment1", contentType: "application/pdf", filename: "plan.pdf", sizeBytes: 412_000 }]);
    expect(fake.api.attachment).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Open plan.pdf" })).toBeTruthy();
    expect(screen.getByText("412 kB")).toBeTruthy();
  });

  it("shows a file as a file once its details say it is one", async () => {
    const { fake } = await setup([{ id: "attachment1" }]);
    await act(async () => fake.sources.attachment("attachment1").set(readyAttachment({ contentType: "application/zip", filename: "all.zip" })));
    expect(screen.getByRole("button", { name: "Open all.zip" })).toBeTruthy();
    expect(screen.queryByRole("imagebutton")).toBeNull();
  });

  it("shows a video as a tile with its name, as there is no player in the kit", async () => {
    const { fake } = await setup([{ id: "attachment1" }]);
    await act(async () => fake.sources.attachment("attachment1").set(readyAttachment({ contentType: "video/mp4", filename: "clip.mp4", url: "https://files.example.com/clip" })));
    const tile = screen.getByRole("button", { name: "Open clip.mp4" });
    expect(tile).toBeTruthy();
    expect(screen.getByText("clip.mp4")).toBeTruthy();
    expect(screen.getByText("▶")).toBeTruthy();
  });

  it("asks for a new URL when an image fails to load, once per URL", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { fake } = await setup([{ id: "attachment1" }]);
    await act(async () => fake.sources.attachment("attachment1").set(readyAttachment({ refresh })));
    const image = imageOf("Open photo.png") as never as Parameters<typeof fireEvent>[0];
    await fireEvent(image, "error");
    await fireEvent(image, "error");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for no attachments", async () => {
    const { toJSON } = await setup([]);
    expect(JSON.stringify(toJSON())).not.toMatch(/button/);
  });

  it("lays two files out in two columns and one file across the width", async () => {
    await setup([{ id: "attachment1" }, { id: "attachment2" }]);
    const [a, b] = screen.getAllByRole("imagebutton");
    expect(styleOf(a as never).width).toBe(styleOf(b as never).width);
    await screen.unmount();
    await setup([{ id: "attachment1" }]);
    const one = styleOf(screen.getByRole("imagebutton") as never).width as number;
    expect(one).toBeGreaterThan(styleOf(a as never).width as number);
  });
});
