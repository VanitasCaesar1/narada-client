import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogFactory, redact, redactText } from "../src/log";
import type { LogLevel } from "../src/log";
import { jwt } from "./helpers";

function capture(logLevel?: LogLevel): { lines: { level: string; ns: string; message: string; fields: unknown }[]; log: ReturnType<ReturnType<typeof createLogFactory>> } {
  const lines: { level: string; ns: string; message: string; fields: unknown }[] = [];
  const make = createLogFactory({
    ...(logLevel === undefined ? {} : { logLevel }),
    logger: (level, ns, message, fields) => {
      lines.push({ level, ns, message, fields });
    },
  });
  return { lines, log: make("test") };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("log levels", () => {
  it("defaults to warn", () => {
    const { lines, log } = capture();
    log.debug("d");
    log.info("i");
    log.warn("w");
    log.error("e");
    expect(lines.map((l) => l.level)).toEqual(["warn", "error"]);
  });

  it("passes the namespace and honours logLevel", () => {
    const { lines, log } = capture("debug");
    log.debug("d", { a: 1 });
    expect(lines).toEqual([{ level: "debug", ns: "test", message: "d", fields: { a: 1 } }]);
    const quiet = capture("error");
    quiet.log.warn("w");
    expect(quiet.lines).toEqual([]);
  });

  it("writes to the console when no logger is given", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    createLogFactory({})("http").warn("hello", { code: "x" });
    expect(warn).toHaveBeenCalledWith("[narada:http] hello", { code: "x" });
  });

  it("never lets a throwing logger break the caller", () => {
    const log = createLogFactory({
      logger: () => {
        throw new Error("boom");
      },
    })("x");
    expect(() => log.error("e")).not.toThrow();
  });
});

describe("the redactor", () => {
  it("removes message bodies, custom, file names, tokens and tickets by field name, at any depth", () => {
    const out = redact({
      body: "secret text",
      text: "more secret text",
      custom: { a: 1 },
      filename: "passport.pdf",
      file_name: "x",
      token: "t",
      access_token: "t",
      pushToken: "t",
      ticket: "k",
      socket_ticket: "k",
      Authorization: "Bearer abc",
      keep: "visible",
      nested: { deep: [{ body: "hidden", status: 500 }] },
    });
    expect(out).toEqual({
      body: "[redacted]",
      text: "[redacted]",
      custom: "[redacted]",
      filename: "[redacted]",
      file_name: "[redacted]",
      token: "[redacted]",
      access_token: "[redacted]",
      pushToken: "[redacted]",
      ticket: "[redacted]",
      socket_ticket: "[redacted]",
      Authorization: "[redacted]",
      keep: "visible",
      nested: { deep: [{ body: "[redacted]", status: 500 }] },
    });
  });

  it("scrubs bearer tokens, JWTs and tickets inside strings", () => {
    const token = jwt("alice");
    expect(redactText(`Authorization: Bearer ${token} failed`)).toBe("Authorization: [redacted] failed");
    expect(redactText(`got ${token} back`)).toBe("got [redacted] back");
    expect(redactText("ticket SFMyNTY.g2gDYQFuBgA.abc-_ used")).toBe("ticket [redacted] used");
    expect(redactText("nothing to hide")).toBe("nothing to hide");
  });

  it("keeps an error's name, message, code, status and request id and nothing else", () => {
    const error = Object.assign(new Error(`failed for ${jwt("a")}`), {
      code: "rate_limited",
      status: 429,
      requestId: "req-1",
      details: { body: "x" },
    });
    expect(redact({ error })).toEqual({
      error: { name: "Error", message: "failed for [redacted]", code: "rate_limited", status: 429, requestId: "req-1" },
    });
  });

  it("stops at a depth limit, so a cycle cannot hang it", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    expect(() => redact(loop)).not.toThrow();
  });

  it("redacts the message and the fields before the logger sees them", () => {
    const { lines, log } = capture("debug");
    const token = jwt("alice");
    log.info(`token is ${token}`, { body: "hello", ok: true });
    expect(lines).toEqual([{ level: "info", ns: "test", message: "token is [redacted]", fields: { body: "[redacted]", ok: true } }]);
  });
});
