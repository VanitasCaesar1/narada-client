import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectionState } from "@narada/core";
import { AttachmentGrid, ConnectionBanner, ReactionBar, TypingIndicator } from "../src";
import { fakeClient, readyAttachment } from "./fake";
import { message } from "./messages";

afterEach(() => vi.useRealTimers());

describe("ConnectionBanner", () => {
  const show = (state: ConnectionState) => render(<ConnectionBanner state={state} />);

  it("keeps its region in the page when there is nothing to say, so a later message is announced", () => {
    show({ state: "online" });
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    expect(region.querySelector(".narada-banner")).toBeNull();
  });

  it("says nothing for a client that is starting, online or stopped", () => {
    for (const state of ["starting", "online", "stopped"] as const) {
      const { unmount } = show({ state });
      expect(screen.getByRole("status").textContent).toBe("");
      unmount();
    }
  });

  it("tells the user they are offline and that sends wait", () => {
    show({ state: "offline" });
    expect(screen.getByRole("status").textContent).toBe("Offline. Messages send when you're back online.");
  });

  it("waits a second before saying it is connecting", () => {
    vi.useFakeTimers();
    show({ state: "connecting" });
    expect(screen.getByRole("status").textContent).toBe("");
    act(() => void vi.advanceTimersByTime(999));
    expect(screen.getByRole("status").textContent).toBe("");
    act(() => void vi.advanceTimersByTime(1));
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
  });

  it("explains a sign-out by its reason, and marks it as an alert", () => {
    const { container } = show({ state: "signed_out", reason: "account_suspended" });
    expect(screen.getByRole("status").textContent).toBe("This account is suspended.");
    expect(container.querySelector(".narada-banner")?.getAttribute("data-tone")).toBe("alert");
  });

  it("explains each reason in its own words", () => {
    const cases: [ConnectionState, string][] = [
      [{ state: "signed_out", reason: "device_revoked" }, "This device was signed out."],
      [{ state: "signed_out", reason: "logged_out" }, "You've been signed out."],
      [{ state: "signed_out" }, "You've been signed out."],
      [{ state: "blocked", reason: "server_too_old" }, "This server is too old for this app."],
      [{ state: "blocked" }, "This app can't open its local data."],
      [{ state: "reload", reason: "versionchange" }, "Reload this page to continue."],
      [{ state: "reload" }, "Reload this page to continue."],
    ];
    for (const [state, text] of cases) {
      const { unmount } = show(state);
      expect(screen.getByRole("status").textContent).toBe(text);
      unmount();
    }
  });
});

describe("TypingIndicator", () => {
  const user = (name: string, i: number) => ({ userId: `user${i}`, displayName: name, avatarUrl: null });
  const label = (names: string[]): string => {
    const { container, unmount } = render(<TypingIndicator users={names.map(user)} />);
    const text = container.textContent ?? "";
    unmount();
    return text;
  };

  it("names one, two or three people", () => {
    expect(label(["Ada"])).toBe("Ada is typing");
    expect(label(["Ada", "Bo"])).toBe("Ada and Bo are typing");
    expect(label(["Ada", "Bo", "Cy"])).toBe("Ada, Bo, and Cy are typing");
  });

  it("counts the rest beyond three", () => {
    expect(label(["Ada", "Bo", "Cy", "Di", "Ed"])).toBe("Ada, Bo, and 3 others are typing");
  });

  it("calls someone with no name Someone", () => {
    expect(label([""])).toBe("Someone is typing");
  });

  it("keeps its box, empty, when nobody is typing, and is not a live region", () => {
    const { container } = render(<TypingIndicator users={[]} />);
    const box = container.querySelector(".narada-typing");
    expect(box?.textContent).toBe("");
    expect(box?.hasAttribute("aria-live")).toBe(false);
  });
});

describe("ReactionBar", () => {
  it("shows each reaction with its count, pressed when it is the user's", () => {
    render(<ReactionBar message={message({ reactions: [{ emoji: "👍", count: 12, mine: true }, { emoji: "😂", count: 1, mine: false }] })} onReact={() => undefined} />);
    expect(screen.getByRole("button", { name: /👍/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /😂/ }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("12").className).toContain("narada-num");
  });

  it("asks to add the user's reaction, or to take it back", () => {
    const onReact = vi.fn();
    render(<ReactionBar message={message({ reactions: [{ emoji: "👍", count: 2, mine: true }, { emoji: "😂", count: 1, mine: false }] })} onReact={onReact} />);
    fireEvent.click(screen.getByRole("button", { name: /👍/ }));
    expect(onReact).toHaveBeenLastCalledWith("👍", false);
    fireEvent.click(screen.getByRole("button", { name: /😂/ }));
    expect(onReact).toHaveBeenLastCalledWith("😂", true);
  });

  it("renders nothing without reactions", () => {
    const { container } = render(<ReactionBar message={message()} onReact={() => undefined} />);
    expect(container.firstChild).toBeNull();
  });
});

describe("AttachmentGrid", () => {
  function setup(attachments: Parameters<typeof AttachmentGrid>[0]["attachments"]) {
    const fake = fakeClient();
    const Wrapper = fake.wrapper();
    const onOpen = vi.fn();
    const utils = render(
      <Wrapper>
        <AttachmentGrid attachments={attachments} onOpen={onOpen} />
      </Wrapper>,
    );
    return { fake, onOpen, ...utils };
  }

  it("shows an image from the URL useAttachment returns, and opens it", () => {
    const { fake, onOpen } = setup([{ id: "attachment1" }, { id: "attachment2" }]);
    act(() => fake.sources.attachment("attachment2").set(readyAttachment({ url: "https://files.example.com/second", filename: "second.png" })));
    const tile = screen.getByRole("button", { name: "Open second.png" });
    expect(tile.querySelector("img")?.getAttribute("src")).toBe("https://files.example.com/second");
    fireEvent.click(tile);
    expect(onOpen).toHaveBeenCalledWith(1);
  });

  it("keeps the box the picture's shape, and fades it in when it has loaded", () => {
    setup([{ id: "attachment1", metadata: { width: 800, height: 400 } }]);
    const tile = screen.getByRole("button", { name: "Open photo.png" });
    expect(tile.style.aspectRatio).toBe("800 / 400");
    expect(tile.dataset["loaded"]).toBe("false");
    fireEvent.load(tile.querySelector("img") as HTMLImageElement);
    expect(tile.dataset["loaded"]).toBe("true");
  });

  it("gives a picture of unknown shape the default box", () => {
    setup([{ id: "attachment1" }]);
    expect(screen.getByRole("button", { name: "Open photo.png" }).style.aspectRatio).toBe("4 / 3");
  });

  it("does not fetch a URL for a file that is not media", () => {
    const { fake } = setup([{ id: "attachment1", contentType: "application/pdf", filename: "plan.pdf", sizeBytes: 412_000 }]);
    expect(fake.api.attachment).not.toHaveBeenCalled();
    const tile = screen.getByRole("button", { name: "Open plan.pdf" });
    expect(tile.textContent).toContain("412 kB");
  });

  it("shows a file as a file once its details say it is one", () => {
    const { fake } = setup([{ id: "attachment1" }]);
    act(() => fake.sources.attachment("attachment1").set(readyAttachment({ contentType: "application/zip", filename: "all.zip" })));
    expect(screen.getByRole("button", { name: "Open all.zip" }).className).toContain("narada-tile-file");
  });

  it("shows a video from its URL", () => {
    const { fake } = setup([{ id: "attachment1" }]);
    act(() => fake.sources.attachment("attachment1").set(readyAttachment({ contentType: "video/mp4", filename: "clip.mp4", url: "https://files.example.com/clip" })));
    const video = screen.getByRole("button", { name: "Open clip.mp4" }).querySelector("video");
    expect(video?.getAttribute("src")).toBe("https://files.example.com/clip");
  });

  it("asks for a new URL when an image fails to load, once per URL", () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { fake } = setup([{ id: "attachment1" }]);
    act(() => fake.sources.attachment("attachment1").set(readyAttachment({ refresh })));
    const image = screen.getByRole("button", { name: "Open photo.png" }).querySelector("img") as HTMLImageElement;
    fireEvent.error(image);
    fireEvent.error(image);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("shows nothing for no attachments", () => {
    const { container } = setup([]);
    expect(container.querySelector(".narada-attachments")).toBeNull();
  });
});
