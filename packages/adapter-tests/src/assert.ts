// A small assertion kit, so the suites need no test framework. Every function throws on failure.

export class AssertionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssertionError";
  }
}

export function assert(condition: unknown, message = "assertion failed"): asserts condition {
  if (!condition) throw new AssertionError(message);
}

function show(value: unknown): string {
  if (typeof Blob !== "undefined" && value instanceof Blob) return `Blob(${value.size})`;
  try {
    return JSON.stringify(value, (_k, v: unknown) => (Object.is(v, -0) ? "-0" : v)) ?? String(value);
  } catch {
    return String(value);
  }
}

function same(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => same(v, b[i]));
  }
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => k in b && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

/** Deep equality for plain data (primitives compare with Object.is, so 0 and -0 differ). */
export function assertEqual(actual: unknown, expected: unknown, message?: string): void {
  if (!same(actual, expected)) {
    throw new AssertionError(`${message ?? "values differ"}\n  expected: ${show(expected)}\n  actual:   ${show(actual)}`);
  }
}

/** Awaits `promise`, which must reject. Returns the error, after `check` accepts it when given. */
export async function assertRejects(
  promise: Promise<unknown>,
  check?: (error: unknown) => boolean,
  message = "expected the promise to reject",
): Promise<unknown> {
  let failure: { error: unknown } | undefined;
  try {
    await promise;
  } catch (error) {
    failure = { error };
  }
  if (failure === undefined) throw new AssertionError(message);
  if (check !== undefined && !check(failure.error)) {
    throw new AssertionError(`${message}: it rejected with ${show(failure.error)}`);
  }
  return failure.error;
}
