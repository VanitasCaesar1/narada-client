// Runs size-limit, or skips with a message while .size-limit.json has no entries.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const entries: unknown = JSON.parse(readFileSync(".size-limit.json", "utf8"));
if (!Array.isArray(entries)) {
  console.error("size: .size-limit.json must hold an array");
  process.exit(1);
}
if (entries.length === 0) {
  console.log("size: .size-limit.json has no entries yet, skipping");
  process.exit(0);
}
const result = spawnSync("pnpm", ["exec", "size-limit"], { stdio: "inherit" });
process.exit(result.status ?? 1);
