import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PickedFile } from "@narada/core";
import { Composer, roomPermissionsForTest } from "./composer-helpers";
import { fakeClient, roomView } from "./fake";
import { message } from "./messages";

function setup(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const fake = fakeClient();
  const Wrapper = fake.wrapper();
  const ui = (p: Partial<Parameters<typeof Composer>[0]> = {}): ReactElement => (
    <Wrapper>
      <Composer roomId="room1" {...props} {...p} />
    </Wrapper>
  );
  const utils = render(ui());
  const box = (): HTMLTextAreaElement => screen.getByLabelText("Message") as HTMLTextAreaElement;
  const type = (text: string): void => void fireEvent.change(box(), { target: { value: text } });
  const enter = (init: Record<string, unknown> = {}): boolean => fireEvent.keyDown(box(), { key: "Enter", ...init });
  return { fake, ui, box, type, enter, ...utils };
}

const file = (name: string): PickedFile => ({ name, type: "image/png", size: 10, blob: new Blob(["x"]) });

describe("sending", () => {
  it("sends on Enter and empties the box", async () => {
    const { fake, box, type, enter } = setup();
    type("  hello  ");
    expect(enter()).toBe(false);
    expect(fake.api.send).toHaveBeenCalledWith("room1", "hello", {});
    await waitFor(() => expect(box().value).toBe(""));
  });

  it("starts a new line on Shift+Enter instead", () => {
    const { fake, type, enter } = setup();
    type("hello");
    enter({ shiftKey: true });
    expect(fake.api.send).not.toHaveBeenCalled();
  });

  it("does not send while an input method is composing", () => {
    const { fake, type, enter } = setup();
    type("こんにちは");
    enter({ isComposing: true });
    expect(fake.api.send).not.toHaveBeenCalled();
  });

  it("does not send an empty message", () => {
    const { fake, type, enter } = setup();
    type("   ");
    enter();
    expect(fake.api.send).not.toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("sends with the Send button", () => {
    const { fake, type } = setup();
    type("hi");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(fake.api.send).toHaveBeenCalledWith("room1", "hi", {});
  });

  it("gives the text back, and says so, when the write was not stored", async () => {
    const { fake, box, type, enter } = setup();
    fake.api.send.mockRejectedValueOnce(new Error("storage_full"));
    type("hello");
    enter();
    await screen.findByRole("alert");
    expect(box().value).toBe("hello");
  });

  it("tells the room when the user types and stops", () => {
    const { fake, type, enter } = setup();
    type("h");
    expect(fake.api.setTyping).toHaveBeenLastCalledWith("room1", true);
    type("");
    expect(fake.api.setTyping).toHaveBeenLastCalledWith("room1", false);
    type("again");
    enter();
    expect(fake.api.setTyping).toHaveBeenLastCalledWith("room1", false);
  });
});

describe("drafts", () => {
  it("keeps the text of each room while the session lasts", () => {
    const { ui, rerender, box, type } = setup();
    type("for room one");
    rerender(ui({ roomId: "room2" }));
    expect(box().value).toBe("");
    type("for room two");
    rerender(ui({ roomId: "room1" }));
    expect(box().value).toBe("for room one");
    rerender(ui({ roomId: "room2" }));
    expect(box().value).toBe("for room two");
  });

  it("keeps the text across leaving the screen and coming back", () => {
    const fake = fakeClient();
    const Wrapper = fake.wrapper();
    function App({ shown }: { shown: boolean }): ReactElement {
      return <Wrapper>{shown ? <Composer roomId="room1" /> : null}</Wrapper>;
    }
    const { rerender } = render(<App shown />);
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "unsent" } });
    // The provider itself stays: the draft store lives in it, not in the composer.
    rerender(<App shown={false} />);
    rerender(<App shown />);
    expect((screen.getByLabelText("Message") as HTMLTextAreaElement).value).toBe("unsent");
  });

  it("empties every draft when the user signs out", () => {
    const { fake, box, type } = setup();
    type("secret");
    act(() => fake.sources.connection.set({ state: "signed_out", reason: "logged_out" }));
    expect(box().value).toBe("");
  });

  it("does not show one session's draft in the next", () => {
    const first = setup();
    first.type("secret");
    first.unmount();
    const second = setup();
    expect(second.box().value).toBe("");
  });
});

describe("replying", () => {
  it("shows what is being answered", () => {
    const { fake } = setup({ replyTo: "id:original", onCancelReply: vi.fn() });
    act(() => fake.sources.message("room1", "id:original").set(message({ text: "Original text", sender: { userId: "user2", displayName: "Bo", avatarUrl: null } })));
    expect(screen.getByText("Bo")).toBeTruthy();
    expect(screen.getByText("Original text")).toBeTruthy();
  });

  it("cancels the reply on Escape, in the box or anywhere in the composer", () => {
    const onCancelReply = vi.fn();
    const { box } = setup({ replyTo: "id:original", onCancelReply });
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(onCancelReply).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });
    expect(onCancelReply).toHaveBeenCalledTimes(2);
  });

  it("does nothing on Escape when there is no reply", () => {
    const onCancelReply = vi.fn();
    const { box } = setup({ onCancelReply });
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(onCancelReply).not.toHaveBeenCalled();
  });

  it("cancels with its Cancel button", () => {
    const onCancelReply = vi.fn();
    setup({ replyTo: "id:original", onCancelReply });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });

  it("puts the cursor in the box when a reply starts", () => {
    const { ui, rerender, box } = setup();
    expect(document.activeElement).not.toBe(box());
    rerender(ui({ replyTo: "id:original", onCancelReply: vi.fn() }));
    expect(document.activeElement).toBe(box());
  });

  it("sends the reply's key, then clears the reply", async () => {
    const onCancelReply = vi.fn();
    const { fake, type, enter } = setup({ replyTo: "id:original", onCancelReply });
    type("answer");
    enter();
    expect(fake.api.send).toHaveBeenCalledWith("room1", "answer", { replyTo: "id:original" });
    await waitFor(() => expect(onCancelReply).toHaveBeenCalledTimes(1));
  });
});

describe("attachments", () => {
  it("shows no Attach button without a picker", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Attach" })).toBeNull();
  });

  it("shows no Attach button in a room that takes no uploads", () => {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ canUpload: false }), isLoading: false });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <Composer roomId="room1" pickAttachments={() => Promise.resolve([])} />
      </Wrapper>,
    );
    expect(screen.queryByRole("button", { name: "Attach" })).toBeNull();
  });

  it("lists what the picker returns and sends it with the text", async () => {
    const picked = [file("a.png"), file("b.png")];
    const { fake, type, enter } = setup({ pickAttachments: () => Promise.resolve(picked) });
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    const list = await screen.findByRole("list", { name: "Files to send" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    fireEvent.click(screen.getByRole("button", { name: "Remove b.png" }));
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
    type("look");
    enter();
    expect(fake.api.send).toHaveBeenCalledWith("room1", "look", { attachments: [picked[0]] });
    await waitFor(() => expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull());
  });

  it("sends files with no text", () => {
    const picked = [file("a.png")];
    const { fake } = setup({ pickAttachments: () => Promise.resolve(picked) });
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    return screen.findByRole("list", { name: "Files to send" }).then(() => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      expect(fake.api.send).toHaveBeenCalledWith("room1", "", { attachments: picked });
    });
  });

  it("ignores a picker that is dismissed", async () => {
    const { fake } = setup({ pickAttachments: () => Promise.reject(new Error("dismissed")) });
    fireEvent.click(screen.getByRole("button", { name: "Attach" }));
    await act(() => Promise.resolve());
    expect(screen.queryByRole("list", { name: "Files to send" })).toBeNull();
    expect(fake.api.send).not.toHaveBeenCalled();
  });
});

describe("a room the user cannot send in", () => {
  it("shows a notice instead of the box", () => {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView(roomPermissionsForTest(false)), isLoading: false });
    const Wrapper = fake.wrapper();
    render(
      <Wrapper>
        <Composer roomId="room1" />
      </Wrapper>,
    );
    expect(screen.getByText("You can't send messages in this room.")).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
  });
});
