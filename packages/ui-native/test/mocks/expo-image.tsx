// A stand-in for expo-image: a host "Image" element that keeps its props, so tests can read the
// source (uri and cacheKey), the transition and the handlers.
import { createElement } from "react";
import type { ReactElement } from "react";

export function Image(props: Record<string, unknown>): ReactElement {
  return createElement("Image", props);
}
