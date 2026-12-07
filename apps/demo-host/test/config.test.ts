import { describe, expect, it } from "vitest";
import { AdminError, createAdmin } from "../src/admin.ts";
import { settingsFromEnv } from "../src/index.ts";

const SECRET = "demo-secret-for-tests-demo-secret-for-tests";
const base = { NARADA_HS256_SECRET: SECRET, NARADA_ADMIN_KEY: "admin-key-for-tests" };

describe("settingsFromEnv", () => {
  it("listens on 127.0.0.1:7360 and talks to the server on port 4000 by default", () => {
    expect(settingsFromEnv(base)).toEqual({ jwt: { secret: SECRET }, serverUrl: "http://localhost:4000", adminKey: "admin-key-for-tests", port: 7360, bind: "127.0.0.1" });
  });

  it("refuses to start in production mode", () => {
    expect(() => settingsFromEnv({ ...base, NODE_ENV: "production" })).toThrow(/development only/);
  });

  it("needs the secret and the admin key", () => {
    expect(() => settingsFromEnv({ NARADA_ADMIN_KEY: "admin-key-for-tests" })).toThrow(/NARADA_HS256_SECRET is not set/);
    expect(() => settingsFromEnv({ NARADA_HS256_SECRET: SECRET })).toThrow(/NARADA_ADMIN_KEY is not set/);
  });

  it("refuses a secret the server would refuse", () => {
    expect(() => settingsFromEnv({ ...base, NARADA_HS256_SECRET: "short" })).toThrow(/at least 32 bytes/);
  });

  it("listens beyond this machine only with DEMO_HOST_INSECURE=1", () => {
    expect(() => settingsFromEnv({ ...base, DEMO_HOST_BIND: "0.0.0.0" })).toThrow(/DEMO_HOST_INSECURE=1/);
    expect(() => settingsFromEnv({ ...base, DEMO_HOST_BIND: "0.0.0.0", DEMO_HOST_INSECURE: "0" })).toThrow(/DEMO_HOST_INSECURE=1/);
    expect(settingsFromEnv({ ...base, DEMO_HOST_BIND: "0.0.0.0", DEMO_HOST_INSECURE: "1" }).bind).toBe("0.0.0.0");
  });

  it("reads the port, the server address, the issuer and the first audience", () => {
    const settings = settingsFromEnv({
      ...base,
      DEMO_HOST_PORT: "8123",
      NARADA_URL: "http://server.example.com:9000",
      NARADA_HS256_ISSUER: "issuer1",
      NARADA_JWT_AUDIENCES: "audience1, audience2",
    });
    expect(settings).toMatchObject({ port: 8123, serverUrl: "http://server.example.com:9000", jwt: { secret: SECRET, issuer: "issuer1", audience: "audience1" } });
  });

  it("rejects a port that is not a port number", () => {
    expect(() => settingsFromEnv({ ...base, DEMO_HOST_PORT: "web" })).toThrow(/DEMO_HOST_PORT/);
    expect(() => settingsFromEnv({ ...base, DEMO_HOST_PORT: "70000" })).toThrow(/DEMO_HOST_PORT/);
  });
});

describe("createAdmin", () => {
  function fakeFetch(status: number, body: unknown): { fetch: typeof fetch; requests: { url: string; init: RequestInit }[] } {
    const requests: { url: string; init: RequestInit }[] = [];
    return {
      requests,
      fetch: (input, init) => {
        requests.push({ url: String(input), init: init ?? {} });
        return Promise.resolve(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
      },
    };
  }

  it("puts the room by its key with the admin key as a bearer token, and returns the room id", async () => {
    const { fetch, requests } = fakeFetch(201, { data: { id: "room1" } });
    const admin = createAdmin({ url: "http://server.example.com:9000/", key: "admin-key-for-tests", fetch });
    const id = await admin.upsertRoom("dm:demo-ada:demo-bo", { kind: "direct", members: [{ subject: "demo-ada" }, { subject: "demo-bo" }] });
    expect(id).toBe("room1");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("http://server.example.com:9000/admin/v1/rooms/by-key/dm%3Ademo-ada%3Ademo-bo");
    expect(requests[0]?.init.method).toBe("PUT");
    expect((requests[0]?.init.headers as Record<string, string>)["authorization"]).toBe("Bearer admin-key-for-tests");
    expect(JSON.parse(requests[0]?.init.body as string)).toEqual({ kind: "direct", members: [{ subject: "demo-ada" }, { subject: "demo-bo" }] });
  });

  it("throws an AdminError that names the status and the code, never the key", async () => {
    const { fetch } = fakeFetch(409, { error: { code: "kind_mismatch" } });
    const admin = createAdmin({ key: "admin-key-for-tests", fetch });
    const error = await admin.upsertRoom("key1", { kind: "group", members: [] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AdminError);
    expect(error).toMatchObject({ status: 409, code: "kind_mismatch" });
    expect((error as Error).message).toBe("PUT /admin/v1/rooms/by-key/key1 answered 409 kind_mismatch");
    expect((error as Error).message).not.toContain("admin-key-for-tests");
  });

  it("throws when the answer has no room id, or is not JSON", async () => {
    await expect(createAdmin({ key: "k", fetch: fakeFetch(200, { data: {} }).fetch }).upsertRoom("key1", { kind: "group", members: [] })).rejects.toThrow(/without a room id/);
    await expect(createAdmin({ key: "k", fetch: fakeFetch(502, "bad gateway").fetch }).upsertRoom("key1", { kind: "group", members: [] })).rejects.toMatchObject({ status: 502, code: undefined });
  });
});
