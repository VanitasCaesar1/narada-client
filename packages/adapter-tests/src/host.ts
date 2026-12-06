/**
 * What a suite needs from its runner. Vitest, the plain runner and a device harness each bind it,
 * so a suite never imports a test framework.
 */
export interface SuiteHost {
  test(name: string, fn: () => Promise<void>): void;
}
