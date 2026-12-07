import { defineConfig } from "tsdown";

// react-native, the Expo modules and @narada/core are peer or regular dependencies, so they stay
// external: the app's bundler (Metro) resolves them.
export default defineConfig({
  entry: ["src/index.ts"],
  format: "esm",
  dts: true,
  clean: true,
});
