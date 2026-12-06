// The host page on its own, with no server and no proxy: it loads, says hello to a runner, answers
// steps, goes offline and online on command, and starts again after a reload. If a scenario fails
// in a browser and this passes, the page and the protocol are not what is wrong.

import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { FAKE_SERVER_URL, FakeNaradaServer, fakeJwt } from "../src/fake-server.ts";
import { Runner } from "../src/runner.ts";

test.describe("the host page", () => {
  let runner: Runner;

  test.beforeEach(async () => {
    runner = await Runner.start({ port: 0, mint: (subject) => Promise.resolve({ token: fakeJwt(subject) }) as never });
  });

  test.afterEach(async () => {
    await runner.close();
  });

  const url = (id: string): string => `/?id=${id}&runner=${encodeURIComponent(runner.hostUrl.replace("127.0.0.1", "localhost"))}&token=${encodeURIComponent(runner.httpUrl)}&server=http://localhost:1`;

  test("says hello with its id, its kind and what it can do", async ({ page }) => {
    await page.goto(url("a"));
    const host = await runner.waitForHost("a", 15_000);
    expect(host.info).toEqual({ id: "a", kind: "browser", capabilities: { tabs: true, selfRestart: false } });
  });

  test("answers steps: create, read, network and logs", async ({ page }) => {
    await page.goto(url("a"));
    const host = await runner.waitForHost("a", 15_000);
    await host.request("host-page", "create", { user: "user1" });
    await expect(host.request("host-page", "create", { user: "user1" })).rejects.toThrow("a client exists already");
    const connection = (await host.request("host-page", "read", { query: "connection" })) as { state: string };
    expect(typeof connection.state).toBe("string");
    await host.request("host-page", "network", { online: false });
    await host.request("host-page", "network", { online: true });
    const lines = (await host.request("host-page", "logs", {})) as string[];
    expect(lines.some((line) => line.includes("created a client for user1"))).toBe(true);
    await host.request("host-page", "close", {});
  });

  test("starts again after a reload, with no client", async ({ page }) => {
    await page.goto(url("a"));
    const before = await runner.waitForHost("a", 15_000);
    await before.request("host-page", "create", { user: "user1" });
    await page.reload();
    const after = await runner.waitForHost("a", 15_000, before);
    expect(after).not.toBe(before);
    await after.request("host-page", "create", { user: "user1" });
    await after.request("host-page", "close", {});
  });

  test("two pages of one context are two hosts of one runner", async ({ context }) => {
    const pageA = await context.newPage();
    const pageB = await context.newPage();
    await pageA.goto(url("a"));
    await pageB.goto(url("b"));
    await runner.waitForHost("a", 15_000);
    await runner.waitForHost("b", 15_000);
    expect(runner.connected().sort()).toEqual(["a", "b"]);
  });

  /** Answers the few routes of the fake server for the page, with the CORS headers a cross-origin page needs. */
  async function fakeServer(page: Page, user: string): Promise<void> {
    const server = new FakeNaradaServer(user);
    await page.route(`${FAKE_SERVER_URL}/**`, async (route) => {
      const request = route.request();
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, PUT, PATCH, DELETE",
        "access-control-allow-headers": request.headers()["access-control-request-headers"] ?? "authorization, content-type",
      };
      if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers: cors });
      const answer = await server.fetch(request.url(), { method: request.method() });
      return route.fulfill({ status: answer.status, headers: { ...cors, "content-type": "application/json" }, body: await answer.text() });
    });
    // The socket is never opened: the client stays offline and its sends wait in the outbox.
    await page.routeWebSocket(/chat\.example\.com/, (ws) => {
      void ws.close();
    });
  }

  test("keeps a queued send in IndexedDB across a reload", async ({ page }) => {
    const user = "user1";
    const open = `/?id=a&runner=${encodeURIComponent(runner.hostUrl.replace("127.0.0.1", "localhost"))}&token=${encodeURIComponent(runner.httpUrl)}&server=${encodeURIComponent(FAKE_SERVER_URL)}`;
    await fakeServer(page, user);
    await page.goto(open);
    const before = await runner.waitForHost("a", 15_000);
    await before.request("host-page", "create", { user });
    await before.request("host-page", "start", {});
    const { key } = (await before.request("host-page", "send", { room: "room1", text: "message1" })) as { key: string };
    expect(key).toMatch(/^c:/);
    await before.request("host-page", "waitFor", { query: "outbox", until: "outbox_has", params: { kind: "send", status: "queued" }, timeoutMs: 10_000 });

    await page.reload();
    const after = await runner.waitForHost("a", 15_000, before);
    await after.request("host-page", "create", { user });
    await after.request("host-page", "start", {});
    const outbox = (await after.request("host-page", "read", { query: "outbox" })) as { kind: string }[];
    expect(outbox.map((entry) => entry.kind)).toEqual(["send"]);
    await after.request("host-page", "waitFor", { query: "message", args: { room: "room1", key }, until: "message_status_is", params: { status: "pending" }, timeoutMs: 10_000 });
    await after.request("host-page", "close", {});
  });
});
