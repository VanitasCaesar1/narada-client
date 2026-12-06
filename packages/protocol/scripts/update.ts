// Refreshes the pin: `pnpm protocol:update <commit> [--server <path>]`.
// Copies the contract files from a server checkout at <commit> with `git show`, rewrites the
// commit and feature level in server/server-version.json (the minimum is kept), then regenerates.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SERVER_DIR, generate } from "./generate.ts";

const FILES: [from: string, to: string][] = [
  ["docs/openapi.yaml", "openapi.yaml"],
  ["docs/openapi-admin.yaml", "openapi-admin.yaml"],
  ["docs/protocol/errors.json", "errors.json"],
];
const FEATURE_LEVEL_FILE = "server/lib/narada_web/controllers/server_json.ex";

function usage(): never {
  console.error("usage: pnpm protocol:update <commit> [--server <path>]");
  process.exit(2);
}

const args = process.argv.slice(2);
let commit: string | undefined;
let server = process.env["NARADA_SERVER_DIR"] ?? "../narada";
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--server") {
    const value = args[++i];
    if (value === undefined) usage();
    server = value;
  } else if (arg !== undefined && !arg.startsWith("-") && commit === undefined) {
    commit = arg;
  } else {
    usage();
  }
}
if (commit === undefined) usage();

// pnpm runs package scripts in the package directory; resolve a relative path from the repository root.
const serverDir = resolve(process.env["INIT_CWD"] ?? process.cwd(), server);
const show = (path: string): string =>
  execFileSync("git", ["-C", serverDir, "show", `${commit}:${path}`], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

const sha = execFileSync("git", ["-C", serverDir, "rev-parse", "--verify", `${commit}^{commit}`], {
  encoding: "utf8",
}).trim();

const level = /@feature_level (\d+)/.exec(show(FEATURE_LEVEL_FILE))?.[1];
if (level === undefined) throw new Error(`no @feature_level in ${FEATURE_LEVEL_FILE} at ${sha}`);

for (const [from, to] of FILES) writeFileSync(join(SERVER_DIR, to), show(from));

const versionPath = join(SERVER_DIR, "server-version.json");
const version = JSON.parse(readFileSync(versionPath, "utf8")) as Record<string, unknown>;
const next = {
  commit: sha,
  feature_level: Number(level),
  min_commit: version["min_commit"],
  min_feature_level: version["min_feature_level"],
};
writeFileSync(versionPath, `${JSON.stringify(next, null, 2)}\n`);

await generate();
console.log(`Pinned the server at ${sha} (feature level ${level}).`);
