// What the outbox does with an error (see the design, "Outbox": "Errors"): the catalog's action
// decides, with per-code rules for `refetch`. This module only decides; the scheduler applies the
// decision in one transaction.

import { OUTBOX_BACKOFF_MAX_MS, retryWaitMs } from "../backoff";
import type { NaradaError } from "../errors";
import { retryDelaySeconds } from "../errors";
import type { OutboxEntry } from "../store/types";
import type { EditPayload, DeletePayload } from "./entries";

/** An entry becomes `failed` after this many consecutive attempts that the server answered with a retryable error. */
export const SERVER_FAILURE_LIMIT = 10;

/** The codes of an upload step that start the file over (the one upload rule); they come from uploads.ts. */
const UPLOAD_CODES: ReadonlySet<string> = new Set(["upload_failed", "upload_incomplete", "verification_mismatch"]);

export type Decision =
  /** Try again after `waitMs`. `serverFailure`: the server answered, so the attempt counts toward the limit. `restartUploads`: the send's uploads start over. */
  | { kind: "retry"; waitMs: number; serverFailure: boolean; restartUploads?: boolean }
  /** `failed`; the dependants fail with `dependency_failed`; later sends of the room go on. */
  | { kind: "fail" }
  /** `done` with nothing to apply: the message is deleted. `dropped`: the write is lost (an edit or a reaction), and logged. */
  | { kind: "done"; dropped: boolean }
  /** `stale_revision`: try once more with the revision the server named. */
  | { kind: "stale"; revision: number }
  /** A sign-in problem: the entry waits, and the client handles the token (or the revoked device). */
  | { kind: "reauthenticate" };

/** The kinds on which `message_deleted` means "nothing left to do". */
const DELETED_IS_DONE: ReadonlySet<OutboxEntry["kind"]> = new Set(["edit", "delete", "reaction", "hide_message"]);

/** Whether the server answered with an error that counts toward `SERVER_FAILURE_LIMIT` (not a lost call, not a rate limit). */
function answeredByServer(error: NaradaError): boolean {
  return error.code !== "network_error" && error.action === "retry_backoff";
}

export function decide(entry: OutboxEntry, error: NaradaError, random: () => number): Decision {
  switch (error.action) {
    case "retry_backoff": {
      return { kind: "retry", waitMs: retryWaitMs(entry.attempts, random, error, OUTBOX_BACKOFF_MAX_MS), serverFailure: answeredByServer(error) };
    }
    case "retry_after": {
      const seconds = retryDelaySeconds(error);
      const waitMs = seconds === undefined ? retryWaitMs(entry.attempts, random, error, OUTBOX_BACKOFF_MAX_MS) : seconds * 1000;
      return { kind: "retry", waitMs, serverFailure: false };
    }
    case "resync": {
      // No route of the outbox answers with a resync code (they belong to /sync, /events and
      // /history), so there is nothing to resync; if one ever did, a retry costs nothing.
      return { kind: "retry", waitMs: retryWaitMs(entry.attempts, random, error, OUTBOX_BACKOFF_MAX_MS), serverFailure: false };
    }
    case "reauthenticate":
      return { kind: "reauthenticate" };
    case "refetch":
      return refetch(entry, error, random);
    case "fix_request":
    case "give_up":
      return entry.kind === "send" && UPLOAD_CODES.has(error.code)
        ? { kind: "retry", waitMs: retryWaitMs(entry.attempts, random, error, OUTBOX_BACKOFF_MAX_MS), serverFailure: true }
        : { kind: "fail" };
  }
}

/** The per-code rules for `refetch`. Nothing fetches: the contract has no single-message GET. */
function refetch(entry: OutboxEntry, error: NaradaError, random: () => number): Decision {
  switch (error.code) {
    case "stale_revision": {
      const current = (error.details as { current_revision?: unknown } | null)?.current_revision;
      const payload = entry.payload as Partial<EditPayload> | NonNullable<DeletePayload> | null;
      const retried = payload !== null && payload.expected_revision !== undefined;
      if ((entry.kind !== "edit" && entry.kind !== "delete") || retried || typeof current !== "number" || !Number.isInteger(current) || current < 1) {
        return { kind: "fail" };
      }
      return { kind: "stale", revision: current };
    }
    case "message_deleted":
      return DELETED_IS_DONE.has(entry.kind) ? { kind: "done", dropped: entry.kind === "edit" || entry.kind === "reaction" } : { kind: "fail" };
    case "upload_invalid_state":
      return entry.kind === "send"
        ? { kind: "retry", waitMs: retryWaitMs(entry.attempts, random, error, OUTBOX_BACKOFF_MAX_MS), serverFailure: true, restartUploads: true }
        : { kind: "fail" };
    default:
      return { kind: "fail" };
  }
}
