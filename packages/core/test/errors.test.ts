import { describe, expect, it } from "vitest";
import { backoffDelayMs } from "../src/backoff";
import { NaradaError, actionForStatus, fromStoreError, networkError, sdkError, toNaradaError } from "../src/errors";
import type { SdkErrorCode } from "../src/errors";
import { StoreError } from "../src/store/types";

describe("NaradaError", () => {
  it("carries code, action, status and details, defaulting details to an empty object", () => {
    const error = new NaradaError({ code: "x", action: "give_up", status: 409 });
    expect(error).toBeInstanceOf(Error);
    expect([error.name, error.code, error.action, error.status, error.details]).toEqual(["NaradaError", "x", "give_up", 409, {}]);
    expect(new NaradaError({ code: "y", action: "give_up" }).status).toBeUndefined();
  });
});

describe("SDK errors", () => {
  const codes: SdkErrorCode[] = [
    "server_too_old",
    "not_supported",
    "limit_exceeded",
    "not_editable",
    "store_too_new",
    "storage_full",
    "attachment_missing",
    "dependency_failed",
    "leader_unavailable",
    "user_mismatch",
  ];

  it("carry give_up, except leader_unavailable and storage_full (retry_backoff)", () => {
    for (const code of codes) {
      const expected = code === "leader_unavailable" || code === "storage_full" ? "retry_backoff" : "give_up";
      expect(sdkError(code).action, code).toBe(expected);
      expect(sdkError(code).code).toBe(code);
    }
  });

  it("carry the detail shapes of the design", () => {
    expect(sdkError("limit_exceeded", { limit: "message_body_max", value: 4000 }).details).toEqual({ limit: "message_body_max", value: 4000 });
    expect(sdkError("user_mismatch", { expected: "a", actual: "b" }).details).toEqual({ expected: "a", actual: "b" });
    expect(sdkError("server_too_old", { featureLevel: 3 }).details).toEqual({ featureLevel: 3 });
  });
});

describe("conversions", () => {
  it("maps store_too_new to the SDK error and keeps store_blocked's code", () => {
    expect(fromStoreError(new StoreError("store_too_new", "newer"))).toMatchObject({ code: "store_too_new", action: "give_up" });
    expect(fromStoreError(new StoreError("store_blocked", "blocked"))).toMatchObject({ code: "store_blocked", action: "give_up" });
  });

  it("treats an unknown failure as a network error, and passes a NaradaError through", () => {
    const own = networkError("x");
    expect(toNaradaError(own)).toBe(own);
    expect(toNaradaError(new TypeError("Failed to fetch"))).toMatchObject({ code: "network_error", action: "retry_backoff" });
    expect(toNaradaError("odd")).toMatchObject({ code: "network_error" });
  });

  it("falls back by status as docs/protocol/errors.md says", () => {
    expect([401, 429, 500, 502, 503, 400, 404, 409, 422].map(actionForStatus)).toEqual([
      "reauthenticate",
      "retry_after",
      "retry_backoff",
      "retry_backoff",
      "retry_backoff",
      "give_up",
      "give_up",
      "give_up",
      "give_up",
    ]);
  });
});

describe("backoffDelayMs", () => {
  it("is a random value between 0 and 1 s, 2 s, 4 s … capped at 30 s", () => {
    const at = (attempt: number, r: number): number => backoffDelayMs(attempt, () => r);
    expect([1, 2, 3, 4, 5, 6, 7, 20].map((n) => at(n, 0.999999))).toEqual([999, 1999, 3999, 7999, 15999, 29999, 29999, 29999]);
    expect([1, 2, 3].map((n) => at(n, 0))).toEqual([0, 0, 0]);
    expect(at(1, 0.5)).toBe(500);
  });
});
