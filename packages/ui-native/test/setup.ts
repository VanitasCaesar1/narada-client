import { cleanup } from "@testing-library/react-native/pure";
import { afterEach } from "vitest";
import { resetReactNative } from "./mocks/react-native";

// vitest has no globals here, so testing-library cannot register its own cleanup.
afterEach(async () => {
  await cleanup();
  resetReactNative();
});
