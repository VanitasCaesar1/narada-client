import { describe, expect, it } from "vitest";
import { OUTBOX_BACKOFF_MAX_MS } from "../../src/backoff";
import { NaradaError, networkError } from "../../src/errors";
import type { ClientAction } from "@narada/protocol";
import { SERVER_FAILURE_LIMIT, decide } from "../../src/outbox/errors";
import type { OutboxEntry } from "../../src/store/types";

const entry = (over: Partial<OutboxEntry> = {}): OutboxEntry => ({
  op_id: "send1",
  room_id: "room1",
  kind: "send",
  depends_on: [],
  payload: { text: "hi", type: "text", custom: {}, reply_to_id: null, file_ids: [] },
  status: "sending",
  attempts: 1,
  server_failures: 0,
  next_attempt_at: 0,
  created_at: 1,
  ...over,
});

const err = (code: string, action: ClientAction, extra: { details?: unknown; retryAfter?: number } = {}): NaradaError => new NaradaError({ code, action, ...extra });
const half = (): number => 0.5;

describe("decide: by catalog action", () => {
  it("retry_backoff waits a jittered backoff and counts as a server failure", () => {
    expect(decide(entry({ attempts: 1 }), err("internal", "retry_backoff"), half)).toEqual({ kind: "retry", waitMs: 500, serverFailure: true });
    expect(decide(entry({ attempts: 3 }), err("internal", "retry_backoff"), half)).toEqual({ kind: "retry", waitMs: 2000, serverFailure: true });
  });

  it("the backoff tops out at five minutes", () => {
    const d = decide(entry({ attempts: 40 }), err("internal", "retry_backoff"), () => 0.999999);
    expect(d.kind === "retry" && d.waitMs).toBeLessThan(OUTBOX_BACKOFF_MAX_MS);
    expect(d.kind === "retry" && d.waitMs).toBeGreaterThan(OUTBOX_BACKOFF_MAX_MS - 10);
  });

  it("a lost call is a retry that does not count", () => {
    expect(decide(entry(), networkError("down"), half)).toMatchObject({ kind: "retry", serverFailure: false });
  });

  it("a Retry-After longer than the backoff wins", () => {
    expect(decide(entry(), err("internal", "retry_backoff", { retryAfter: 30 }), half)).toMatchObject({ waitMs: 30_000, serverFailure: true });
  });

  it("retry_after waits what the error says and does not count", () => {
    expect(decide(entry(), err("rate_limited", "retry_after", { details: { retry_after: 7 } }), half)).toEqual({ kind: "retry", waitMs: 7000, serverFailure: false });
    expect(decide(entry(), err("rate_limited", "retry_after", { retryAfter: 9 }), half)).toEqual({ kind: "retry", waitMs: 9000, serverFailure: false });
  });

  it("retry_after with no wait named falls back to the backoff", () => {
    expect(decide(entry(), err("rate_limited", "retry_after"), half)).toEqual({ kind: "retry", waitMs: 500, serverFailure: false });
  });

  it("resync is a plain retry", () => {
    expect(decide(entry(), err("cursor_expired", "resync"), half)).toMatchObject({ kind: "retry", serverFailure: false });
  });

  it("reauthenticate leaves the entry waiting", () => {
    expect(decide(entry(), err("token_expired", "reauthenticate"), half)).toEqual({ kind: "reauthenticate" });
  });

  it("fix_request and give_up fail the entry", () => {
    expect(decide(entry(), err("validation_failed", "fix_request"), half)).toEqual({ kind: "fail" });
    expect(decide(entry(), err("forbidden", "give_up"), half)).toEqual({ kind: "fail" });
  });

  it("the failure limit is ten", () => {
    expect(SERVER_FAILURE_LIMIT).toBe(10);
  });
});

describe("decide: refetch", () => {
  it("stale_revision on an edit or delete retries once with the revision the server named", () => {
    const stale = err("stale_revision", "refetch", { details: { current_revision: 4 } });
    expect(decide(entry({ kind: "edit", payload: { text: "x" } }), stale, half)).toEqual({ kind: "stale", revision: 4 });
    expect(decide(entry({ kind: "delete", payload: null }), stale, half)).toEqual({ kind: "stale", revision: 4 });
  });

  it("a second stale_revision, or one without a usable revision, fails", () => {
    const stale = (current: unknown) => err("stale_revision", "refetch", { details: { current_revision: current } });
    const retried = entry({ kind: "edit", payload: { text: "x", expected_revision: 3 } });
    expect(decide(retried, stale(4), half)).toEqual({ kind: "fail" });
    for (const bad of [undefined, "4", 0, 1.5, -1, Number.NaN]) {
      expect(decide(entry({ kind: "edit", payload: { text: "x" } }), stale(bad), half)).toEqual({ kind: "fail" });
    }
  });

  it("stale_revision on any other kind fails", () => {
    expect(decide(entry({ kind: "reaction", payload: { emoji: "👍", present: true } }), err("stale_revision", "refetch", { details: { current_revision: 4 } }), half)).toEqual({ kind: "fail" });
  });

  it("message_deleted finishes an edit, delete, reaction or hide; an edit and a reaction are logged as dropped", () => {
    const gone = err("message_deleted", "refetch");
    expect(decide(entry({ kind: "edit" }), gone, half)).toEqual({ kind: "done", dropped: true });
    expect(decide(entry({ kind: "reaction" }), gone, half)).toEqual({ kind: "done", dropped: true });
    expect(decide(entry({ kind: "delete" }), gone, half)).toEqual({ kind: "done", dropped: false });
    expect(decide(entry({ kind: "hide_message" }), gone, half)).toEqual({ kind: "done", dropped: false });
    expect(decide(entry({ kind: "send" }), gone, half)).toEqual({ kind: "fail" });
    expect(decide(entry({ kind: "read" }), gone, half)).toEqual({ kind: "fail" });
  });

  it("upload_invalid_state on a send restarts its uploads and counts; elsewhere it fails", () => {
    const bad = err("upload_invalid_state", "refetch");
    expect(decide(entry(), bad, half)).toMatchObject({ kind: "retry", serverFailure: true, restartUploads: true });
    expect(decide(entry({ kind: "edit" }), bad, half)).toEqual({ kind: "fail" });
  });

  it("any other refetch code fails", () => {
    expect(decide(entry(), err("room_not_found", "refetch"), half)).toEqual({ kind: "fail" });
  });
});

describe("decide: upload codes", () => {
  it("a send retries a failed upload step as a counted failure; another kind fails", () => {
    for (const code of ["upload_failed", "upload_incomplete", "verification_mismatch"]) {
      expect(decide(entry(), err(code, "give_up"), half)).toMatchObject({ kind: "retry", serverFailure: true });
      expect(decide(entry({ kind: "edit" }), err(code, "give_up"), half)).toEqual({ kind: "fail" });
    }
  });
});
