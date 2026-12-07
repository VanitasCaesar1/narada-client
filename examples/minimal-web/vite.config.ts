import { defineConfig } from "vite";

// `localhost` on port 5173: an origin the test server lets through (tools/server/compose.override.yaml).
export default defineConfig({
  build: { target: "es2023", chunkSizeWarningLimit: 1000 },
  server: { host: "localhost", port: 5173, strictPort: true },
});
