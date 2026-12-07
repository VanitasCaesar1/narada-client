import { defineConfig, devices } from "@playwright/test";

// The demo's flows in real browsers (design Goal 9, "The demo runs end to end"): Chromium, Firefox and
// WebKit, one Playwright project each. Two demo users are two browser contexts. Playwright starts the
// demo host (7360) and builds and serves the app (`vite preview` on 4173, the origin the server lets
// through, which forwards /api to the host). The server and the test proxy are started by CI before.
//
//   NARADA_HS256_SECRET=<secret> NARADA_ADMIN_KEY=<key> pnpm --filter @narada/demo-web exec playwright test --project=chromium
//
// The specs need the stack (server on 4000, test proxy on 4100 with its control API on 4101) and skip with
// the reason when it is not there, unless DEMO_E2E_REQUIRE_STACK=1 (CI), which makes a missing stack a failure.
const ci = process.env["CI"] !== undefined;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.spec.ts",
  outputDir: "./test-results",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: ci,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: ci ? [["list"], ["html", { open: "never", outputFolder: "./playwright-report" }]] : "list",
  use: {
    baseURL: "http://localhost:4173",
    trace: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: [
    {
      // Reads NARADA_HS256_SECRET and NARADA_ADMIN_KEY from the environment and says so when they are missing.
      command: "pnpm --filter @narada/demo-host start",
      url: "http://127.0.0.1:7360/health",
      reuseExistingServer: !ci,
      timeout: 60_000,
      stdout: "pipe",
      stderr: "pipe",
    },
    {
      command: "pnpm exec vite build && pnpm exec vite preview",
      url: "http://localhost:4173/",
      reuseExistingServer: !ci,
      timeout: 120_000,
      stdout: "pipe",
      stderr: "pipe",
    },
  ],
});
