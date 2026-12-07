import { defineConfig } from "vite";

// The demo host (apps/demo-host) is on another port; the app calls it as /api on its own origin, so the
// dev server and `vite preview` forward /api to it and the host needs no CORS settings.
const hostUrl = process.env["DEMO_HOST_URL"] ?? "http://127.0.0.1:7360";
const proxy = { "/api": { target: hostUrl, changeOrigin: false } };

// `localhost`, not 127.0.0.1: the origin must match the server's NARADA_ALLOWED_ORIGINS
// (tools/server/compose.override.yaml: ports 4173 for `vite preview` and 5173 for `vite`), and
// `localhost` is a secure context (Web Locks, which the leader tab needs).
export default defineConfig({
  build: { target: "es2023", sourcemap: true, chunkSizeWarningLimit: 1000 },
  server: { host: "localhost", port: 5173, strictPort: true, proxy },
  preview: { host: "localhost", port: 4173, strictPort: true, proxy },
});
