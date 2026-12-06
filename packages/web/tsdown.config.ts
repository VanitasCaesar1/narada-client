import { defineConfig } from "tsdown";

export default defineConfig({
  // hash.worker.ts is a separate entry: files.ts loads it with `new Worker(new URL("./hash.worker.mjs", import.meta.url))`.
  entry: ["src/index.ts", "src/hash.worker.ts"],
  format: "esm",
  dts: true,
  clean: true,
});
