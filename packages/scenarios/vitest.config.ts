import { defineConfig } from "vitest/config";
import { WORKSPACE_ALIASES } from "./aliases.ts";

// Two kinds of test run here. The unit tests of the runner, the host and the upgrade steps need
// no server. test/node.test.ts runs the scenarios against the real server and the test proxy (the
// `scenarios-node` job of CI); without a reachable stack it skips with a message, so a local
// `pnpm test` and the unit-test job stay green. The scenarios share the proxy's rules, so one file
// runs at a time.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**"],
    fileParallelism: false,
    testTimeout: 15_000,
    hookTimeout: 60_000,
  },
  resolve: { alias: WORKSPACE_ALIASES },
});
