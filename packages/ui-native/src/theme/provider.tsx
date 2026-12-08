import { createContext, useContext, useEffect, useMemo, useState } from "react";
import type { ReactElement, ReactNode } from "react";
import { AccessibilityInfo, Easing, StyleSheet, useColorScheme, View } from "react-native";
import type { StyleProp, TextStyle as NativeTextStyle, ViewStyle } from "react-native";
import { createDraftStore, useClient, useConnection } from "@narada/react";
import type { DraftStore } from "@narada/react";
import { colorsFor, resolveTheme } from "./tokens";
import type { ColorToken, NaradaTheme, NaradaThemeOverrides, TextStyle } from "./tokens";

export type ColorScheme = "light" | "dark" | "auto";

type EasingFunction = (value: number) => number;

interface ThemeContextValue {
  theme: NaradaTheme;
  drafts: DraftStore;
  /** The scheme in use: `auto` resolved to what the device is set to. */
  scheme: "light" | "dark";
  /** Each color token, for `scheme`. */
  colors: Record<ColorToken, string>;
  /** The user's "reduce motion" setting: slides become fades. */
  reduceMotion: boolean;
  easing: { out: EasingFunction; in: EasingFunction; fade: EasingFunction };
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);
ThemeContext.displayName = "NaradaTheme";

export interface NaradaThemeProviderProps {
  /** Token overrides; any token left out keeps its default. */
  theme?: NaradaThemeOverrides;
  /** `auto` (default) follows the device's appearance. */
  colorScheme?: ColorScheme;
  /** Style of the wrapper view. It fills its parent and paints the background token. */
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
}

/** Follows the device's "reduce motion" setting. */
function useReduceMotion(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isReduceMotionEnabled().then(
      (value) => {
        if (live) setOn(value);
      },
      () => undefined,
    );
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", setOn);
    return () => {
      live = false;
      subscription.remove();
    };
  }, []);
  return on;
}

/**
 * Resolves the tokens for the device's appearance and keeps the kit's draft store: one per client,
 * emptied when the user signs out. Wraps the kit's screens in a view that fills its parent. Goes
 * inside `NaradaProvider`.
 */
export function NaradaThemeProvider(props: NaradaThemeProviderProps): ReactElement {
  const { theme: overrides, colorScheme = "auto", style, children } = props;
  const client = useClient();
  const { state } = useConnection();
  const device = useColorScheme();
  const reduceMotion = useReduceMotion();
  const theme = useMemo(() => resolveTheme(overrides), [overrides]);
  const scheme = colorScheme === "auto" ? (device === "dark" ? "dark" : "light") : colorScheme;
  const colors = useMemo(() => colorsFor(theme, scheme), [theme, scheme]);
  // A new client is a new session: a draft of the last one must not show up in it.
  const drafts = useMemo(() => createDraftStore(), [client]);
  useEffect(() => {
    if (state === "signed_out") drafts.clearAll();
  }, [state, drafts]);
  const { easeOut, easeIn, easeFade } = theme.motion;
  const easing = useMemo(() => ({ out: Easing.bezier(...easeOut), in: Easing.bezier(...easeIn), fade: Easing.bezier(...easeFade) }), [easeOut, easeIn, easeFade]);
  const value = useMemo(() => ({ theme, drafts, scheme, colors, reduceMotion, easing }), [theme, drafts, scheme, colors, reduceMotion, easing]);
  return (
    <ThemeContext.Provider value={value}>
      <View style={[styles.root, { backgroundColor: colors.background }, style]}>{children}</View>
    </ThemeContext.Provider>
  );
}

const styles = StyleSheet.create({ root: { flex: 1 } });

export function useThemeContext(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (value === undefined) throw new Error("Narada UI components need a <NaradaThemeProvider> above them.");
  return value;
}

/** The resolved tokens, for a component of the app that needs a value in script. */
export function useNaradaTheme(): NaradaTheme {
  return useThemeContext().theme;
}

/**
 * The color of each token for the scheme in use, as one string each. The web kit has CSS custom
 * properties for this; native styles take values, so a replacement part reads them here.
 */
export function useNaradaColors(): Record<ColorToken, string> {
  return useThemeContext().colors;
}

/** The kit's draft store: the text of each room's composer. */
export function useDrafts(): DraftStore {
  return useThemeContext().drafts;
}

/** A React Native text style from a type token. */
export function textStyle(theme: NaradaTheme, token: "body" | "caption" | "title", color: string): NativeTextStyle {
  const t: TextStyle = theme.type[token];
  return {
    ...(theme.type.fontFamily === undefined ? {} : { fontFamily: theme.type.fontFamily }),
    fontSize: t.fontSize,
    lineHeight: t.lineHeight,
    fontWeight: String(t.fontWeight) as NativeTextStyle["fontWeight"],
    color,
  };
}
