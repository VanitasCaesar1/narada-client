// Running scenarios: the environment of a run (where the server, the proxy and the runner are), the
// run of one scenario with its time limit, skip rules and failure report, and the stack probe that
// lets the Node tests skip when no server is up.

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { adminClientFromEnv, createProxyControl } from "./node-deps.ts";
import { Runner, RUNNER_PORT } from "./runner.ts";
import type { HostController, Need, Scenario, ScenarioEnv, SeedFile } from "./context.ts";
import { ScenarioContext } from "./context.ts";

export const SERVER_URL = process.env["NARADA_URL"] ?? "http://localhost:4000";
export const PROXY_URL = process.env["PROXY_URL"] ?? "http://localhost:4100";
export const CONTROL_URL = process.env["PROXY_CONTROL_URL"] ?? "http://localhost:4101";

/** Where the stack is, and whether it answers. */
export interface StackStatus {
  ok: boolean;
  /** What is missing, in one sentence for a skip message. */
  reason: string;
}

async function answers(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
    return response.ok;
  } catch {
    return false;
  }
}

/** Whether the server, the proxy and the admin key are there. */
export async function probeStack(): Promise<StackStatus> {
  const missing: string[] = [];
  if (!(await answers(`${SERVER_URL}/health`))) missing.push(`the server is not answering at ${SERVER_URL}`);
  if (!(await answers(`${CONTROL_URL}/health`))) missing.push(`the test proxy is not answering at ${CONTROL_URL}`);
  const key = process.env["NARADA_ADMIN_KEY"];
  if (key === undefined || key === "") missing.push("NARADA_ADMIN_KEY is not set");
  return missing.length === 0 ? { ok: true, reason: "" } : { ok: false, reason: missing.join("; ") };
}

export function readSeed(): SeedFile | undefined {
  const file = fileURLToPath(new URL("../../../tools/server/.seed.json", import.meta.url));
  try {
    return JSON.parse(readFileSync(file, "utf8")) as SeedFile;
  } catch {
    return undefined;
  }
}

export interface EnvOptions {
  runnerPort?: number;
  hostIds: string[];
  tabs: boolean;
  controller?: HostController;
}

/** Starts the runner and builds the environment of a run. `close` stops the runner. */
export async function startEnv(options: EnvOptions): Promise<{ env: ScenarioEnv; close(): Promise<void> }> {
  const admin = adminClientFromEnv();
  const runner = await Runner.start({
    port: options.runnerPort ?? Number(process.env["RUNNER_PORT"] ?? RUNNER_PORT),
    mint: (subject) => admin.mintToken(subject),
    log: (line) => {
      console.log(line);
    },
  });
  const env: ScenarioEnv = {
    runner,
    proxy: createProxyControl(CONTROL_URL),
    admin,
    serverUrl: SERVER_URL,
    prefix: `scn-${randomBytes(4).toString("hex")}-`,
    hostIds: options.hostIds,
    tabs: options.tabs,
    seed: () => {
      const seed = readSeed();
      if (seed === undefined) throw new Error("tools/server/.seed.json is missing: run `node tools/server/seed.ts` first");
      return seed;
    },
    ...(options.controller === undefined ? {} : { controller: options.controller }),
  };
  return { env, close: () => runner.close() };
}

export interface ScenarioResult {
  name: string;
  status: "passed" | "failed" | "skipped";
  durationMs: number;
  /** For `skipped`: why. For `failed`: the error. */
  message?: string;
}

/** Why `scenario` cannot run on this host, or undefined when it can. */
export function skipReason(scenario: Scenario, env: ScenarioEnv): string | undefined {
  const lacking = (need: Need): boolean => {
    if (need === "tabs") return !env.tabs;
    // `restart`: the host restarts itself, or the controller can reload it. The first host says which.
    const host = env.runner.host(env.hostIds[0] ?? "a");
    return host === undefined ? false : !host.info.capabilities.selfRestart && env.controller?.restart === undefined;
  };
  const missing = scenario.needs.filter(lacking);
  return missing.length === 0 ? undefined : `this host has no ${missing.join(" and no ")}`;
}

/**
 * Runs one scenario: its steps, then the cleanup. A failure is a result, not a throw; it carries
 * the scenario's own log and, for every host that is still there, the host's log (what the client saw).
 */
export async function runScenario(scenario: Scenario, env: ScenarioEnv): Promise<ScenarioResult> {
  const reason = skipReason(scenario, env);
  const began = Date.now();
  if (reason !== undefined) {
    console.log(`[${scenario.name}] skipped: ${reason}`);
    return { name: scenario.name, status: "skipped", durationMs: 0, message: reason };
  }
  const t = new ScenarioContext(scenario.name, env);
  t.log(`start: ${scenario.title}`);
  let failure: Error | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      scenario.run(t),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`the scenario did not finish in ${scenario.timeoutMs} ms`));
        }, scenario.timeoutMs);
      }),
    ]);
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
  }
  if (failure !== undefined) {
    t.log(`FAILED: ${failure.message}`);
    await printHostLogs(t, env);
  }
  await t.finish();
  const durationMs = Date.now() - began;
  t.log(failure === undefined ? `passed in ${(durationMs / 1000).toFixed(1)} s` : `failed after ${(durationMs / 1000).toFixed(1)} s`);
  return {
    name: scenario.name,
    status: failure === undefined ? "passed" : "failed",
    durationMs,
    ...(failure === undefined ? {} : { message: failure.message }),
  };
}

async function printHostLogs(t: ScenarioContext, env: ScenarioEnv): Promise<void> {
  for (const id of env.runner.connected()) {
    try {
      const handle = await t.host(id);
      const lines = await handle.logs();
      console.log(`---- log of host ${id} (${lines.length} lines) ----\n${lines.join("\n")}\n---- end of the log of host ${id} ----`);
    } catch (error) {
      console.log(`(could not read the log of host ${id}: ${error instanceof Error ? error.message : String(error)})`);
    }
  }
}

/** One line per scenario, then the totals. */
export function formatReport(results: readonly ScenarioResult[]): string {
  const rows = results.map((r) => {
    const mark = r.status === "passed" ? "PASS" : r.status === "failed" ? "FAIL" : "SKIP";
    return `${mark}  ${r.name.padEnd(20)} ${(r.durationMs / 1000).toFixed(1).padStart(7)} s${r.message === undefined ? "" : `  ${r.message}`}`;
  });
  const count = (status: ScenarioResult["status"]): number => results.filter((r) => r.status === status).length;
  return [...rows, `${count("passed")} passed, ${count("failed")} failed, ${count("skipped")} skipped`].join("\n");
}
