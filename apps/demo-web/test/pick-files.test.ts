import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pickFiles } from "../src/pick-files";

const inputs = (): HTMLInputElement[] => Array.from(document.querySelectorAll<HTMLInputElement>('input[type="file"]'));

/** What the browser does when the user (or a test driver) chooses: the files appear and `change` fires. */
function choose(input: HTMLInputElement, files: File[]): void {
  Object.defineProperty(input, "files", { value: files, configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

const settled = (promise: Promise<unknown>): Promise<boolean> => Promise.race([promise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 20))]);

beforeEach(() => {
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
});

afterEach(() => {
  inputs().forEach((input) => input.remove());
  vi.restoreAllMocks();
});

describe("pickFiles", () => {
  it("opens one file input, and removes it with the choice", async () => {
    const picked = pickFiles();
    const [input] = inputs();
    expect(inputs()).toHaveLength(1);
    expect(input?.multiple).toBe(true);
    choose(input as HTMLInputElement, [new File(["abc"], "pixel.png", { type: "image/png" })]);
    const files = await picked;
    expect(files).toHaveLength(1);
    expect(files[0]).toMatchObject({ name: "pixel.png", type: "image/png", size: 3 });
    expect(files[0]?.blob).toBeInstanceOf(Blob);
    expect(inputs()).toHaveLength(0);
  });

  it("keeps waiting after a cancel event, so the files of a change that follows are not lost", async () => {
    const picked = pickFiles();
    const [input] = inputs();
    (input as HTMLInputElement).dispatchEvent(new Event("cancel"));
    expect(await settled(picked)).toBe(false);
    expect(inputs()).toHaveLength(1);
    choose(input as HTMLInputElement, [new File(["abc"], "pixel.png", { type: "image/png" })]);
    expect((await picked).map((f) => f.name)).toEqual(["pixel.png"]);
  });

  it("ends a chooser nobody answered, with no files, when the next one opens", async () => {
    const first = pickFiles();
    const second = pickFiles();
    expect(await first).toEqual([]);
    expect(inputs()).toHaveLength(1);
    choose(inputs()[0] as HTMLInputElement, [new File(["abc"], "next.png", { type: "image/png" })]);
    expect((await second).map((f) => f.name)).toEqual(["next.png"]);
  });
});
