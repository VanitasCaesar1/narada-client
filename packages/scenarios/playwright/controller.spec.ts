// The browser driver on its own (no server, no proxy): what the scenarios ask of it works in each
// browser. The pages connect to the default runner address, port 7357, as in a scenario run.

import { expect, test } from "@playwright/test";
import { fakeJwt } from "../src/fake-server.ts";
import { Runner } from "../src/runner.ts";
import { PageController } from "./controller.ts";

test.describe("the page controller", () => {
  let runner: Runner;
  let controller: PageController;

  test.beforeEach(async ({ context, browserName }) => {
    runner = await Runner.start({ mint: (subject) => Promise.resolve({ token: fakeJwt(subject) }) as never });
    controller = new PageController(context, browserName);
    controller.attach(runner);
  });

  test.afterEach(async () => {
    await controller.closeAll();
    await runner.close();
  });

  test("opens a page for a host and waits for its hello", async () => {
    await controller.open("a");
    expect(runner.host("a")?.info.kind).toBe("browser");
    await expect(controller.open("a")).rejects.toThrow('the page of host "a" is open already');
  });

  test("restarts a page: the old connection ends and a new host says hello", async () => {
    await controller.open("a");
    const before = runner.host("a");
    await controller.restart("a");
    const after = await runner.waitForHost("a", 15_000, before);
    expect(after).not.toBe(before);
  });

  test("closes a page: its host disconnects", async () => {
    await controller.open("a");
    await controller.open("b");
    await controller.close("a");
    await expect.poll(() => runner.connected(), { timeout: 10_000 }).toEqual(["b"]);
  });

  test("crashes a page (Chromium) or closes it (the others): its host disconnects", async () => {
    await controller.open("a");
    await controller.open("b");
    await controller.crash("a");
    await expect.poll(() => runner.connected(), { timeout: 15_000 }).toEqual(["b"]);
  });

  test("hides a page and shows it again: the page's `document` says so", async ({ context }) => {
    await controller.open("a");
    const page = context.pages().find((p) => p.url().includes("id=a"));
    if (page === undefined) throw new Error("the page of host a is not in the context");
    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
    await controller.setHidden("a", true);
    expect(await page.evaluate(() => [document.visibilityState, document.hidden])).toEqual(["hidden", true]);
    await controller.setHidden("a", false);
    expect(await page.evaluate(() => document.visibilityState)).toBe("visible");
  });

  test("freezes a page: it answers nothing until the time is up", async () => {
    await controller.open("a");
    const host = await runner.waitForHost("a", 5000);
    await controller.freeze("a", 1500);
    await expect(host.request("controller", "logs", {}, 400)).rejects.toThrow(/did not answer/);
    // After the freeze the page answers again; the late reply to the step that timed out is ignored.
    await expect.poll(async () => host.request("controller", "logs", {}, 2000).then(() => true, () => false), { timeout: 10_000 }).toBe(true);
  });
});
