import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ATTACHMENTS_MAX, ERROR_CATALOG, MIN_FEATURE_LEVEL } from "../src/index";
import { GENERATED_DIR, SERVER_DIR, generate, roomEventTypes } from "../scripts/generate";

// The 12 types in the event table of the server's docs/protocol/realtime.md.
const REALTIME_EVENT_TYPES = [
  "message.created",
  "message.edited",
  "message.deleted",
  "reaction.added",
  "reaction.removed",
  "attachment.attached",
  "attachment.deleted",
  "membership.joined",
  "membership.updated",
  "membership.profile_updated",
  "membership.left",
  "room.updated",
];

function readJson(file: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(SERVER_DIR, file), "utf8")) as Record<string, unknown>;
}

describe("server-version.json", () => {
  const version = readJson("server-version.json");

  it("has a minimum feature level equal to MIN_FEATURE_LEVEL", () => {
    expect(version["min_feature_level"]).toBe(MIN_FEATURE_LEVEL);
  });

  it("pins a feature level at or above the minimum", () => {
    expect(version["feature_level"]).toBeGreaterThanOrEqual(MIN_FEATURE_LEVEL);
  });

  it("names full commit SHAs", () => {
    expect(version["commit"]).toMatch(/^[0-9a-f]{40}$/);
    expect(version["min_commit"]).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("generated code", () => {
  const scratch = mkdtempSync(join(tmpdir(), "narada-protocol-"));
  afterAll(() => rmSync(scratch, { recursive: true, force: true }));

  it("has every event type of realtime.md in the RoomEvent union", () => {
    expect(REALTIME_EVENT_TYPES).toHaveLength(12);
    expect(roomEventTypes().map((event) => event.type)).toEqual(REALTIME_EVENT_TYPES);
    const source = readFileSync(join(GENERATED_DIR, "room-events.ts"), "utf8");
    for (const type of REALTIME_EVENT_TYPES) expect(source).toContain(`{ type: "${type}"; payload:`);
    expect(source).toContain("{ type: string & {}; payload: unknown }");
  });

  it("maps every code of errors.json", () => {
    const entries = JSON.parse(readFileSync(join(SERVER_DIR, "errors.json"), "utf8")) as {
      code: string;
      status: number;
      client_action: string;
    }[];
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(ERROR_CATALOG[entry.code as keyof typeof ERROR_CATALOG]).toEqual({
        status: entry.status,
        action: entry.client_action,
      });
    }
    expect(Object.keys(ERROR_CATALOG)).toHaveLength(entries.length);
  });

  it("takes ATTACHMENTS_MAX from the upload request schema", () => {
    expect(ATTACHMENTS_MAX).toBe(10);
  });

  it("regenerates byte-identical files", async () => {
    await generate(scratch);
    const names = readdirSync(GENERATED_DIR).sort();
    expect(readdirSync(scratch).sort()).toEqual(names);
    for (const name of names) {
      expect(readFileSync(join(scratch, name), "utf8"), name).toBe(readFileSync(join(GENERATED_DIR, name), "utf8"));
    }
  }, 60_000);
});
