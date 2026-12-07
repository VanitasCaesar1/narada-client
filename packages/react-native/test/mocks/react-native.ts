// A stand-in for the part of `react-native` the adapter uses: `AppState` and `Platform`.

type Listener = (state: string) => void;
const listeners = new Set<Listener>();

export const AppState: {
  currentState: string;
  addEventListener(type: "change", listener: Listener): { remove(): void };
} = {
  currentState: "active",
  addEventListener(_type, listener) {
    listeners.add(listener);
    return {
      remove: () => {
        listeners.delete(listener);
      },
    };
  },
};

export const Platform: { OS: string } = { OS: "ios" };

/** Moves the app to `state` and tells every listener. */
export function setAppState(state: string): void {
  AppState.currentState = state;
  for (const listener of [...listeners]) listener(state);
}

export const listenerCount = (): number => listeners.size;

export function resetReactNative(): void {
  AppState.currentState = "active";
  Platform.OS = "ios";
  listeners.clear();
}
