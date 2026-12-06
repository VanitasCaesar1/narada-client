import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { ALLOWED_ORIGINS } from "../seed.ts";

const override = parse(readFileSync(new URL("../compose.override.yaml", import.meta.url), "utf8")) as {
  services: Record<string, { environment?: Record<string, string>; ports?: unknown }>;
};

describe("compose.override.yaml", () => {
  it("only changes the narada service", () => {
    expect(Object.keys(override.services)).toEqual(["narada"]);
  });

  it("sends the public URL through the proxy and keeps S3 on the host", () => {
    const env = override.services["narada"]?.environment;
    expect(env?.["NARADA_PUBLIC_URL"]).toBe("http://localhost:4100");
    expect(env?.["NARADA_S3_PUBLIC_ENDPOINT"]).toBe("http://localhost:8333");
  });

  it("allows the same origins the seed script puts in the bucket's CORS rule", () => {
    expect(override.services["narada"]?.environment?.["NARADA_ALLOWED_ORIGINS"]).toBe(ALLOWED_ORIGINS.join(","));
  });

  it("does not publish ports of its own (compose.yaml publishes 4000 and 8333)", () => {
    expect(override.services["narada"]?.ports).toBeUndefined();
  });
});
