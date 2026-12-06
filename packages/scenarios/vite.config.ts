import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { WORKSPACE_ALIASES } from "./aliases.ts";

const here = (path: string): string => fileURLToPath(new URL(path, import.meta.url));

// The browser host page (browser/index.html), built and served on port 4173 by `vite preview`: the
// address the server's NARADA_ALLOWED_ORIGINS lets through (tools/server/compose.override.yaml).
// `localhost`, not 127.0.0.1: the origin must match that list, and `localhost` is a secure context
// (Web Locks and the leader election need one).
export default defineConfig({
  root: here("./browser"),
  build: { outDir: here("./dist/browser"), emptyOutDir: true, target: "es2023", sourcemap: true },
  preview: { host: "localhost", port: 4173, strictPort: true },
  resolve: { alias: WORKSPACE_ALIASES },
});
