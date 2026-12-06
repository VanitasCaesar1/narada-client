// Starts the proxy from the command line (`pnpm --filter @narada/test-proxy start`).
// Settings, all optional: PROXY_UPSTREAM (http://localhost:4000), PROXY_PORT (4100),
// PROXY_CONTROL_PORT (4101), PROXY_HOST (127.0.0.1).

import { startProxy } from "./proxy.ts";

function port(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65_535) throw new Error(`${name} is not a port: ${raw}`);
  return value;
}

const options: Parameters<typeof startProxy>[0] = {};
const upstream = process.env["PROXY_UPSTREAM"];
if (upstream !== undefined && upstream !== "") options.upstream = upstream;
const host = process.env["PROXY_HOST"];
if (host !== undefined && host !== "") options.host = host;
const proxyPort = port("PROXY_PORT");
if (proxyPort !== undefined) options.port = proxyPort;
const controlPort = port("PROXY_CONTROL_PORT");
if (controlPort !== undefined) options.controlPort = controlPort;

const running = await startProxy(options);
console.log(`test-proxy: forwarding ${running.url} -> ${options.upstream ?? "http://localhost:4000"}, control ${running.controlUrl}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void running.close().then(() => process.exit(0));
  });
}
