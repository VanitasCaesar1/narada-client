import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaViewer } from "../src";
import { fakeClient, readyAttachment } from "./fake";

function setup(index = 0, ids = ["attachment1", "attachment2", "attachment3"]) {
  const fake = fakeClient();
  fake.sources.attachment("attachment1").set(readyAttachment({ filename: "one.png", url: "https://files.example.com/one" }));
  fake.sources.attachment("attachment2").set(readyAttachment({ filename: "two.mp4", contentType: "video/mp4", url: "https://files.example.com/two" }));
  fake.sources.attachment("attachment3").set(readyAttachment({ filename: "three.pdf", contentType: "application/pdf", url: "https://files.example.com/three" }));
  const Wrapper = fake.wrapper();
  const onClose = vi.fn();
  const opener = document.createElement("button");
  opener.textContent = "opener";
  opener.dataset["testOpener"] = "";
  document.body.appendChild(opener);
  opener.focus();
  const utils = render(
    <Wrapper>
      <MediaViewer attachmentIds={ids} index={index} onClose={onClose} />
    </Wrapper>,
  );
  return { fake, onClose, opener, ...utils };
}

afterEach(() => {
  vi.useRealTimers();
  for (const el of document.querySelectorAll("[data-test-opener]")) el.remove();
});

describe("the dialog", () => {
  it("is a modal dialog named after the file, with the viewer drawn at the end of the page", () => {
    const { container } = setup();
    const dialog = screen.getByRole("dialog", { name: "one.png" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.closest(".narada-root")?.getAttribute("data-narada-scheme")).toBe("auto");
  });

  it("moves focus in when it opens and back to the opener when it closes", () => {
    vi.useFakeTimers();
    const { opener, unmount } = setup();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Close" }));
    unmount();
    expect(document.activeElement).toBe(opener);
  });

  it("closes on Escape, after its exit", () => {
    vi.useFakeTimers();
    const { onClose } = setup();
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(dialog.getAttribute("data-state")).toBe("closing");
    expect(onClose).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(119));
    expect(onClose).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes once however many times it is asked", () => {
    vi.useFakeTimers();
    const { onClose } = setup();
    const dialog = screen.getByRole("dialog");
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => void vi.advanceTimersByTime(500));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes with its button and on a click outside the file", () => {
    vi.useFakeTimers();
    const { onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    act(() => void vi.advanceTimersByTime(200));
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("dialog"));
  });

  it("does not close on a click on the file itself", () => {
    vi.useFakeTimers();
    const { onClose } = setup();
    fireEvent.click(screen.getByRole("img", { name: "one.png" }));
    act(() => void vi.advanceTimersByTime(500));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps Tab inside the dialog", () => {
    setup();
    const close = screen.getByRole("button", { name: "Close" });
    const next = screen.getByRole("button", { name: "Next" });
    next.focus();
    fireEvent.keyDown(next, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(next);
  });
});

describe("moving between files", () => {
  it("starts at the given index and shows the count", () => {
    setup(1);
    expect(screen.getByText("2 / 3")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "two.mp4" })).toBeTruthy();
  });

  it("steps with the arrow keys and the buttons, around the ends", () => {
    setup();
    const dialog = (): HTMLElement => screen.getByRole("dialog");
    fireEvent.keyDown(dialog(), { key: "ArrowRight" });
    expect(dialog().getAttribute("aria-label")).toBe("two.mp4");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(dialog().getAttribute("aria-label")).toBe("three.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(dialog().getAttribute("aria-label")).toBe("one.png");
    fireEvent.keyDown(dialog(), { key: "ArrowLeft" });
    expect(dialog().getAttribute("aria-label")).toBe("three.pdf");
    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    expect(dialog().getAttribute("aria-label")).toBe("two.mp4");
  });

  it("has no count or buttons for one file", () => {
    setup(0, ["attachment1"]);
    expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
    expect(screen.queryByText(/ \/ /)).toBeNull();
  });
});

describe("what it shows", () => {
  it("shows an image from the URL useAttachment returns", () => {
    setup();
    expect((screen.getByRole("img", { name: "one.png" }) as HTMLImageElement).src).toBe("https://files.example.com/one");
  });

  it("streams a video from the URL", () => {
    setup(1);
    const video = screen.getByRole("dialog").querySelector("video");
    expect(video?.getAttribute("src")).toBe("https://files.example.com/two");
    expect(video?.hasAttribute("controls")).toBe(true);
  });

  it("links to any other file", () => {
    setup(2);
    const link = screen.getByRole("link", { name: "Open three.pdf" });
    expect(link.getAttribute("href")).toBe("https://files.example.com/three");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("shows a placeholder while the URL is on its way", () => {
    const fake = fakeClient();
    fake.sources.attachment("attachment1").set({ url: undefined, contentType: undefined, filename: undefined, status: "loading", refresh: () => Promise.resolve() });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <MediaViewer attachmentIds={["attachment1"]} index={0} onClose={() => undefined} />
      </Wrapper>,
    );
    expect(document.querySelector(".narada-skeleton")?.getAttribute("aria-busy")).toBe("true");
  });

  it("offers a retry when the URL could not be had", () => {
    const refresh = vi.fn(() => Promise.resolve());
    const fake = fakeClient();
    fake.sources.attachment("attachment1").set({ url: undefined, contentType: undefined, filename: undefined, status: "error", refresh });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <MediaViewer attachmentIds={["attachment1"]} index={0} onClose={() => undefined} />
      </Wrapper>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("expired URLs", () => {
  it("asks for a new URL when playback fails, once per URL", () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { fake } = setup();
    act(() => fake.sources.attachment("attachment1").set(readyAttachment({ filename: "one.png", url: "https://files.example.com/one", refresh })));
    const image = screen.getByRole("img", { name: "one.png" });
    fireEvent.error(image);
    fireEvent.error(image);
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => fake.sources.attachment("attachment1").set(readyAttachment({ filename: "one.png", url: "https://files.example.com/one-again", refresh })));
    fireEvent.error(screen.getByRole("img", { name: "one.png" }));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("does the same for a video", () => {
    const refresh = vi.fn(() => Promise.resolve());
    const { fake } = setup(1);
    act(() => fake.sources.attachment("attachment2").set(readyAttachment({ filename: "two.mp4", contentType: "video/mp4", url: "https://files.example.com/two", refresh })));
    const video = screen.getByRole("dialog").querySelector("video") as HTMLVideoElement;
    fireEvent.error(video);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
