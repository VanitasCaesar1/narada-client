// The scenarios in Node: the web adapter on fake-indexeddb and the `ws` package, against the real
// server and the test proxy (design, Testing → "Hosts"). It is the `scenarios-node` job of CI.
//
// Without a reachable stack every test is skipped, with the reason in the title, so a local
// `pnpm test` and the unit-test job stay green. CI sets SCENARIOS_REQUIRE_STACK=1: there a missing stack
// is a failure, never a skip.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startNodeHost } from "../src/node-host.ts";
import { CHECKS } from "../src/checks/index.ts";
import { EXTRAS } from "../src/extra/index.ts";
import { PROXY_URL, formatReport, probeStack, readSeed, runScenario, startEnv } from "../src/run.ts";
import type { ScenarioResult } from "../src/run.ts";
import type { ScenarioEnv } from "../src/context.ts";

const required = process.env["SCENARIOS_REQUIRE_STACK"] === "1";
const stack = await probeStack();
const run = stack.ok;

if (!run && required) {
  describe("the scenarios in Node", () => {
    it("need the stack", () => {
      expect.fail(`SCENARIOS_REQUIRE_STACK=1 and ${stack.reason}`);
    });
  });
}

describe.skipIf(!run)(run ? "the scenarios in Node" : `the scenarios in Node (skipped: ${stack.reason})`, () => {
  let env: ScenarioEnv;
  let stop: () => Promise<void>;
  let closeHost: () => Promise<void>;
  const results: ScenarioResult[] = [];

  beforeAll(async () => {
    const started = await startEnv({ hostIds: ["a"], tabs: false });
    env = started.env;
    stop = started.close;
    const node = await startNodeHost({ serverUrl: PROXY_URL, tokenUrl: env.runner.httpUrl, runnerUrl: env.runner.hostUrl });
    closeHost = node.close;
    await env.runner.waitForHost("a", 10_000);
  });

  afterAll(async () => {
    console.log(`\n${formatReport(results)}\n`);
    await closeHost();
    await stop();
  });

  const seeded = readSeed() !== undefined;
  for (const scenario of [...CHECKS, ...EXTRAS]) {
    // The cold start needs the 1,000-room seed; without it the scenario says so and fails in CI only.
    const skip = scenario.name === "cold-start-1000" && !seeded && !required;
    it.skipIf(skip)(`${scenario.title} (${scenario.name})`, { timeout: scenario.timeoutMs + 30_000 }, async (task) => {
      const result = await runScenario(scenario, env);
      results.push(result);
      // A scenario this host cannot run is a skip in the report, never a pass.
      if (result.status === "skipped") task.skip(result.message ?? "the scenario does not apply to this host");
      if (result.status === "failed") expect.fail(result.message ?? "the scenario failed");
    });
  }
});
