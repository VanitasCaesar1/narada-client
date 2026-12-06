import { describe } from "vitest";
import { storeSuite } from "@narada/adapter-tests";
import { vitestHost } from "@narada/adapter-tests/vitest";
import { openMemoryStore, probeMemoryStore } from "../../src/store/memory";

describe("memory store conformance", () => {
  storeSuite(vitestHost(), openMemoryStore, { probe: probeMemoryStore, blobs: true });
});
