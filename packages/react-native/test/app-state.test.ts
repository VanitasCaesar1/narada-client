import { afterEach, describe, expect, it, vi } from "vitest";
import { reactNativeAppState } from "../src/app-state";
import { reactNativeAdapter } from "../src";
import { AppState, listenerCount, resetReactNative, setAppState } from "./mocks/react-native";

afterEach(resetReactNative);

describe("appState", () => {
  it("is background in the background and active in every other state", () => {
    const state = reactNativeAppState();
    expect(state.get()).toBe("active");
    for (const [status, expected] of [
      ["background", "background"],
      ["inactive", "active"],
      ["unknown", "active"],
      ["extension", "active"],
      ["active", "active"],
    ] as const) {
      AppState.currentState = status;
      expect(state.get(), status).toBe(expected);
    }
    AppState.currentState = undefined as never; // Android, before the first event
    expect(state.get()).toBe("active");
  });

  it("tells a subscriber when the mapped state changes, and not for inactive on the way", () => {
    const state = reactNativeAppState();
    const cb = vi.fn();
    state.subscribe(cb);
    setAppState("inactive"); // the app switcher opens
    expect(cb).not.toHaveBeenCalled();
    setAppState("background");
    expect(cb).toHaveBeenCalledTimes(1);
    expect(state.get()).toBe("background");
    setAppState("background");
    expect(cb).toHaveBeenCalledTimes(1);
    setAppState("inactive"); // back from the background goes through inactive
    expect(cb).toHaveBeenCalledTimes(2);
    expect(state.get()).toBe("active");
    setAppState("active");
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it("starts from the state at subscribe time", () => {
    AppState.currentState = "background";
    const state = reactNativeAppState();
    const cb = vi.fn();
    state.subscribe(cb);
    setAppState("background");
    expect(cb).not.toHaveBeenCalled();
    setAppState("active");
    expect(cb).toHaveBeenCalledTimes(1);
  });

  it("keeps every subscriber on its own and stops calling one that unsubscribed", () => {
    const state = reactNativeAppState();
    const first = vi.fn();
    const second = vi.fn();
    const stop = state.subscribe(first);
    state.subscribe(second);
    expect(listenerCount()).toBe(2);
    stop();
    expect(listenerCount()).toBe(1);
    setAppState("background");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("the adapter's lifecycle settings", () => {
  it("asks the core to close the socket after 30 s in the background (the core's Connection owns the timer)", () => {
    const adapter = reactNativeAdapter();
    expect(adapter.backgroundSocketCloseMs).toBe(30_000);
    expect(adapter.appState.get()).toBe("active");
    setAppState("background");
    expect(adapter.appState.get()).toBe("background");
  });
});
