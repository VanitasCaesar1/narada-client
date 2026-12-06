import { test } from "@playwright/test";
import { CHECKS } from "../src/checks/index.ts";
import { scenarioTest, scenarioTitle } from "./scenarios.ts";

// The nine checks of Goal 1 in Chromium, Firefox and WebKit (one Playwright project each): real
// IndexedDB, real WebSocket, and for "Leader handoff" three tabs, one closed and one crashed.
test.describe("the nine checks", () => {
  for (const scenario of CHECKS) test(scenarioTitle(scenario), scenarioTest(scenario));
});
