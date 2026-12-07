// The token names and the default values both kits agree on (design, "UI kits", "Tokens"). What
// differs by platform (the font family, the motion curves) lives in each kit's own theme.

export type ColorToken =
  | "background"
  | "surface"
  | "text"
  | "textMuted"
  | "border"
  | "accent"
  | "onAccent"
  | "bubbleMine"
  | "onBubbleMine"
  | "bubbleTheirs"
  | "onBubbleTheirs"
  | "danger";

export interface ColorPair {
  light: string;
  dark: string;
}

export type RadiusToken = "bubble" | "bubbleJoined" | "input" | "avatar";
export type SpacingToken = "xs" | "s" | "m" | "l" | "xl";

export interface TextStyle {
  /** Pixels (points on native). */
  fontSize: number;
  /** Pixels (points on native). */
  lineHeight: number;
  fontWeight: number;
}

export type TextToken = "body" | "caption" | "title";

export const defaultColors: Record<ColorToken, ColorPair> = {
  background: { light: "#ffffff", dark: "#0f1115" },
  surface: { light: "#f3f4f6", dark: "#1a1d23" },
  text: { light: "#14161a", dark: "#f1f2f4" },
  textMuted: { light: "#5f6670", dark: "#9aa1ab" },
  border: { light: "#dfe2e6", dark: "#2b2f37" },
  accent: { light: "#2457d6", dark: "#6c9bff" },
  onAccent: { light: "#ffffff", dark: "#0f1115" },
  bubbleMine: { light: "#2457d6", dark: "#3b6be0" },
  onBubbleMine: { light: "#ffffff", dark: "#ffffff" },
  bubbleTheirs: { light: "#eceef1", dark: "#242830" },
  onBubbleTheirs: { light: "#14161a", dark: "#f1f2f4" },
  danger: { light: "#c42b1c", dark: "#ff6b5c" },
};

export const defaultRadii: Record<RadiusToken, number> = { bubble: 18, bubbleJoined: 6, input: 12, avatar: 999 };

export const defaultSpacing: Record<SpacingToken, number> = { xs: 4, s: 8, m: 12, l: 16, xl: 24 };

export const defaultText: Record<TextToken, TextStyle> = {
  body: { fontSize: 15, lineHeight: 21, fontWeight: 400 },
  caption: { fontSize: 12, lineHeight: 16, fontWeight: 400 },
  title: { fontSize: 17, lineHeight: 24, fontWeight: 600 },
};
