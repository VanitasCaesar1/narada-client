import { describe, expect, it } from "vitest";
import * as kit from "../src";

// A new export is a reviewed change: apps and the native kit's twin depend on these names.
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
      "themeVars",
      "useNaradaTheme",
    ]);
  });
});
