// What the specs share: the stack check, two or more demo users in browser contexts of their own, and
// the few steps every flow repeats (sign in, start a chat, open it, send).

import { expect, test as base } from "@playwright/test";
import type { Browser, BrowserContext, Locator, Page, TestInfo } from "@playwright/test";

/** In CI a missing stack is a failure; elsewhere a spec skips with the reason. */
export const stackRequired = process.env["DEMO_E2E_REQUIRE_STACK"] === "1";

const BASE_URL = "http://localhost:4173";
const PROBES: readonly [string, string][] = [
  ["the Narada server", "http://localhost:4000/health"],
  ["the test proxy", "http://localhost:4101/health"],
];

async function answers(url: string): Promise<boolean> {
  try {
    return (await fetch(url, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    return false;
  }
}

/** Why the stack is not there, or undefined when it is. */
export async function stackProblem(): Promise<string | undefined> {
  const missing: string[] = [];
  for (const [what, url] of PROBES) if (!(await answers(url))) missing.push(`${what} is not answering at ${url}`);
  return missing.length === 0 ? undefined : missing.join("; ");
}

/** A name nobody used before: letters and digits only, so the host keeps it as it is (lowercase). */
export function uniqueName(label: string): string {
  return `${label}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export interface Person {
  label: string;
  name: string;
  context: BrowserContext;
  page: Page;
}

export interface People {
  /** Opens a browser context of its own and signs a new user in at the demo host. */
  signIn(label: string): Promise<Person>;
}

async function open(browser: Browser, label: string, made: Person[]): Promise<Person> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  // Playwright traces this context too (`trace: retain-on-failure` covers every context a test opens)
  // and keeps one trace per context when the test fails, so it is not started here.
  const page = await context.newPage();
  page.on("console", (message) => console.log(`[${label}] ${message.type()}: ${message.text()}`));
  page.on("pageerror", (error) => console.log(`[${label}] page error: ${error.message}`));
  page.on("requestfailed", (request) => console.log(`[${label}] request failed: ${request.method()} ${request.url()} ${request.failure()?.errorText ?? ""}`));
  const name = uniqueName(label);
  const person: Person = { label, name, context, page };
  made.push(person);
  return person;
}

/**
 * Whether this browser keeps a Blob, a File and a file chosen the way the flows choose one in
 * IndexedDB, which is where a send with an attachment keeps its files. A failed run says it, so a
 * browser that cannot is told apart from a bug of the app.
 */
async function storageProbe(page: Page): Promise<string> {
  try {
    await page.evaluate(() => {
      const input = document.createElement("input");
      input.type = "file";
      input.id = "e2e-probe";
      document.body.append(input);
    });
    await page.locator("#e2e-probe").setInputFiles({ name: "probe.png", mimeType: "image/png", buffer: Buffer.from("probe") });
    const lines = await page.evaluate(async () => {
      const attempt = (value: unknown): Promise<string> =>
        new Promise((resolve) => {
          const opening = indexedDB.open(`e2e-probe-${Math.random().toString(36).slice(2)}`);
          opening.onupgradeneeded = () => opening.result.createObjectStore("s");
          opening.onerror = () => resolve(`could not open: ${opening.error?.name}: ${opening.error?.message}`);
          opening.onsuccess = () => {
            const db = opening.result;
            const tx = db.transaction("s", "readwrite");
            tx.oncomplete = () => {
              db.close();
              resolve("stored");
            };
            tx.onabort = () => resolve(`${tx.error?.name}: ${tx.error?.message}`);
            try {
              tx.objectStore("s").put({ kept: value }, "k");
            } catch (error) {
              resolve(`put threw ${(error as Error).name}: ${(error as Error).message}`);
            }
          };
        });
      const bytes = new Uint8Array([1, 2, 3]);
      const transfer = new DataTransfer();
      transfer.items.add(new File([bytes], "transfer.png", { type: "image/png" }));
      const chosen = (document.getElementById("e2e-probe") as HTMLInputElement).files?.[0];
      return [
        `a Blob: ${await attempt(new Blob([bytes]))}`,
        `a File: ${await attempt(new File([bytes], "file.png", { type: "image/png" }))}`,
        `a File from a DataTransfer: ${await attempt(transfer.files[0])}`,
        `a file chosen with setInputFiles: ${chosen === undefined ? "none arrived" : await attempt(chosen)}`,
      ];
    });
    return lines.join("\n");
  } catch (error) {
    return `the probe could not run: ${String(error)}`;
  }
}

async function afterTest(made: Person[], testInfo: TestInfo): Promise<void> {
  const failed = testInfo.status !== testInfo.expectedStatus;
  for (const person of made) {
    if (failed) {
      const shot = testInfo.outputPath(`${person.label}.png`);
      await person.page.screenshot({ path: shot, fullPage: true }).then(
        () => testInfo.attach(`${person.label} at the end`, { path: shot, contentType: "image/png" }),
        () => undefined,
      );
      const probed = await storageProbe(person.page);
      console.log(`[${person.label}] IndexedDB keeps:\n${probed}`);
      await testInfo.attach(`${person.label} IndexedDB probe`, { body: probed, contentType: "text/plain" });
    }
    await person.context.close();
  }
}

export const test = base.extend<{ people: People }>({
  people: async ({ browser }, use, testInfo) => {
    const problem = await stackProblem();
    if (problem !== undefined) {
      if (stackRequired) throw new Error(`the stack is not up: ${problem}`);
      testInfo.skip(true, problem);
    }
    const made: Person[] = [];
    await use({
      async signIn(label) {
        const person = await open(browser, label, made);
        await signInAs(person);
        return person;
      },
    });
    await afterTest(made, testInfo);
  },
});

export { expect };

// ── Steps ──────────────────────────────────────────────────────────────────────────────────────

/** Signs the person in, opens the inspector and waits until the client is online (the room list then follows the server). */
async function signInAs(person: Person): Promise<void> {
  const { page, name } = person;
  // ?log=info: the client's own log goes to the console, which the fixture prints.
  await page.goto("/?log=info");
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText(/Signed in as/)).toContainText(name);
  await page.getByRole("button", { name: "Inspector" }).click();
  await expect(page.locator('[data-connection="online"]')).toBeVisible({ timeout: 45_000 });
}

/** Asks the demo host for a chat with `others` through the New chat dialog. */
export async function startChat(person: Person, others: string[], groupName?: string): Promise<void> {
  const { page } = person;
  await page.getByRole("button", { name: "New chat" }).click();
  const dialog = page.getByRole("dialog", { name: "New chat" });
  await dialog.getByLabel("Who? Names, separated by commas").fill(others.join(", "));
  if (groupName !== undefined) await dialog.getByLabel("Group name (optional)").fill(groupName);
  await dialog.getByRole("button", { name: "Start chat" }).click();
  await expect(dialog).toBeHidden();
}

/** The inbox row of the chat with this title. */
export function inboxRow(person: Person, title: string | RegExp): Locator {
  return person.page.getByRole("button", { name: title });
}

/** Opens the chat from the inbox and waits for its composer. */
export async function openChat(person: Person, title: string): Promise<void> {
  await inboxRow(person, title).click();
  await expect(composer(person)).toBeVisible();
}

export function composer(person: Person): Locator {
  return person.page.getByRole("textbox", { name: "Message", exact: true });
}

/** Sends `text` the way a person does: type, press Enter. */
export async function send(person: Person, text: string): Promise<void> {
  await composer(person).fill(text);
  await composer(person).press("Enter");
}

/** The message in the open room whose text has `text`. */
export function message(person: Person, text: string | RegExp): Locator {
  return person.page.getByRole("list", { name: "Messages" }).getByRole("listitem").filter({ hasText: text });
}

/** Opens the actions sheet of a message. */
export async function openActions(person: Person, item: Locator): Promise<Locator> {
  await item.getByRole("button", { name: "Message actions" }).click();
  const sheet = person.page.getByRole("dialog", { name: "Message actions" });
  await expect(sheet).toBeVisible();
  return sheet;
}

export async function backToChats(person: Person): Promise<void> {
  await person.page.getByRole("button", { name: "Back to chats" }).click();
  await expect(person.page.getByRole("heading", { name: "Chats" })).toBeVisible();
}

/** A text no other run or test uses, so a message is found by its own words. */
export function words(label: string): string {
  return `${label} ${Math.random().toString(36).slice(2, 8)}`;
}
