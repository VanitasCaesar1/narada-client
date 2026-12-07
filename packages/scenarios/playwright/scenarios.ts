// The body of one scenario test, shared by checks.spec.ts and extra.spec.ts (each spec file calls
// `test(...)` itself, so the reports name the spec).

import { test } from "@playwright/test";
import type { BrowserContext, TestInfo } from "@playwright/test";
import type { Scenario } from "../src/context.ts";
import { readSeed } from "../src/run.ts";
import { runInBrowser, stackProblem, stackRequired } from "./session.ts";

export const scenarioTitle = (scenario: Scenario): string => `${scenario.title} (${scenario.name})`;

/**
 * The test body of `scenario`. The scenarios share the proxy's rules and the runner's port, so they
 * run one at a time: playwright.config.ts has one worker (and no `serial` mode, which would skip the
 * rest of the file after a failure).
 */
export function scenarioTest(scenario: Scenario): (fixtures: { context: BrowserContext; browserName: string }, testInfo: TestInfo) => Promise<void> {
  return async ({ context, browserName }, testInfo) => {
    test.setTimeout(scenario.timeoutMs + 120_000);
    const problem = await stackProblem();
    if (problem !== undefined) {
      if (stackRequired) throw new Error(`SCENARIOS_REQUIRE_STACK=1 and ${problem}`);
      test.skip(true, problem);
    }
    // The cold start needs the 1,000-room seed; without it the scenario says so and fails in CI only.
    if (scenario.name === "cold-start-1000" && readSeed() === undefined) {
      if (stackRequired) throw new Error("tools/server/.seed.json is missing: run `node tools/server/seed.ts` first");
      test.skip(true, "tools/server/.seed.json is missing");
    }
    const result = await runInBrowser(scenario, context, browserName);
    testInfo.annotations.push({ type: "duration", description: `${(result.durationMs / 1000).toFixed(1)} s in ${browserName}` });
    // Every host of the web run supports what a scenario can need, so a skip here is a bug of the run.
    if (result.status === "skipped") throw new Error(`the scenario was skipped in a browser: ${result.message ?? "no reason given"}`);
    if (result.status === "failed") throw new Error(result.message ?? "the scenario failed");
  };
}
