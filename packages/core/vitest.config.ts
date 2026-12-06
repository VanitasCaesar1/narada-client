import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
  resolve: {
    // Tests run against the sources of the sibling packages, so they need no build first.
    alias: [
      { find: "@narada/protocol", replacement: src("../protocol/src/index.ts") },
      { find: "@narada/core/adapter", replacement: src("./src/adapter-api.ts") },
      { find: "@narada/adapter-tests/vitest", replacement: src("../adapter-tests/src/vitest.ts") },
      { find: "@narada/adapter-tests/plain", replacement: src("../adapter-tests/src/plain.ts") },
      { find: "@narada/adapter-tests", replacement: src("../adapter-tests/src/index.ts") },
    ],
  },
});
