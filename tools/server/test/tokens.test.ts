import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createAdminClient } from "../admin.ts";
import { createTokenServer } from "../token-server.ts";
import { mintToken } from "../tokens.ts";
import { startFakeAdmin } from "./fake-admin.ts";
import type { FakeAdmin } from "./fake-admin.ts";

let admin: FakeAdmin;
let refusing: FakeAdmin;
let tokenServer: Server;
let base: string;

beforeAll(async () => {
  admin = await startFakeAdmin();
  refusing = await startFakeAdmin({ mint: "refuse" });
  const client = createAdminClient({ url: admin.url, key: admin.key });
  tokenServer = createTokenServer((subject) => mintToken(subject, client));
  await new Promise<void>((resolve) => tokenServer.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(tokenServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  tokenServer.closeAllConnections();
  tokenServer.close();
  await admin.close();
  await refusing.close();
});

describe("mintToken", () => {
  it("posts the subject to the admin API with the key", async () => {
    const result = await mintToken("user-one", createAdminClient({ url: admin.url, key: admin.key }));
    expect(result).toMatchObject({ token: "token-for-user-one", subject: "user-one", token_type: "Bearer" });
    expect(admin.log).toContain("POST /admin/v1/tokens");
  });

  it("fails with the code when minting is disabled", async () => {
    await expect(mintToken("user-two", createAdminClient({ url: refusing.url, key: refusing.key }))).rejects.toThrow(/403 token_mint_disabled/);
  });
});

describe("token server", () => {
  it("answers GET /token?subject= with the minted token, open to any origin", async () => {
    const response = await fetch(`${base}/token?subject=user-three`);
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toMatchObject({ token: "token-for-user-three", subject: "user-three" });
  });

  it("encodes the subject it is given", async () => {
    const response = await fetch(`${base}/token?subject=${encodeURIComponent("run-1a2b3c4d-alice")}`);
    expect(await response.json()).toMatchObject({ subject: "run-1a2b3c4d-alice" });
  });

  it("answers the CORS preflight", async () => {
    const response = await fetch(`${base}/token?subject=user-four`, { method: "OPTIONS" });
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("refuses a missing or oversized subject with 400, and other methods with 405", async () => {
    expect((await fetch(`${base}/token`)).status).toBe(400);
    expect((await fetch(`${base}/token?subject=`)).status).toBe(400);
    expect((await fetch(`${base}/token?subject=${"x".repeat(256)}`)).status).toBe(400);
    expect((await fetch(`${base}/token?subject=user-five`, { method: "POST" })).status).toBe(405);
  });

  it("answers 502 without the key when the server refuses to mint", async () => {
    const failing = createTokenServer((subject) => mintToken(subject, createAdminClient({ url: refusing.url, key: refusing.key })));
    await new Promise<void>((resolve) => failing.listen(0, "127.0.0.1", resolve));
    try {
      const response = await fetch(`http://127.0.0.1:${(failing.address() as AddressInfo).port}/token?subject=user-six`);
      expect(response.status).toBe(502);
      expect(await response.text()).not.toContain(refusing.key);
    } finally {
      failing.closeAllConnections();
      failing.close();
    }
  });

  it("answers /health and 404", async () => {
    expect((await fetch(`${base}/health`)).status).toBe(200);
    expect((await fetch(`${base}/nothing`)).status).toBe(404);
  });
});
