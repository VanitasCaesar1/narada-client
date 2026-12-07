import { describe, expect, it } from "vitest";
import * as kit from "../src";

// A new export is a reviewed change: apps and the web kit's twin depend on these names. The list is
// the web kit's, plus useNaradaColors (native styles take values, not CSS variables) in place of
// themeVars (which only a stylesheet needs).
describe("the public API", () => {
  it("exports these names", () => {
    expect(Object.keys(kit).sort()).toEqual([
      "AttachmentGrid",
      "Composer",
      "ConnectionBanner",
      "InboxScreen",
      "MediaViewer",
      "MessageActions",
      "MessageBubble",
      "MessageList",
      "NaradaThemeProvider",
      "ReactionBar",
      "RoomRow",
      "RoomScreen",
      "TypingIndicator",
      "defaultTheme",
      "resolveTheme",
      "useNaradaColors",
      "useNaradaTheme",
    ]);
  });
});
