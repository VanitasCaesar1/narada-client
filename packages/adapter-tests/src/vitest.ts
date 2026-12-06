// Binds SuiteHost to Vitest. Call it inside a describe block. Device hosts use ./plain instead, so
// they never import vitest.
import { test } from "vitest";
import type { SuiteHost } from "./host";

export function vitestHost(): SuiteHost {
  return {
    test(name, fn) {
      test(name, fn);
    },
  };
}
