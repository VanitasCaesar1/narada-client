import { defineConfig } from "tsdown";

// react, react-native, expo-image and the @narada packages are peer dependencies, so they stay
// external: the app's bundler (Metro) resolves them. @narada/ui-shared is private and is bundled in.
export default defineConfig({
  entry: ["src/index.ts"],
  format: "esm",
  dts: true,
  clean: true,
});
