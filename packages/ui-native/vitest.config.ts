// react-native's types declare their own global URL, so take Node's.
import { URL, fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const src = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  test: {
    include: ["test/**/*.test.{ts,tsx}"],
    // Testing Library requires "react-native" with Node's require, so the first file hands it the stand-in.
    setupFiles: ["./test/require-react-native.ts", "./test/setup.ts"],
  },
  resolve: {
    alias: [
      { find: "@narada/core/adapter", replacement: src("../core/src/adapter-api.ts") },
      { find: "@narada/core", replacement: src("../core/src/index.ts") },
      { find: "@narada/react", replacement: src("../react/src/index.ts") },
      { find: "@narada/ui-shared", replacement: src("../ui-shared/src/index.ts") },
      // react-native and expo-image are native: tests run against stand-ins that render plain host
      // elements (test/mocks), which is what Testing Library queries.
      { find: "expo-image", replacement: src("./test/mocks/expo-image.tsx") },
      { find: "react-native", replacement: src("./test/mocks/react-native.tsx") },
    ],
  },
});
