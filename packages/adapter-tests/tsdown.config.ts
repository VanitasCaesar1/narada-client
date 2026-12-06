import { defineConfig } from "tsdown";

export default defineConfig({
  // Three entries, so a device host that imports "." or "./plain" never loads vitest.
  entry: ["src/index.ts", "src/vitest.ts", "src/plain.ts"],
  format: "esm",
  dts: true,
  clean: true,
});
