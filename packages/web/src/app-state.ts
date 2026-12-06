// `appState` for the web: `background` while the page is hidden (`visibilitychange`), `active` otherwise.

import type { Subscribable } from "@narada/core/adapter";

/** The slice of `document` this module uses. */
export interface VisibilitySource {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** A page with no `document` (server rendering, a worker) is always `active`. */
export function webAppState(source: VisibilitySource | undefined = (globalThis as { document?: VisibilitySource }).document): Subscribable<"active" | "background"> {
  return {
    get: () => (source?.visibilityState === "hidden" ? "background" : "active"),
    subscribe: (cb) => {
      source?.addEventListener("visibilitychange", cb);
      return () => {
        source?.removeEventListener("visibilitychange", cb);
      };
    },
  };
}
