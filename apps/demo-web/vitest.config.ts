import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// The packages as their sources, so `pnpm test` needs no build first (the packages' own tests do the same).
export default defineConfig({
  test: { include: ["test/**/*.test.{ts,tsx}"], environment: "jsdom", setupFiles: ["./test/setup.ts"] },
  resolve: {
    alias: [
      // The core's source imports the protocol package, which this app does not depend on itself.
      { find: "@narada/protocol", replacement: src("../../packages/protocol/src/index.ts") },
      { find: "@narada/core",replacement: src("../../packages/core/src/index.ts") },
      { find: "@narada/react", replacement: src("../../packages/react/src/index.ts") },
      { find: "@narada/ui-web", replacement: src("../../packages/ui-web/src/index.ts") },
    ],
  },
});
