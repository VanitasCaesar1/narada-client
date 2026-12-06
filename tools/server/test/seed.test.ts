import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminClient } from "../admin.ts";
import { ALLOWED_ORIGINS, corsXml, newPrefix, readS3Settings, seed, setBucketCors } from "../seed.ts";
import type { CurlRunner, S3Settings } from "../seed.ts";
import { startFakeAdmin } from "./fake-admin.ts";
import type { FakeAdmin } from "./fake-admin.ts";

const S3: S3Settings = { accessKeyId: "access1", secretAccessKey: "secret1", bucket: "bucket1", region: "region1" };

let admin: FakeAdmin;
beforeAll(async () => {
  admin = await startFakeAdmin();
});
afterAll(async () => {
  await admin.close();
});

function recorder(status = 200): { calls: { args: string[]; config: string }[]; run: CurlRunner } {
  const calls: { args: string[]; config: string }[] = [];
  return {
    calls,
    run: (args, config) => {
      calls.push({ args, config });
      return Promise.resolve(status);
    },
  };
}

describe("newPrefix", () => {
  it("is run-<8 hex>- and different every time", () => {
    const a = newPrefix();
    expect(a).toMatch(/^run-[0-9a-f]{8}-$/);
    expect(newPrefix()).not.toBe(a);
  });
});

describe("seed", () => {
  it("creates the users and rooms under the prefix and sets the CORS rule", async () => {
    const curl = recorder();
    const result = await seed({
      admin: createAdminClient({ url: admin.url, key: admin.key }),
      s3Url: "http://s3.example.com:8333",
      s3: S3,
      prefix: "run-0badc0de-",
      coldRooms: 5,
      curl: curl.run,
    });

    expect(result.users).toEqual({
      alice: "run-0badc0de-alice",
      bob: "run-0badc0de-bob",
      carol: "run-0badc0de-carol",
      cold: "run-0badc0de-cold",
    });
    expect(result.prefix).toBe("run-0badc0de-");
    expect(result.rooms.coldRooms).toHaveLength(5);
    expect(new Set(result.rooms.coldRooms).size).toBe(5);

    const dm = admin.rooms.get("run-0badc0de-dm-ab");
    expect(dm?.id).toBe(result.rooms.dm);
    expect(dm?.body).toEqual({ kind: "direct", members: [{ subject: "run-0badc0de-alice" }, { subject: "run-0badc0de-bob" }] });
    const group = admin.rooms.get("run-0badc0de-g1");
    expect(group?.id).toBe(result.rooms.group);
    expect(group?.body["members"]).toEqual([
      { subject: "run-0badc0de-alice", role: "admin" },
      { subject: "run-0badc0de-bob" },
      { subject: "run-0badc0de-carol" },
    ]);
    const cold = admin.rooms.get("run-0badc0de-cold-0003");
    expect(cold?.id).toBe(result.rooms.coldRooms[2]);
    expect(cold?.body["members"]).toEqual([{ subject: "run-0badc0de-cold", role: "admin" }, { subject: "run-0badc0de-bob" }]);
  });

  it("is idempotent for the same prefix: the same room ids come back", async () => {
    const options = {
      admin: createAdminClient({ url: admin.url, key: admin.key }),
      s3Url: "http://s3.example.com:8333",
      s3: S3,
      prefix: "run-5eed5eed-",
      coldRooms: 2,
      curl: recorder().run,
    };
    const first = await seed(options);
    const second = await seed(options);
    expect(second).toEqual(first);
  });

  it("uses different room keys for different prefixes", async () => {
    const make = (prefix: string): Promise<unknown> =>
      seed({ admin: createAdminClient({ url: admin.url, key: admin.key }), s3Url: "http://s3.example.com", s3: S3, prefix, coldRooms: 0, curl: recorder().run });
    await make("run-aaaaaaaa-");
    await make("run-bbbbbbbb-");
    expect(admin.rooms.has("run-aaaaaaaa-g1")).toBe(true);
    expect(admin.rooms.has("run-bbbbbbbb-g1")).toBe(true);
    expect(admin.rooms.get("run-aaaaaaaa-g1")?.id).not.toBe(admin.rooms.get("run-bbbbbbbb-g1")?.id);
  });

  it("fails with the status when the admin key is wrong", async () => {
    await expect(
      seed({ admin: createAdminClient({ url: admin.url, key: "wrong" }), s3Url: "http://s3.example.com", s3: S3, prefix: "run-cccccccc-", coldRooms: 0, curl: recorder().run }),
    ).rejects.toThrow(/401 unauthorized/);
  });
});

describe("setBucketCors", () => {
  it("signs a PUT of ?cors with SigV4 and keeps the secret off the command line", async () => {
    const curl = recorder();
    await setBucketCors("http://s3.example.com:8333/", S3, ALLOWED_ORIGINS, curl.run);
    const [call] = curl.calls;
    expect(call?.args).toEqual(expect.arrayContaining(["--aws-sigv4", "aws:amz:region1:s3", "-X", "PUT", "-K", "-"]));
    expect(call?.args.at(-1)).toBe("http://s3.example.com:8333/bucket1?cors");
    expect(call?.args.join(" ")).not.toContain("secret1");
    expect(call?.config).toBe('user = "access1:secret1"\n');
    expect(call?.args).toContain(corsXml(ALLOWED_ORIGINS));
  });

  it("sends the payload hash of the body it signs", async () => {
    const curl = recorder();
    await setBucketCors("http://s3.example.com", S3, ["http://localhost:4173"], curl.run);
    const header = curl.calls[0]?.args.find((arg) => arg.startsWith("x-amz-content-sha256: "));
    expect(header).toMatch(/^x-amz-content-sha256: [0-9a-f]{64}$/);
  });

  it("fails when the gateway refuses the rule", async () => {
    await expect(setBucketCors("http://s3.example.com", S3, ALLOWED_ORIGINS, recorder(403).run)).rejects.toThrow(/HTTP 403/);
  });
});

describe("corsXml", () => {
  it("allows GET and PUT from each origin with any header", () => {
    const xml = corsXml(["http://localhost:4173", "http://localhost:5173"]);
    expect(xml).toContain("<AllowedOrigin>http://localhost:4173</AllowedOrigin>");
    expect(xml).toContain("<AllowedOrigin>http://localhost:5173</AllowedOrigin>");
    expect(xml).toContain("<AllowedMethod>GET</AllowedMethod><AllowedMethod>PUT</AllowedMethod>");
    expect(xml).toContain("<AllowedHeader>*</AllowedHeader>");
  });
});

describe("readS3Settings", () => {
  it("reads the settings from the environment map of the narada service", () => {
    const text = `
services:
  narada:
    environment:
      NARADA_S3_ACCESS_KEY_ID: access2
      NARADA_S3_SECRET_ACCESS_KEY: secret2
      NARADA_S3_BUCKET: bucket2
      NARADA_S3_REGION: region2
`;
    expect(readS3Settings(text)).toEqual({ accessKeyId: "access2", secretAccessKey: "secret2", bucket: "bucket2", region: "region2" });
  });

  it("also reads the list form", () => {
    const text = `
services:
  narada:
    environment:
      - NARADA_S3_ACCESS_KEY_ID=access3
      - NARADA_S3_SECRET_ACCESS_KEY=a=b
      - NARADA_S3_BUCKET=bucket3
      - NARADA_S3_REGION=region3
`;
    expect(readS3Settings(text)).toEqual({ accessKeyId: "access3", secretAccessKey: "a=b", bucket: "bucket3", region: "region3" });
  });

  it("names the missing setting", () => {
    expect(() => readS3Settings("services:\n  narada:\n    environment:\n      NARADA_S3_BUCKET: bucket4\n")).toThrow(
      /NARADA_S3_ACCESS_KEY_ID/,
    );
  });
});
