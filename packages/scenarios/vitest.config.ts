import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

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
  resolve: {
    alias: [
      { find: "@narada/protocol", replacement: src("../protocol/src/index.ts") },
      { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
      { find: "@narada/core/testing", replacement: src("../core/src/testing.ts") },
      { find: "@narada/core", replacement: src("../core/src/index.ts") },
      { find: "@narada/adapter-tests/vitest", replacement: src("../adapter-tests/src/vitest.ts") },
      { find: "@narada/adapter-tests/plain", replacement: src("../adapter-tests/src/plain.ts") },
      { find: "@narada/adapter-tests", replacement: src("../adapter-tests/src/index.ts") },
      { find: "@narada/web", replacement: src("../web/src/index.ts") },
    ],
  },
});
