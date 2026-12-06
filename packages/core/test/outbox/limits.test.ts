import { describe, expect, it } from "vitest";
import { codePoints, checkSendLimits, normalizeContentType, utf8Bytes } from "../../src/limits";
import { parseServerInfo } from "../../src/server-info";
import type { ServerInfo } from "../../src/server-info";
import { serverInfo } from "../helpers";

function info(limits: Record<string, unknown> = {}): ServerInfo {
  const base = serverInfo();
  const parsed = parseServerInfo({ ...base, limits: { ...(base["limits"] as object), ...limits } });
  if (parsed === null) throw new Error("bad fixture");
  return parsed;
}

function thrown(fn: () => void): unknown {
  try {
    fn();
  } catch (e) {
    return e;
  }
  return undefined;
}

describe("counting", () => {
  it("counts code points, not UTF-16 units", () => {
    expect(codePoints("abc")).toBe(3);
    expect(codePoints("😀😀")).toBe(2);
    expect(codePoints("a😀b")).toBe(3);
    expect(codePoints("\ud83d")).toBe(1);
  });

  it("counts UTF-8 bytes", () => {
    expect(utf8Bytes("a")).toBe(1);
    expect(utf8Bytes("é")).toBe(2);
    expect(utf8Bytes("€")).toBe(3);
    expect(utf8Bytes("😀")).toBe(4);
    expect(utf8Bytes("\ud83d")).toBe(3);
  });

  it("normalizes a content type", () => {
    expect(normalizeContentType("Image/PNG; charset=x")).toBe("image/png");
    expect(normalizeContentType("")).toBe("application/octet-stream");
    expect(normalizeContentType(" ; a=b")).toBe("application/octet-stream");
  });
});

describe("checkSendLimits", () => {
  it("allows a send at every limit", () => {
    const server = info({ message_body_max: 3, message_custom_max_bytes: 9, upload_max_bytes: 10 });
    expect(thrown(() => checkSendLimits(server, { body: "😀😀😀", custom: { a: 1 }, files: [{ size: 10, type: "image/png" }, { size: 1, type: "x/y" }] }))).toBeUndefined();
  });

  it("body: more code points than message_body_max", () => {
    const e = thrown(() => checkSendLimits(info({ message_body_max: 3 }), { body: "😀😀😀😀", custom: {} }));
    expect(e).toMatchObject({ code: "limit_exceeded", action: "give_up", details: { limit: "message_body_max", value: 3 } });
  });

  it("a send with no body is not checked against the body limit", () => {
    expect(thrown(() => checkSendLimits(info({ message_body_max: 1 }), { body: null, custom: {} }))).toBeUndefined();
  });

  it("custom: compact JSON bytes over message_custom_max_bytes", () => {
    const e = thrown(() => checkSendLimits(info({ message_custom_max_bytes: 11 }), { body: "x", custom: { a: "😀" } }));
    expect(e).toMatchObject({ details: { limit: "message_custom_max_bytes", value: 11 } });
    expect(thrown(() => checkSendLimits(info({ message_custom_max_bytes: 12 }), { body: "x", custom: { a: "😀" } }))).toBeUndefined();
  });

  it("attachments: more than the contract's maximum, even without a /server reply", () => {
    const files = Array.from({ length: 11 }, () => ({ size: 1, type: "a/b" }));
    expect(thrown(() => checkSendLimits(undefined, { body: "x", custom: {}, files }))).toMatchObject({ details: { limit: "attachments_max", value: 10 } });
    expect(thrown(() => checkSendLimits(undefined, { body: "x", custom: {}, files: files.slice(0, 10) }))).toBeUndefined();
  });

  it("files: empty, too large, and a type that is not allowed", () => {
    const server = info({ upload_max_bytes: 100, upload_allowed_types: ["image/png"] });
    expect(thrown(() => checkSendLimits(server, { body: "x", custom: {}, files: [{ size: 0, type: "image/png" }] }))).toMatchObject({ details: { limit: "upload_min_bytes", value: 1 } });
    expect(thrown(() => checkSendLimits(server, { body: "x", custom: {}, files: [{ size: 101, type: "image/png" }] }))).toMatchObject({ details: { limit: "upload_max_bytes", value: 100 } });
    expect(thrown(() => checkSendLimits(server, { body: "x", custom: {}, files: [{ size: 5, type: "image/jpeg" }] }))).toMatchObject({ details: { limit: "upload_allowed_types", type: "image/jpeg" } });
    expect(thrown(() => checkSendLimits(server, { body: "x", custom: {}, files: [{ size: 5, type: "IMAGE/PNG; a=b" }] }))).toBeUndefined();
  });

  it("a wildcard allows every type", () => {
    expect(thrown(() => checkSendLimits(info({ upload_allowed_types: ["*"] }), { body: "x", custom: {}, files: [{ size: 5, type: "x/y" }] }))).toBeUndefined();
  });

  it("without a /server reply only the contract's maximum is checked", () => {
    expect(thrown(() => checkSendLimits(undefined, { body: "x".repeat(100_000), custom: { a: "x".repeat(100_000) }, files: [{ size: 0, type: "" }] }))).toBeUndefined();
  });
});
