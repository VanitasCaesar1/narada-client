import { defineConfig } from "tsdown";

export default defineConfig({
  // index.ts is the public API; adapter-api.ts is the surface the runtime adapters and the
  // conformance suites build on.
  entry: ["src/index.ts", "src/adapter-api.ts"],
  format: "esm",
  dts: true,
  clean: true,
});
