// Writes fixtures/outbox-v1.json: JSON row dumps per table from a store written by the current
// writer (design, Group 12). Run it on the release commit of a version and commit the file if it
// changed; the next release's "Upgrade" test loads it. Plain Node (type stripping):
//
//   node packages/scenarios/scripts/dump-fixture.ts [output-path]

import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { writeFixtureRows } from "../src/fixture-writer.ts";

const out = process.argv[2] ?? fileURLToPath(new URL("../fixtures/outbox-v1.json", import.meta.url));
const rows = await writeFixtureRows();
await writeFile(out, `${JSON.stringify(rows, null, 2)}\n`);
console.log(`dump-fixture: wrote ${Object.entries(rows).map(([table, list]) => `${list.length} ${table}`).join(", ")} to ${out}`);
