import { fileURLToPath } from "node:url";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

/**
 * The workspace packages as their sources, for Vitest and for the Vite build of the browser host:
 * neither needs `pnpm build` first, and the host page runs the code as it is in the tree. The
 * longer names come first, so `@narada/core/adapter` does not match `@narada/core`.
 */
export const WORKSPACE_ALIASES = [
  { find: "@narada/protocol", replacement: src("../protocol/src/index.ts") },
  { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
  { find: "@narada/core/testing", replacement: src("../core/src/testing.ts") },
  { find: "@narada/core", replacement: src("../core/src/index.ts") },
  { find: "@narada/adapter-tests/vitest", replacement: src("../adapter-tests/src/vitest.ts") },
  { find: "@narada/adapter-tests/plain", replacement: src("../adapter-tests/src/plain.ts") },
  { find: "@narada/adapter-tests", replacement: src("../adapter-tests/src/index.ts") },
  { find: "@narada/web", replacement: src("../web/src/index.ts") },
];
