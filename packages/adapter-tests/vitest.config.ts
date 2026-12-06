import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
  resolve: {
    alias: [{ find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") }],
  },
});
