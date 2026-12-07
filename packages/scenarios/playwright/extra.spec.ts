import { test } from "@playwright/test";
import { EXTRAS } from "../src/extra/index.ts";
import { scenarioTest, scenarioTitle } from "./scenarios.ts";

// The scenarios beyond the nine checks, including the hidden leader (a hidden tab, then a frozen one).
test.describe("the extra scenarios", () => {
  for (const scenario of EXTRAS) test(scenarioTitle(scenario), scenarioTest(scenario));
});
