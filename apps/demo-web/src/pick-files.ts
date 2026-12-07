import type { PickedFile } from "@narada/core";

/** The chooser the last call opened, while nobody has answered it. */
let waiting: { input: HTMLInputElement; settle(files: PickedFile[]): void } | undefined;

/**
 * The kit does not pick files (it adds no media dependency): the app gives it `pickAttachments`.
 * On the web that is a file input the page makes, opens and removes again.
 *
 * A `cancel` event is not taken as the end of the choice: Firefox can fire it before the files
 * arrive in `change` (it did when Playwright's `filechooser` answered), and an input that was
 * already removed would lose them. A chooser that was really closed without a choice leaves its
 * call waiting, and the next call ends it with no files.
 */
export function pickFiles(): Promise<PickedFile[]> {
  waiting?.settle([]);
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    input.accept = "image/*";
    // Not display:none, which some browsers refuse to open; just out of the way.
    input.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;pointer-events:none";
    const settle = (files: PickedFile[]): void => {
      if (waiting?.input === input) waiting = undefined;
      input.remove();
      resolve(files);
    };
    waiting = { input, settle };
    input.addEventListener(
      "change",
      () => {
        const files = Array.from(input.files ?? [], (file) => ({ name: file.name, type: file.type, size: file.size, blob: file }));
        console.debug(`demo: the file chooser gave ${files.length} file(s)`);
        settle(files);
      },
      { once: true },
    );
    input.addEventListener("cancel", () => console.debug("demo: the file chooser sent a cancel event; still waiting for a choice"), { once: true });
    document.body.append(input);
    input.click();
  });
}
