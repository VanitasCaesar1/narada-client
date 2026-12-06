import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// Runs against the real server, the proxy on 4100/4101 and the token server on 7357, all started by
// the `integration` job of CI. One file at a time: the tests share
// the proxy's rules.
export default defineConfig({
  test: {
    include: ["test/**/*.integration.test.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
  resolve: {
    alias: [
      { find: "@narada/protocol", replacement: src("../protocol/src/index.ts") },
      { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
      { find: "@narada/adapter-tests/vitest", replacement: src("../adapter-tests/src/vitest.ts") },
      { find: "@narada/adapter-tests/plain", replacement: src("../adapter-tests/src/plain.ts") },
      { find: "@narada/adapter-tests", replacement: src("../adapter-tests/src/index.ts") },
      { find: "@narada/web", replacement: src("../web/src/index.ts") },
    ],
  },
});
