import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: { include: ["test/**/*.test.{ts,tsx}"], environment: "jsdom", setupFiles: ["./test/setup.ts"] },
  resolve: {
    alias: [
      { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
      { find: "@narada/core", replacement: src("../core/src/index.ts") },
      { find: "@narada/react", replacement: src("../react/src/index.ts") },
      { find: "@narada/ui-shared", replacement: src("../ui-shared/src/index.ts") },
    ],
  },
});
