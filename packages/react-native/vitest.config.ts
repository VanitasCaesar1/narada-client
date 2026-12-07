// react-native's types declare their own global URL, so take Node's.
import { URL, fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: { include: ["test/**/*.test.ts"] },
  resolve: {
    alias: [
      { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
      { find: "@narada/adapter-tests/vitest", replacement: src("../adapter-tests/src/vitest.ts") },
      { find: "@narada/adapter-tests/plain", replacement: src("../adapter-tests/src/plain.ts") },
      { find: "@narada/adapter-tests", replacement: src("../adapter-tests/src/index.ts") },
      // The Expo modules and react-native are native: tests run against Node stand-ins (test/mocks).
      // `expo-file-system/legacy` must come before `expo-file-system`.
      { find: "expo-file-system/legacy", replacement: src("./test/mocks/expo-file-system-legacy.ts") },
      { find: "expo-file-system", replacement: src("./test/mocks/expo-file-system.ts") },
      { find: "expo-sqlite", replacement: src("./test/mocks/expo-sqlite.ts") },
      { find: "expo-crypto", replacement: src("./test/mocks/expo-crypto.ts") },
      { find: "expo-image", replacement: src("./test/mocks/expo-image.ts") },
      { find: "react-native", replacement: src("./test/mocks/react-native.ts") },
    ],
  },
});
