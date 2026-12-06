import { defineConfig, devices } from "@playwright/test";

// The scenarios in real browsers (design, Testing → "Hosts"): Chromium, Firefox and WebKit, one
// Playwright project each. A scenario holds the proxy's rules and the runner's port (7357) while it
// runs, so there is exactly one worker and no parallelism. The host page is built and served by
// `vite preview` on port 4173, the origin the server lets through.
//
//   pnpm --filter @narada/scenarios exec playwright test --project=chromium
//
// The scenario specs need the stack (server, proxy, seed) and skip with the reason when it is not
// there, unless SCENARIOS_REQUIRE_STACK=1 (CI), which makes a missing stack a failure.
const ci = process.env["CI"] !== undefined;

export default defineConfig({
  testDir: "./playwright",
  testMatch: "**/*.spec.ts",
  outputDir: "./test-results",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: ci,
  // The longest scenario has a 360 s limit of its own; each test sets its own timeout from it.
  timeout: 120_000,
  reporter: ci ? [["list"], ["html", { open: "never", outputFolder: "./playwright-report" }]] : "list",
  use: {
    baseURL: "http://localhost:4173",
    // The traces hold every page of the scenario's context: the host page, its console and its network.
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    command: "pnpm exec vite build && pnpm exec vite preview",
    url: "http://localhost:4173/",
    reuseExistingServer: !ci,
    timeout: 120_000,
    stdout: "pipe",
    stderr: "pipe",
  },
});
