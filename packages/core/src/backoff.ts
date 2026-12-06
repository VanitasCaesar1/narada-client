// The connection backoff (see the design, "Connection"): 1 s doubling to 30 s, with full jitter.

import { retryDelaySeconds } from "./errors";
import type { NaradaError } from "./errors";

export const BACKOFF_START_MS = 1000;
export const BACKOFF_MAX_MS = 30_000;

/**
 * The wait before retry number `attempt` (1 for the first retry): a random value between 0 and the
 * current backoff, where the backoff is 1 s, 2 s, 4 s … up to 30 s. `random` returns [0, 1).
 */
export function backoffDelayMs(attempt: number, random: () => number): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.max(0, attempt - 1));
  return Math.floor(random() * ceiling);
}

/**
 * How long to wait after a failure: the backoff, or the wait the error names (`Retry-After`,
 * `details.retry_after`) when that is longer.
 */
export function retryWaitMs(attempt: number, random: () => number, error: NaradaError): number {
  return Math.max(backoffDelayMs(attempt, random), (retryDelaySeconds(error) ?? 0) * 1000);
}
