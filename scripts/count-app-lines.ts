// Counts the non-blank, non-comment lines of the app files of examples/minimal-web (Goal 8:
// "Chat in 30 lines"), imports included. The host's token endpoint lives outside src/ and is not counted.
// Usage: node scripts/count-app-lines.ts [directory] [limit]
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2] ?? "examples/minimal-web/src";
const limit = Number(process.argv[3] ?? 30);

export function countLines(source: string): number {
  let count = 0;
  let inBlock = false;
  for (const raw of source.split(/\r?\n/)) {
    let line = raw.trim();
    // Strip block comments first, then decide whether anything is left on the line.
    let out = "";
    while (line.length > 0) {
      if (inBlock) {
        const end = line.indexOf("*/");
        if (end === -1) {
          line = "";
        } else {
          inBlock = false;
          line = line.slice(end + 2);
        }
      } else {
        const start = line.indexOf("/*");
        if (start === -1) {
          out += line;
          line = "";
        } else {
          out += line.slice(0, start);
          inBlock = true;
          line = line.slice(start + 2);
        }
      }
    }
    out = out.trim();
    if (out.length > 0 && !out.startsWith("//")) count += 1;
  }
  return count;
}

const files = globSync("**/*.{ts,tsx,js,jsx,css,html}", { cwd: dir }).sort();
if (files.length === 0) {
  console.error(`count-app-lines: no app files found under ${dir}`);
  process.exit(1);
}
let total = 0;
for (const file of files) {
  const n = countLines(readFileSync(join(dir, file), "utf8"));
  console.log(`${String(n).padStart(4)}  ${file}`);
  total += n;
}
console.log(`${String(total).padStart(4)}  total (limit ${limit})`);
if (total > limit) {
  console.error(`count-app-lines: ${total} lines is over the limit of ${limit}`);
  process.exit(1);
}
