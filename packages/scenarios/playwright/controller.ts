// The browser driver of a scenario run: what a page cannot do to itself (reload, close, crash,
// hide, freeze). The pages of one run are tabs of one browser context, so they share the store and
// the leader lock; a new context (one per scenario, from Playwright's `context` fixture) starts empty.

import type { BrowserContext, Page } from "@playwright/test";
import type { HostController } from "../src/context.ts";
import type { Runner } from "../src/runner.ts";

/** Installed in every page before its scripts run: lets the driver make `document` report hidden. */
function installVisibilityOverride(): void {
  let hidden = false;
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  (window as unknown as { __setHidden: (value: boolean) => void }).__setHidden = (value) => {
    hidden = value;
    document.dispatchEvent(new Event("visibilitychange"));
  };
}

/** Blocks the page's main thread (a frozen tab: no timer, no message, no lock release is handled). */
function block(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    // busy on purpose
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class PageController implements HostController {
  private readonly context: BrowserContext;
  private readonly browserName: string;
  private readonly pages = new Map<string, Page>();
  private runner: Runner | undefined;
  private installed = false;

  constructor(context: BrowserContext, browserName: string) {
    this.context = context;
    this.browserName = browserName;
  }

  /** The runner the pages connect to; set once it is listening. */
  attach(runner: Runner): void {
    this.runner = runner;
  }

  private page(id: string): Page {
    const page = this.pages.get(id);
    if (page === undefined) throw new Error(`there is no page for host "${id}"`);
    return page;
  }

  /** Opens the page of host `id` and waits until it has said hello to the runner. */
  async open(id: string): Promise<void> {
    const runner = this.runner;
    if (runner === undefined) throw new Error("the controller has no runner yet");
    if (this.pages.has(id)) throw new Error(`the page of host "${id}" is open already`);
    if (!this.installed) {
      await this.context.addInitScript(installVisibilityOverride);
      this.installed = true;
    }
    const page = await this.context.newPage();
    this.pages.set(id, page);
    page.on("console", (message) => {
      console.log(`[page ${id}] ${message.type()}: ${message.text()}`);
    });
    page.on("pageerror", (error) => {
      console.log(`[page ${id}] uncaught error: ${error.message}`);
    });
    page.on("crash", () => {
      console.log(`[page ${id}] the page crashed`);
    });
    await page.goto(`/?id=${encodeURIComponent(id)}`);
    await runner.waitForHost(id, 30_000);
  }

  async restart(id: string): Promise<void> {
    // The old connection closes with the old document; the new document says hello again.
    await this.page(id).reload({ waitUntil: "load" });
  }

  async close(id: string): Promise<void> {
    const page = this.page(id);
    this.pages.delete(id);
    await page.close({ runBeforeUnload: false });
  }

  async crash(id: string): Promise<void> {
    if (this.browserName !== "chromium") return this.close(id); // only Chromium has a way to crash a renderer
    const page = this.page(id);
    this.pages.delete(id);
    // Navigating to chrome://crash kills the renderer; the navigation itself rejects.
    await page.goto("chrome://crash").catch(() => undefined);
    await page.close({ runBeforeUnload: false }).catch(() => undefined);
  }

  async setHidden(id: string, hidden: boolean): Promise<void> {
    await this.page(id).evaluate((value) => {
      (window as unknown as { __setHidden: (hidden: boolean) => void }).__setHidden(value);
    }, hidden);
  }

  async freeze(id: string, ms: number): Promise<void> {
    // Not awaited: the call returns when the thread is blocked, not when it is free again.
    void this.page(id).evaluate(block, ms).catch(() => undefined);
    await sleep(300);
  }

  /** Closes what is still open (the end of a scenario). */
  async closeAll(): Promise<void> {
    for (const [id, page] of [...this.pages]) {
      this.pages.delete(id);
      await page.close({ runBeforeUnload: false }).catch(() => undefined);
    }
  }
}
