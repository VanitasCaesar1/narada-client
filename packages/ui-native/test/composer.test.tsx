import { act, fireEvent, render, screen, waitFor } from "@testing-library/react-native/pure";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import type { PickedFile } from "@narada/core";
import { Composer } from "../src";
import { fakeClient, roomView } from "./fake";
import { message } from "./messages";
import { focused } from "./mocks/react-native";
import { sendPermission, styleOf } from "./helpers";

async function setup(props: Partial<Parameters<typeof Composer>[0]> = {}) {
  const fake = fakeClient();
  const Wrapper = fake.wrapper();
  const ui = (p: Partial<Parameters<typeof Composer>[0]> = {}): ReactElement => (
    <Wrapper>
      <Composer roomId="room1" {...props} {...p} />
    </Wrapper>
  );
  const utils = await render(ui());
  const box = () => screen.getByLabelText("Message");
  const type = (text: string) => fireEvent.changeText(box(), text);
  const send = () => fireEvent.press(screen.getByRole("button", { name: "Send" }));
  return { fake, ui, box, type, send, ...utils };
}

const file = (name: string): PickedFile => ({ name, type: "image/png", size: 10, blob: new Blob(["x"]) });

describe("sending", () => {
  it("sends with the Send button and empties the box", async () => {
    const { fake, box, type, send } = await setup();
    await type("  hello  ");
    await send();
    expect(fake.api.send).toHaveBeenCalledWith("room1", "hello", {});
    await waitFor(() => expect(box().props["value"]).toBe(""));
  });

  it("starts a new line on the return key: it is not a send", async () => {
    const { fake, box, type } = await setup();
    await type("hello");
    expect(box().props["multiline"]).toBe(true);
    expect(box().props["onSubmitEditing"]).toBeUndefined();
    expect(fake.api.send).not.toHaveBeenCalled();
  });

  it("does not send an empty message, and its button is disabled", async () => {
    const { fake, type, send } = await setup();
    await type("   ");
    await send();
    expect(fake.api.send).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Send" }).props["accessibilityState"]).toEqual({ disabled: true });
  });

  it("enables the button once there is text", async () => {
    const { type } = await setup();
    await type("hi");
    expect(screen.getByRole("button", { name: "Send" }).props["accessibilityState"]).toEqual({ disabled: false });
  });

  it("gives the text back, and says so, when the write was not stored", async () => {
    const { fake, box, type, send } = await setup();
    fake.api.send.mockRejectedValueOnce(new Error("storage_full"));
    await type("hello");
    await send();
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText("Couldn't send. Try again.")).toBeTruthy();
    expect(box().props["value"]).toBe("hello");
  });

  it("tells the room when the user types and stops", async () => {
    const { fake, type, send } = await setup();
    await type("h");
    expect(fake.api.setTyping).toHaveBeenLastCalledWith("room1", true);
    await type("");
    expect(fake.api.setTyping).toHaveBeenLastCalledWith("room1", false);
    await type("again");
    await send();
    expect(fake.api.setTyping).toHaveBeenLastCalledWith("room1", false);
  });

  it("grows with its text up to six lines, then scrolls", async () => {
    const { box } = await setup();
    const height = () => styleOf(box()).height as number;
    const empty = height();
    expect(empty).toBe(44);
    await fireEvent(box(), "contentSizeChange", { nativeEvent: { contentSize: { width: 200, height: 63 } } });
    expect(height()).toBe(63 + 16);
    await fireEvent(box(), "contentSizeChange", { nativeEvent: { contentSize: { width: 200, height: 600 } } });
    expect(height()).toBe(21 * 6 + 16);
  });
});

describe("drafts", () => {
  it("keeps the text of each room while the session lasts", async () => {
    const { ui, rerender, box, type } = await setup();
    await type("for room one");
    await rerender(ui({ roomId: "room2" }));
    expect(box().props["value"]).toBe("");
    await type("for room two");
    await rerender(ui({ roomId: "room1" }));
    expect(box().props["value"]).toBe("for room one");
    await rerender(ui({ roomId: "room2" }));
    expect(box().props["value"]).toBe("for room two");
  });

  it("keeps the text across leaving the screen and coming back", async () => {
    const fake = fakeClient();
    const Wrapper = fake.wrapper();
    function App({ shown }: { shown: boolean }): ReactElement {
      return <Wrapper>{shown ? <Composer roomId="room1" /> : null}</Wrapper>;
    }
    const { rerender } = await render(<App shown />);
    await fireEvent.changeText(screen.getByLabelText("Message"), "unsent");
    // The provider itself stays: the draft store lives in it, not in the composer.
    await rerender(<App shown={false} />);
    await rerender(<App shown />);
    expect(screen.getByLabelText("Message").props["value"]).toBe("unsent");
  });

  it("empties every draft when the user signs out", async () => {
    const { fake, box, type } = await setup();
    await type("secret");
    await act(async () => fake.sources.connection.set({ state: "signed_out", reason: "logged_out" }));
    expect(box().props["value"]).toBe("");
  });

  it("does not show one session's draft in the next", async () => {
    const first = await setup();
    await first.type("secret");
    await first.unmount();
    const second = await setup();
    expect(second.box().props["value"]).toBe("");
  });
});

describe("replying", () => {
  it("shows what is being answered", async () => {
    const { fake } = await setup({ replyTo: "id:original", onCancelReply: vi.fn() });
    await act(async () => fake.sources.message("room1", "id:original").set(message({ text: "Original text", sender: { userId: "user2", displayName: "Bo", avatarUrl: null } })));
    expect(screen.getByText("Bo")).toBeTruthy();
    expect(screen.getByText("Original text")).toBeTruthy();
  });

  it("cancels with its Cancel button", async () => {
    const onCancelReply = vi.fn();
    await setup({ replyTo: "id:original", onCancelReply });
    await fireEvent.press(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancelReply).toHaveBeenCalledTimes(1);
  });

  it("puts the cursor in the box when a reply starts, and not before", async () => {
    const { ui, rerender } = await setup();
    expect(focused).toEqual([]);
    await rerender(ui({ replyTo: "id:original", onCancelReply: vi.fn() }));
    expect(focused).toEqual(["Message"]);
  });

  it("sends the reply's key, then clears the reply", async () => {
    const onCancelReply = vi.fn();
    const { fake, type, send } = await setup({ replyTo: "id:original", onCancelReply });
    await type("answer");
    await send();
    expect(fake.api.send).toHaveBeenCalledWith("room1", "answer", { replyTo: "id:original" });
    await waitFor(() => expect(onCancelReply).toHaveBeenCalledTimes(1));
  });
});

describe("attachments", () => {
  it("shows no Attach button without a picker", async () => {
    await setup();
    expect(screen.queryByRole("button", { name: "Attach" })).toBeNull();
  });

  it("shows no Attach button in a room that takes no uploads", async () => {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView({ canUpload: false }), isLoading: false });
    const Wrapper = fake.wrapper();
    await render(
      <Wrapper>
        <Composer roomId="room1" pickAttachments={() => Promise.resolve([])} />
      </Wrapper>,
    );
    expect(screen.queryByRole("button", { name: "Attach" })).toBeNull();
  });

  it("lists what the picker returns and sends it with the text", async () => {
    const picked = [file("a.png"), file("b.png")];
    const { fake, type, send } = await setup({ pickAttachments: () => Promise.resolve(picked) });
    await fireEvent.press(screen.getByRole("button", { name: "Attach" }));
    expect(await screen.findByLabelText("Files to send")).toBeTruthy();
    expect(screen.getByText("a.png")).toBeTruthy();
    await fireEvent.press(screen.getByRole("button", { name: "Remove b.png" }));
    expect(screen.queryByText("b.png")).toBeNull();
    await type("look");
    await send();
    expect(fake.api.send).toHaveBeenCalledWith("room1", "look", { attachments: [picked[0]] });
    await waitFor(() => expect(screen.queryByLabelText("Files to send")).toBeNull());
  });

  it("sends files with no text", async () => {
    const picked = [file("a.png")];
    const { fake, send } = await setup({ pickAttachments: () => Promise.resolve(picked) });
    await fireEvent.press(screen.getByRole("button", { name: "Attach" }));
    await screen.findByLabelText("Files to send");
    await send();
    expect(fake.api.send).toHaveBeenCalledWith("room1", "", { attachments: picked });
  });

  it("ignores a picker that is dismissed", async () => {
    const { fake } = await setup({ pickAttachments: () => Promise.reject(new Error("dismissed")) });
    await fireEvent.press(screen.getByRole("button", { name: "Attach" }));
    await act(async () => undefined);
    expect(screen.queryByLabelText("Files to send")).toBeNull();
    expect(fake.api.send).not.toHaveBeenCalled();
  });
});

describe("a room the user cannot send in", () => {
  it("shows a notice instead of the box", async () => {
    const fake = fakeClient();
    fake.sources.room().set({ room: roomView(sendPermission(false)), isLoading: false });
    const Wrapper = fake.wrapper();
    await render(
      <Wrapper>
        <Composer roomId="room1" />
      </Wrapper>,
    );
    expect(screen.getByText("You can't send messages in this room.")).toBeTruthy();
    expect(screen.queryByLabelText("Message")).toBeNull();
  });
});
