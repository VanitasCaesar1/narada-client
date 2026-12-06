import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { RuntimeAdapter } from "@narada/core/adapter";
import { bridge } from "../src/bridge.ts";
import type { BridgeSocket } from "../src/bridge.ts";
import { HostHandle, ScenarioContext } from "../src/context.ts";
import type { HostController, Scenario, ScenarioEnv } from "../src/context.ts";
import { FAKE_SERVER_URL, FakeNaradaServer, RefusingSocket, fakeJwt } from "../src/fake-server.ts";
import { Host } from "../src/host.ts";
import { nodeAdapter } from "../src/node-host.ts";
import type { HostCapabilities } from "../src/protocol.ts";
import { Runner } from "../src/runner.ts";
import { formatReport, runScenario, skipReason } from "../src/run.ts";
import type { ScenarioResult } from "../src/run.ts";

const mint = (subject: string): Promise<{ token: string }> => Promise.resolve({ token: `token-for-${subject}` }) as never;

let runner: Runner;
const open: { close(): void }[] = [];

beforeEach(async () => {
  runner = await Runner.start({ port: 0, mint: mint as never });
});

afterEach(async () => {
  for (const socket of open.splice(0)) socket.close();
  await runner.close();
});

let users = 0;
/** A host with a real client over the fake server, connected to the runner like a page would be. */
async function connectHost(id: string, capabilities: HostCapabilities = { tabs: false, selfRestart: true }): Promise<{ host: Host; socket: WebSocket }> {
  const user = `user${(users += 1)}`;
  const server = new FakeNaradaServer(user);
  const host = new Host({
    id,
    kind: "unit",
    serverUrl: FAKE_SERVER_URL,
    tokenUrl: runner.httpUrl,
    newAdapter: () => ({ ...nodeAdapter(), fetch: server.fetch, WebSocket: RefusingSocket as unknown as RuntimeAdapter["WebSocket"] }),
    capabilities,
    fetch: () => Promise.resolve(new Response(JSON.stringify({ token: fakeJwt(user) }), { status: 200 })),
  });
  const socket = new WebSocket(runner.hostUrl);
  open.push(socket);
  await bridge(socket as unknown as BridgeSocket, host, { kind: "unit", capabilities });
  return { host, socket };
}

function env(overrides: Partial<ScenarioEnv> = {}): ScenarioEnv {
  return {
    runner,
    proxy: { clear: () => Promise.resolve(), stats: () => Promise.resolve({ upgrades: 0 }) } as never,
    admin: {} as never,
    serverUrl: FAKE_SERVER_URL,
    prefix: "scn-00000000-",
    hostIds: ["a"],
    tabs: false,
    ...overrides,
  };
}

describe("the runner", () => {
  it("serves the token route and a health check", async () => {
    expect(await (await fetch(`${runner.httpUrl}/health`)).json()).toEqual({ ok: true });
    const answer = await fetch(`${runner.httpUrl}/token?subject=user1`);
    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({ token: "token-for-user1" });
    expect((await fetch(`${runner.httpUrl}/nothing`)).status).toBe(404);
  });

  it("registers a host by its hello and drives it step by step", async () => {
    await connectHost("a");
    const conn = await runner.waitForHost("a", 2000);
    expect(conn.info).toEqual({ id: "a", kind: "unit", capabilities: { tabs: false, selfRestart: true } });
    expect(runner.connected()).toEqual(["a"]);
    await conn.request("unit", "create", { user: "user1" });
    await expect(conn.request("unit", "create", { user: "user1" })).rejects.toThrow("host a, create: a client exists already");
    expect(await conn.request("unit", "logs", {})).toEqual(expect.arrayContaining([expect.stringContaining("created a client")]));
    await conn.request("unit", "close", {});
  });

  it("answers a step that the host never answers with a timeout that names the step", async () => {
    const { socket } = await connectHost("a");
    const conn = await runner.waitForHost("a", 2000);
    socket.onmessage = null; // the host stops answering
    await expect(conn.request("unit", "logs", {}, 80)).rejects.toThrow(/host a did not answer step \d+ \(logs\) in 80 ms/);
  });

  it("fails the pending step when the host disconnects", async () => {
    const { socket } = await connectHost("a");
    const conn = await runner.waitForHost("a", 2000);
    socket.onmessage = null;
    const pending = conn.request("unit", "logs", {}, 5000);
    socket.close();
    await expect(pending).rejects.toThrow(/host a disconnected during step \d+ \(logs\)/);
    await expect(conn.request("unit", "logs", {})).rejects.toThrow("host a is not connected");
  });

  it("says which hosts are connected when the one it waits for does not come", async () => {
    await connectHost("a");
    await runner.waitForHost("a", 2000);
    await expect(runner.waitForHost("b", 100)).rejects.toThrow('host "b" did not connect to the runner within 100 ms (connected: a)');
  });

  it("replaces a host that connects again under the same id", async () => {
    await connectHost("a");
    const first = await runner.waitForHost("a", 2000);
    await connectHost("a");
    const second = await runner.waitForHost("a", 2000, first);
    expect(second).not.toBe(first);
    await vi.waitFor(() => expect(first.closed).toBe(true));
    expect(runner.connected()).toEqual(["a"]);
  });
});

describe("a host handle", () => {
  it("restarts itself when the host can, and keeps the network off across the restart", async () => {
    await connectHost("a");
    const t = new ScenarioContext("unit", env());
    const handle = await t.host("a");
    await handle.create("user1");
    await handle.start();
    await handle.network(false);
    await handle.restart();
    await handle.start();
    const logs = await handle.logs();
    expect(logs.filter((line) => line.includes("network")).length).toBeGreaterThan(1);
    await handle.network(true);
    await handle.close();
  });

  it("restarts through the controller when the host cannot, then creates the client again", async () => {
    await connectHost("a", { tabs: false, selfRestart: false });
    const reloads: string[] = [];
    const controller: HostController = {
      restart: async (id) => {
        reloads.push(id);
        await connectHost(id, { tabs: false, selfRestart: false }); // the reloaded page says hello again
      },
    };
    const t = new ScenarioContext("unit", env({ controller }));
    const handle: HostHandle = await t.host("a");
    await handle.create("user1");
    await handle.start();
    await handle.restart();
    expect(reloads).toEqual(["a"]);
    // The new page has a client again: a second create would be refused.
    await expect(handle.create("user1")).rejects.toThrow("a client exists already");
    await handle.close();
  });

  it("cannot restart without a controller when the host cannot restart itself", async () => {
    await connectHost("a", { tabs: false, selfRestart: false });
    const t = new ScenarioContext("unit", env());
    const handle = await t.host("a");
    await handle.create("user1");
    await expect(handle.restart()).rejects.toThrow("cannot restart: no controller");
    await handle.close();
  });
});

describe("crashTab", () => {
  /** A driver like the browser one: its methods keep state in `this`, so they must be called on it. */
  class Driver implements HostController {
    readonly calls: string[] = [];
    private readonly name = "driver";
    close(id: string): Promise<void> {
      this.calls.push(`${this.name}: close ${id}`);
      return Promise.resolve();
    }
    crash(id: string): Promise<void> {
      this.calls.push(`${this.name}: crash ${id}`);
      return Promise.resolve();
    }
  }

  it("crashes through a controller whose crash needs its own `this`", async () => {
    const driver = new Driver();
    const t = new ScenarioContext("unit", env({ controller: driver }));
    await t.crashTab("b");
    expect(driver.calls).toEqual(["driver: crash b"]);
  });

  it("closes where the controller has no crash, and refuses a controller that cannot close", async () => {
    const closed: string[] = [];
    const closing = new ScenarioContext("unit", env({ controller: { close: (id) => (closed.push(id), Promise.resolve()) } }));
    await closing.crashTab("b");
    expect(closed).toEqual(["b"]);
    await expect(new ScenarioContext("unit", env({ controller: {} })).crashTab("b")).rejects.toThrow("a controller that can close a tab");
    await expect(new ScenarioContext("unit", env()).crashTab("b")).rejects.toThrow("a controller that can close a tab");
  });
});

describe("running a scenario", () => {
  const scenario = (run: Scenario["run"], over: Partial<Scenario> = {}): Scenario => ({ name: "unit", title: "A unit scenario", needs: [], timeoutMs: 2000, run, ...over });

  it("passes a scenario that drives a host", async () => {
    await connectHost("a");
    const result = await runScenario(
      scenario(async (t) => {
        const a = await t.host("a");
        await a.create("user1");
        await a.start();
        const connection = await a.read<{ state: string }>("connection");
        t.expect(typeof connection.state === "string", "the connection has a state");
      }),
      env(),
    );
    expect(result).toMatchObject({ name: "unit", status: "passed" });
  });

  it("makes a failure a result with the message, and cleans up the host's client", async () => {
    const { host } = await connectHost("a");
    const result = await runScenario(
      scenario(async (t) => {
        const a = await t.host("a");
        await a.create("user1");
        t.expectEqual([1, 2], [1, 3], "the list");
      }),
      env(),
    );
    expect(result.status).toBe("failed");
    expect(result.message).toBe("expected the list to be [1,3] but it is [1,2]");
    // finish() closed the client: a new create works.
    expect((await host.handle({ step: 900, scenario: "unit", action: "create", args: { user: "user2" } })).ok).toBe(true);
    await host.handle({ step: 901, scenario: "unit", action: "close", args: {} });
  });

  it("fails a scenario that runs past its time", async () => {
    const result = await runScenario(scenario(() => new Promise(() => undefined), { timeoutMs: 60 }), env());
    expect(result).toMatchObject({ status: "failed", message: "the scenario did not finish in 60 ms" });
  });

  it("skips a scenario that needs tabs on a host with one tab, and says why", async () => {
    const result = await runScenario(scenario(() => Promise.reject(new Error("must not run")), { needs: ["tabs"] }), env());
    expect(result).toEqual({ name: "unit", status: "skipped", durationMs: 0, message: "this host has no tabs" });
  });

  it("skips a scenario that needs a restart when the host cannot restart and nothing can reload it", async () => {
    await connectHost("a", { tabs: false, selfRestart: false });
    await runner.waitForHost("a", 2000);
    const restarting = scenario(() => Promise.resolve(), { needs: ["restart"] });
    expect(skipReason(restarting, env())).toBe("this host has no restart");
    expect(skipReason(restarting, env({ controller: { restart: () => Promise.resolve() } }))).toBeUndefined();
  });
});

describe("formatReport", () => {
  it("prints a line per scenario and the totals", () => {
    const results: ScenarioResult[] = [
      { name: "offline-send", status: "passed", durationMs: 1500 },
      { name: "large-gap", status: "failed", durationMs: 2500, message: "expected something" },
      { name: "leader-handoff", status: "skipped", durationMs: 0, message: "this host has no tabs" },
    ];
    const report = formatReport(results).split("\n");
    expect(report[0]).toMatch(/^PASS {2}offline-send +1\.5 s$/);
    expect(report[1]).toMatch(/^FAIL {2}large-gap +2\.5 s {2}expected something$/);
    expect(report[2]).toMatch(/^SKIP {2}leader-handoff +0\.0 s {2}this host has no tabs$/);
    expect(report[3]).toBe("1 passed, 1 failed, 1 skipped");
  });
});
