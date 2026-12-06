import { cleanup } from "@testing-library/react";
import { afterEach } from "vitest";

// vitest has no globals here, so testing-library cannot register its own cleanup.
afterEach(() => cleanup());
