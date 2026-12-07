import { cleanup } from "@testing-library/react";
import { afterEach, beforeAll, vi } from "vitest";

// vitest has no globals here, so testing-library cannot register its own cleanup.
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// jsdom has no showModal() or close() on <dialog>; these do what the components rely on: set `open`, and say "close".
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement): void {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement): void {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
});
