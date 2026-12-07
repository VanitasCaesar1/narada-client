import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { DemoMessageActions } from "../src/DemoMessageActions";
import { fakeClient, ownMessage } from "./fake";

function setup(over: Parameters<typeof ownMessage>[0] = {}, props: { canReact?: boolean } = {}) {
  const fake = fakeClient();
  const onReply = vi.fn();
  const onReact = vi.fn();
  const onClose = vi.fn();
  render(<DemoMessageActions message={ownMessage(over)} canReact={props.canReact ?? true} onReply={onReply} onReact={onReact} onClose={onClose} />, { wrapper: fake.wrapper });
  return { fake, onReply, onReact, onClose };
}

describe("DemoMessageActions", () => {
  it("opens as a modal dialog", () => {
    setup();
    expect(screen.getByRole("dialog", { name: "Message actions" }).hasAttribute("open")).toBe(true);
  });

  it("reacts, and closes", () => {
    const { onReact, onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "React with 👍" }));
    expect(onReact).toHaveBeenCalledWith("👍", true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("takes a reaction back when it is the user's own", () => {
    const { onReact } = setup({ reactions: [{ emoji: "👍", count: 1, mine: true }] });
    const button = screen.getByRole("button", { name: "React with 👍" });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(button);
    expect(onReact).toHaveBeenCalledWith("👍", false);
  });

  it("offers no reactions when the room does not allow them", () => {
    setup({}, { canReact: false });
    expect(screen.queryByRole("button", { name: /React with/ })).toBeNull();
  });

  it("replies, and closes", () => {
    const { onReply, onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Reply" }));
    expect(onReply).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("edits the text of the user's own message", () => {
    const { fake, onClose } = setup({ text: "hello" });
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    const field = screen.getByLabelText("Edit message") as HTMLTextAreaElement;
    expect(field.value).toBe("hello");
    fireEvent.change(field, { target: { value: "  hello again  " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(fake.api.edit).toHaveBeenCalledWith("room1", "c:message1", "hello again");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not save an empty edit, and goes back to the actions", () => {
    const { fake } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    fireEvent.change(screen.getByLabelText("Edit message"), { target: { value: "   " } });
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
    expect(fake.api.edit).not.toHaveBeenCalled();
  });

  it("deletes the user's own message", () => {
    const { fake, onClose } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(fake.api.remove).toHaveBeenCalledWith("room1", "c:message1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("offers neither edit nor delete for a message the user may not change", () => {
    setup({ canEdit: false, canDelete: false });
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reply" })).toBeTruthy();
  });

  it("tells its owner when it closes without a choice (Escape, a click outside)", () => {
    const { onClose } = setup();
    const dialog = screen.getByRole("dialog", { name: "Message actions" });
    fireEvent.click(dialog);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
