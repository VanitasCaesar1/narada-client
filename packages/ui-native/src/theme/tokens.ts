// The design tokens, one set for both kits (see the design, "UI kits", "Tokens"). The token names
// are the contract and match @narada/ui-web's; the values below are this kit's defaults. Sizes are
// density-independent points. What differs from the web kit is only what a platform has to say
// differently: the font family (the system font here) and the easing curves (Bezier points here,
// CSS timing functions there).

import { defaultColors, defaultRadii, defaultSpacing, defaultText } from "@narada/ui-shared";

// Declared here, not re-exported from @narada/ui-shared: that package is bundled into this one, and
// these are the public declarations. The defaults below are checked against them.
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
  /** Points. */
  fontSize: number;
  /** Points. */
  lineHeight: number;
  fontWeight: number;
}

/** A cubic Bezier easing as its two control points: x1, y1, x2, y2. */
export type Bezier = readonly [number, number, number, number];

export interface Motion {
  /** How long something takes to arrive, in milliseconds. */
  enterMs: number;
  /** How long it takes to leave: shorter than `enterMs`. */
  exitMs: number;
  /** How far a new message slides up, in points; reduced motion turns the slide into a fade. */
  distance: number;
  /** Easing for arriving. */
  easeOut: Bezier;
  /** Easing for leaving. */
  easeIn: Bezier;
  /** Easing for a plain fade (reduced motion). */
  easeFade: Bezier;
}

export interface NaradaTheme {
  colors: Record<ColorToken, ColorPair>;
  radii: Record<RadiusToken, number>;
  spacing: Record<SpacingToken, number>;
  type: {
    /** `undefined` is the platform's system font. */
    fontFamily: string | undefined;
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
  colors: defaultColors,
  radii: defaultRadii,
  spacing: defaultSpacing,
  type: {
    fontFamily: undefined,
    ...defaultText,
  },
  // "Crisp": enter is longer than exit, a short rise, no spring.
  motion: {
    enterMs: 200,
    exitMs: 120,
    distance: 8,
    easeOut: [0.22, 1, 0.36, 1],
    easeIn: [0.4, 0, 1, 1],
    easeFade: [0, 0, 0.58, 1],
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

/** The color of each token for one color scheme. */
export function colorsFor(theme: NaradaTheme, scheme: "light" | "dark"): Record<ColorToken, string> {
  const out = {} as Record<ColorToken, string>;
  for (const [name, pair] of Object.entries(theme.colors) as [ColorToken, ColorPair][]) out[name] = pair[scheme];
  return out;
}
