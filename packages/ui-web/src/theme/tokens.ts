// The design tokens, one set for both kits (see the design, "UI kits", "Tokens"). The pixel sizes,
// font sizes and line heights below are this kit's defaults; the token names are the contract.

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
  /** Pixels. */
  fontSize: number;
  /** Pixels. */
  lineHeight: number;
  fontWeight: number;
}

export interface Motion {
  /** How long something takes to arrive, in milliseconds. */
  enterMs: number;
  /** How long it takes to leave: shorter than `enterMs`. */
  exitMs: number;
  /** How far a new message slides up, in pixels; reduced motion turns the slide into a fade. */
  distance: number;
  /** CSS timing function for arriving. */
  easeOut: string;
  /** CSS timing function for leaving. */
  easeIn: string;
  /** CSS timing function for a plain fade (reduced motion). */
  easeFade: string;
}

export interface NaradaTheme {
  colors: Record<ColorToken, ColorPair>;
  radii: Record<RadiusToken, number>;
  spacing: Record<SpacingToken, number>;
  type: {
    fontFamily: string;
    body: TextStyle;
    caption: TextStyle;
    title: TextStyle;
  };
  motion: Motion;
}

/** What an app passes: any token left out keeps its default. */
export interface NaradaThemeOverrides {
  colors?: Partial<Record<ColorToken, ColorPair>>;
  radii?: Partial<Record<RadiusToken, number>>;
  spacing?: Partial<Record<SpacingToken, number>>;
  type?: {
    fontFamily?: string;
    body?: Partial<TextStyle>;
    caption?: Partial<TextStyle>;
    title?: Partial<TextStyle>;
  };
  motion?: Partial<Motion>;
}

export const defaultTheme: NaradaTheme = {
  colors: {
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
  },
  radii: { bubble: 18, bubbleJoined: 6, input: 12, avatar: 999 },
  spacing: { xs: 4, s: 8, m: 12, l: 16, xl: 24 },
  type: {
    fontFamily: 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
    body: { fontSize: 15, lineHeight: 21, fontWeight: 400 },
    caption: { fontSize: 12, lineHeight: 16, fontWeight: 400 },
    title: { fontSize: 17, lineHeight: 24, fontWeight: 600 },
  },
  // "Crisp": enter is longer than exit, a short rise, no spring.
  motion: {
    enterMs: 200,
    exitMs: 120,
    distance: 8,
    easeOut: "cubic-bezier(0.22, 1, 0.36, 1)",
    easeIn: "cubic-bezier(0.4, 0, 1, 1)",
    easeFade: "cubic-bezier(0, 0, 0.58, 1)",
  },
};

/** The default theme with the app's overrides applied, token by token. */
export function resolveTheme(overrides: NaradaThemeOverrides = {}): NaradaTheme {
  const d = defaultTheme;
  return {
    colors: { ...d.colors, ...overrides.colors },
    radii: { ...d.radii, ...overrides.radii },
    spacing: { ...d.spacing, ...overrides.spacing },
    type: {
      fontFamily: overrides.type?.fontFamily ?? d.type.fontFamily,
      body: { ...d.type.body, ...overrides.type?.body },
      caption: { ...d.type.caption, ...overrides.type?.caption },
      title: { ...d.type.title, ...overrides.type?.title },
    },
    motion: { ...d.motion, ...overrides.motion },
  };
}

const px = (n: number): string => `${n}px`;

/**
 * The CSS custom properties of a theme, for the provider's wrapper element. Colors come as a light
 * and a dark value (`--narada-<name>-light`, `--narada-<name>-dark`); `styles.css` picks one from the
 * color scheme. Motion values go out under `--narada-t-*` and `styles.css` reads them back through
 * its own variables, so the reduced-motion rules can override them (an inline value would win).
 */
export function themeVars(theme: NaradaTheme): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [name, pair] of Object.entries(theme.colors)) {
    vars[`--narada-${name}-light`] = pair.light;
    vars[`--narada-${name}-dark`] = pair.dark;
  }
  for (const [name, value] of Object.entries(theme.radii)) vars[`--narada-radius-${name}`] = px(value);
  for (const [name, value] of Object.entries(theme.spacing)) vars[`--narada-space-${name}`] = px(value);
  vars["--narada-font-family"] = theme.type.fontFamily;
  for (const name of ["body", "caption", "title"] as const) {
    const style = theme.type[name];
    vars[`--narada-${name}-size`] = px(style.fontSize);
    vars[`--narada-${name}-line`] = px(style.lineHeight);
    vars[`--narada-${name}-weight`] = String(style.fontWeight);
  }
  const m = theme.motion;
  vars["--narada-t-enter"] = `${m.enterMs}ms`;
  vars["--narada-t-exit"] = `${m.exitMs}ms`;
  vars["--narada-t-distance"] = px(m.distance);
  vars["--narada-t-ease-out"] = m.easeOut;
  vars["--narada-t-ease-in"] = m.easeIn;
  vars["--narada-t-ease-fade"] = m.easeFade;
  return vars;
}
