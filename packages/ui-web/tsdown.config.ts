import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts"],
  format: "esm",
  dts: true,
  clean: true,
  // Apps import the stylesheet as "@narada/ui-web/styles.css".
  copy: ["src/styles.css"],
});
