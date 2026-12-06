import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  // The integration tests need the server and the running proxy (the `integration` job of CI).
  test: { include: ["test/**/*.test.ts"], exclude: ["test/**/*.integration.test.ts", "node_modules/**"] },
  resolve: {
    alias: [
      { find: "@narada/protocol", replacement: src("../protocol/src/index.ts") },
      { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
      { find: "@narada/adapter-tests/vitest", replacement: src("../adapter-tests/src/vitest.ts") },
      { find: "@narada/adapter-tests", replacement: src("../adapter-tests/src/index.ts") },
      { find: "@narada/web", replacement: src("../web/src/index.ts") },
    ],
  },
});
