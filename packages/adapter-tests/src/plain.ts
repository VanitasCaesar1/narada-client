// A sequential runner for SuiteHost with no dependencies: the native scenarios screen and the
// NitroUI harnesses use it to run a suite on a device.
import type { SuiteHost } from "./host";

export interface PlainResult {
  name: string;
  ok: boolean;
  error?: string;
}

export interface PlainRunner {
  host: SuiteHost;
  /** Runs the registered tests one after the other. A failure is a result, not a throw. */
  run(): Promise<PlainResult[]>;
}

export function plainRunner(): PlainRunner {
  const tests: { name: string; fn: () => Promise<void> }[] = [];
  return {
    host: {
      test(name, fn) {
        tests.push({ name, fn });
      },
    },
    async run() {
      const results: PlainResult[] = [];
      for (const { name, fn } of tests) {
        try {
          await fn();
          results.push({ name, ok: true });
        } catch (error) {
          results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }
      return results;
    },
  };
}
