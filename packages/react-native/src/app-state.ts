// `appState` for React Native: `background` while the app is in the background, `active` otherwise.
// iOS reports `inactive` for a moment on the way (the app switcher, a call, Control Center) and
// `extension`/`unknown` in other cases; none of them is a reason to give up the socket, so they all
// count as `active`. The core closes the socket after `backgroundSocketCloseMs` in `background`.

import { AppState } from "react-native";
import type { Subscribable } from "@narada/core/adapter";

/** The slice of React Native's `AppState` this module uses. */
export interface AppStateSource {
  readonly currentState: string | null | undefined;
  addEventListener(type: "change", listener: (state: string) => void): { remove(): void };
}

type State = "active" | "background";

const mapped = (state: string | null | undefined): State => (state === "background" ? "background" : "active");

export function reactNativeAppState(source: AppStateSource = AppState): Subscribable<State> {
  return {
    get: () => mapped(source.currentState),
    subscribe: (cb) => {
      // `inactive` and back to `active` is no change for the core: only a change of the mapped value calls it.
      let last = mapped(source.currentState);
      const subscription = source.addEventListener("change", (state) => {
        const next = mapped(state);
        if (next === last) return;
        last = next;
        cb();
      });
      return () => {
        subscription.remove();
      };
    },
  };
}
