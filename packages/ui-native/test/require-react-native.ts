// Testing Library loads "react-native" with Node's own `require`, which neither Vite's aliases nor
// vi.mock reach. This setup file answers that one request with the stand-in from test/mocks, so it
// has to run before anything imports Testing Library.
import { createRequire } from "node:module";
import * as stand from "./mocks/react-native";

const Module = createRequire(import.meta.url)("node:module") as {
  _load(request: string, parent: unknown, isMain: boolean): unknown;
};
const load = Module._load.bind(Module);
Module._load = (request, parent, isMain) => (request === "react-native" ? stand : load(request, parent, isMain));
