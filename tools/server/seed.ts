// The single seed script of the test server (design, Group 6). It creates the users and rooms the
// conformance suites and the scenarios use, sets the CORS rule of the attachment bucket, and writes
// what it made to tools/server/.seed.json (gitignored) for the runner and the hosts.
//
//   NARADA_ADMIN_KEY=<key> node tools/server/seed.ts
//
// Settings (environment):
//   NARADA_ADMIN_KEY       the admin API key (required; CI reads it from the server's compose.smoke.yaml)
//   NARADA_URL             the server, default http://localhost:4000 (the admin API is not sent through the proxy)
//   NARADA_S3_URL          the S3 gateway, default http://localhost:8333
//   NARADA_SERVER_COMPOSE  the server's compose.yaml, default .server/server/compose.yaml in this repository;
//                          the S3 credentials, bucket and region are read from it, never written down here
//   SEED_PREFIX            reuse a prefix to run again on the same users and rooms (default: a fresh one)
//   SEED_COLD_ROOMS        rooms of the cold-start user, default 1000
//
// Users exist once they are room members (there is no create-user route). Each run has its own
// subject prefix, `run-<8 hex>-`, so hosts never share users or hit the per-user `socket_ticket` limit,
// and room keys carry the prefix as well, so a run never meets the members of an earlier one.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { adminClientFromEnv } from "./admin.ts";
import type { AdminClient } from "./admin.ts";

/** The origins of the Playwright host page and the demo. Keep in step with compose.override.yaml (a test compares them). */
export const ALLOWED_ORIGINS: readonly string[] = ["http://localhost:4173", "http://localhost:5173"];

export const DEFAULT_COLD_ROOMS = 1000;
const PREFIX_PATTERN = /^[A-Za-z0-9._:-]{1,40}$/;

export interface S3Settings {
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  region: string;
}

/** Runs curl with a config on stdin (so the secret never shows in the process list); returns the HTTP status. */
export type CurlRunner = (args: string[], config: string) => Promise<number>;

export interface SeedOptions {
  admin: AdminClient;
  s3Url: string;
  s3: S3Settings;
  prefix: string;
  coldRooms: number;
  curl?: CurlRunner;
}

export interface SeedResult {
  prefix: string;
  users: { alice: string; bob: string; carol: string; cold: string };
  rooms: { dm: string; group: string; coldRooms: string[] };
}

export function newPrefix(): string {
  return `run-${randomBytes(4).toString("hex")}-`;
}

/** The S3 settings of the server's compose.yaml: `services.narada.environment`. */
export function readS3Settings(composeText: string): S3Settings {
  const doc = parse(composeText) as { services?: { narada?: { environment?: unknown } } } | null;
  const raw = doc?.services?.narada?.environment;
  const env = new Map<string, string>();
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const [name, ...rest] = String(item).split("=");
      if (name !== undefined) env.set(name, rest.join("="));
    }
  } else if (typeof raw === "object" && raw !== null) {
    for (const [name, value] of Object.entries(raw)) env.set(name, String(value));
  }
  const need = (name: string): string => {
    const value = env.get(name);
    if (value === undefined || value === "") throw new Error(`services.narada.environment.${name} is missing in the server's compose.yaml`);
    return value;
  };
  return {
    accessKeyId: need("NARADA_S3_ACCESS_KEY_ID"),
    secretAccessKey: need("NARADA_S3_SECRET_ACCESS_KEY"),
    bucket: need("NARADA_S3_BUCKET"),
    region: need("NARADA_S3_REGION"),
  };
}

/** The bucket's CORS rule: GET and PUT from the allowed origins, any header. */
export function corsXml(origins: readonly string[]): string {
  const origin = origins.map((o) => `<AllowedOrigin>${o}</AllowedOrigin>`).join("");
  return `<CORSConfiguration><CORSRule>${origin}<AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod><AllowedHeader>*</AllowedHeader></CORSRule></CORSConfiguration>`;
}

const runCurl: CurlRunner = (args, config) =>
  new Promise((resolve, reject) => {
    const child = spawn("curl", args, { stdio: ["pipe", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`curl exited with ${code}`));
      else resolve(Number(out.trim()));
    });
    child.stdin.end(config);
  });

/**
 * Sets the bucket's CORS rule with a SigV4-signed `PUT <s3>/<bucket>?cors`, the same call the server's
 * `createbucket` service makes for the bucket itself (curl --aws-sigv4).
 */
export async function setBucketCors(s3Url: string, s3: S3Settings, origins: readonly string[], curl: CurlRunner = runCurl): Promise<void> {
  const xml = corsXml(origins);
  const args = [
    "-sS",
    "-K",
    "-",
    "-o",
    "/dev/null",
    "-w",
    "%{http_code}",
    "--aws-sigv4",
    `aws:amz:${s3.region}:s3`,
    "-X",
    "PUT",
    "-H",
    "Content-Type: application/xml",
    "-H",
    `x-amz-content-sha256: ${createHash("sha256").update(xml).digest("hex")}`,
    "--data-binary",
    xml,
    `${s3Url.replace(/\/+$/, "")}/${s3.bucket}?cors`,
  ];
  const status = await curl(args, `user = "${s3.accessKeyId}:${s3.secretAccessKey}"\n`);
  if (status < 200 || status > 299) throw new Error(`setting the CORS rule of bucket ${s3.bucket} answered HTTP ${status}`);
}

/** Runs `task` for every item, `width` at a time. */
async function inParallel<T>(items: readonly T[], width: number, task: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next++] as T;
      await task(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, worker));
}

export async function seed(options: SeedOptions): Promise<SeedResult> {
  const { admin, prefix } = options;
  const users = { alice: `${prefix}alice`, bob: `${prefix}bob`, carol: `${prefix}carol`, cold: `${prefix}cold` };

  const dm = await admin.upsertRoom(`${prefix}dm-ab`, {
    kind: "direct",
    members: [{ subject: users.alice }, { subject: users.bob }],
  });
  const group = await admin.upsertRoom(`${prefix}g1`, {
    kind: "group",
    name: "Group 1",
    members: [{ subject: users.alice, role: "admin" }, { subject: users.bob }, { subject: users.carol }],
  });

  // The cold-start user: a member of many rooms, with bob as the peer who can post.
  const coldRooms: string[] = new Array<string>(options.coldRooms);
  const numbers = Array.from({ length: options.coldRooms }, (_, i) => i);
  await inParallel(numbers, 8, async (i) => {
    const room = await admin.upsertRoom(`${prefix}cold-${String(i + 1).padStart(4, "0")}`, {
      kind: "group",
      name: `Cold room ${i + 1}`,
      members: [{ subject: users.cold, role: "admin" }, { subject: users.bob }],
    });
    coldRooms[i] = room.id;
  });

  await setBucketCors(options.s3Url, options.s3, ALLOWED_ORIGINS, options.curl);

  return { prefix, users, rooms: { dm: dm.id, group: group.id, coldRooms } };
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a whole number, got ${raw}`);
  return value;
}

if (import.meta.main) {
  const root = new URL("../../", import.meta.url);
  const composePath = process.env["NARADA_SERVER_COMPOSE"] ?? fileURLToPath(new URL(".server/server/compose.yaml", root));
  const prefix = process.env["SEED_PREFIX"] ?? newPrefix();
  if (!PREFIX_PATTERN.test(prefix)) throw new Error("SEED_PREFIX may use A-Z a-z 0-9 . _ : - and at most 40 characters");

  const result = await seed({
    admin: adminClientFromEnv(),
    s3Url: process.env["NARADA_S3_URL"] ?? "http://localhost:8333",
    s3: readS3Settings(await readFile(composePath, "utf8")),
    prefix,
    coldRooms: envInt("SEED_COLD_ROOMS", DEFAULT_COLD_ROOMS),
  });
  const out = fileURLToPath(new URL(".seed.json", import.meta.url));
  await writeFile(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`seed: prefix ${result.prefix}, ${result.rooms.coldRooms.length} cold rooms, written to tools/server/.seed.json`);
}
