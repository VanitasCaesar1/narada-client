// One scenario in a browser: the runner on port 7357, a page per host, the scenario, and the cleanup.

import type { BrowserContext } from "@playwright/test";
import type { Scenario } from "../src/context.ts";
import { probeStack, runScenario, startEnv } from "../src/run.ts";
import type { ScenarioResult } from "../src/run.ts";
import { PageController } from "./controller.ts";

/** In CI a missing stack is a failure; elsewhere a spec skips with the reason. */
export const stackRequired = process.env["SCENARIOS_REQUIRE_STACK"] === "1";

/** Why the stack is not there, or undefined when it is. */
export async function stackProblem(): Promise<string | undefined> {
  const status = await probeStack();
  return status.ok ? undefined : status.reason;
}

/**
 * Runs `scenario` on pages of `context`. A scenario that needs tabs gets three (`a`, `b`, `c`: the
 * handoff check uses all of them); the others get one. The pages stay empty until the scenario
 * says `create`.
 */
export async function runInBrowser(scenario: Scenario, context: BrowserContext, browserName: string): Promise<ScenarioResult> {
  const ids = scenario.needs.includes("tabs") ? ["a", "b", "c"] : ["a"];
  const controller = new PageController(context, browserName);
  const started = await startEnv({ hostIds: ids, tabs: true, controller });
  try {
    controller.attach(started.env.runner);
    for (const id of ids) await controller.open(id);
    return await runScenario(scenario, started.env);
  } finally {
    await controller.closeAll();
    await started.close();
  }
}
