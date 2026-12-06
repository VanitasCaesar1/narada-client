import { describe, expect, it } from "vitest";
import { NaradaError } from "../src/errors";
import { Http } from "../src/http";
import { checkFeatureLevel, fetchServerInfo, loadCachedServerInfo, parseServerInfo, saveServerInfo } from "../src/server-info";
import { createLogFactory } from "../src/log";
import { openMemoryStore } from "../src/store/memory";
import { STORE_SCHEMA } from "../src/store/schema";
import { FakeServer, SERVER, jwt, ok, serverInfo, uniqueUser } from "./helpers";

describe("parseServerInfo", () => {
  it("keeps the limits and features it knows", () => {
    const info = parseServerInfo(serverInfo());
    expect(info?.feature_level).toBe(5);
    expect(info?.features.attachments.enabled).toBe(true);
    expect(info?.limits.message_body_max).toBe(4000);
    expect(info?.limits.upload_allowed_types).toEqual(["*"]);
    expect(info?.limits.rate_limits.send).toBe(60);
  });

  it("ignores unknown rate-limit classes, unknown limits and malformed values", () => {
    const base = serverInfo() as { limits: Record<string, unknown> };
    const info = parseServerInfo({
      ...base,
      future: true,
      limits: {
        ...base.limits,
        message_body_max: "many",
        socket_max_channels: -1,
        brand_new_limit: 3,
        rate_limits: { send: 5, brand_new_class: 9, read: "x" },
      },
    });
    expect(info?.limits.message_body_max).toBeUndefined();
    expect(info?.limits.socket_max_channels).toBeUndefined();
    expect(info?.limits).not.toHaveProperty("brand_new_limit");
    expect(info?.limits.rate_limits).toEqual({ send: 5 });
  });

  it("treats a missing features key as not available", () => {
    const info = parseServerInfo({ feature_level: 4, limits: {} });
    expect(info?.features.attachments.enabled).toBe(false);
    expect(info?.limits.rate_limits).toEqual({});
  });

  it("is null without a feature level", () => {
    expect(parseServerInfo({ limits: {} })).toBeNull();
    expect(parseServerInfo("x")).toBeNull();
    expect(parseServerInfo(null)).toBeNull();
  });
});

describe("checkFeatureLevel", () => {
  it("raises server_too_old below the minimum, with the level in details", () => {
    const old = parseServerInfo(serverInfo({ feature_level: 3 }))!;
    const error = checkFeatureLevel(old);
    expect(error).toBeInstanceOf(NaradaError);
    expect([error?.code, error?.action, error?.details]).toEqual(["server_too_old", "give_up", { featureLevel: 3 }]);
    expect(checkFeatureLevel(parseServerInfo(serverInfo({ feature_level: 4 }))!)).toBeUndefined();
  });
});

describe("the cached reply", () => {
  it("round-trips through meta.server", async () => {
    const store = await openMemoryStore(`server-info-${uniqueUser()}`, STORE_SCHEMA);
    expect(await loadCachedServerInfo(store)).toBeUndefined();
    const info = parseServerInfo(serverInfo())!;
    await saveServerInfo(store, info);
    expect(await loadCachedServerInfo(store)).toEqual(info);
    const row = await store.read(["meta"], (tx) => tx.get("meta", "server"));
    expect(row?.["name"]).toBe("server");
  });
});

describe("fetchServerInfo", () => {
  const makeHttp = (server: FakeServer, user: string): Http =>
    new Http({
      serverUrl: SERVER,
      user,
      adapter: { fetch: server.fetch },
      getToken: async () => jwt(user),
      log: createLogFactory({ logger: () => undefined })("http"),
      onFatal: () => undefined,
    });

  it("calls GET /server and parses the data", async () => {
    const server = new FakeServer();
    server.on("GET /server", () => ok(serverInfo()));
    const info = await fetchServerInfo(makeHttp(server, "u"));
    expect(info.feature_level).toBe(5);
    expect(server.calls[0]?.path).toBe("/server");
  });

  it("fails with invalid_response when the reply is not a server info", async () => {
    const server = new FakeServer();
    server.on("GET /server", () => ok({ hello: "world" }));
    await expect(fetchServerInfo(makeHttp(server, "u"))).rejects.toMatchObject({ code: "invalid_response", action: "retry_backoff" });
  });
});
