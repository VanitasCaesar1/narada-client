import { createContext, useContext, useEffect, useMemo } from "react";
import type { CSSProperties, ReactElement, ReactNode } from "react";
import { createPortal } from "react-dom";
import { createDraftStore, useClient, useConnection } from "@narada/react";
import type { DraftStore } from "@narada/react";
import { resolveTheme, themeVars } from "./tokens";
import type { NaradaTheme, NaradaThemeOverrides } from "./tokens";

export type ColorScheme = "light" | "dark" | "auto";

interface ThemeContextValue {
  theme: NaradaTheme;
  drafts: DraftStore;
  scheme: ColorScheme;
  /** The tokens as CSS custom properties, for `Overlay`'s own wrapper. */
  style: CSSProperties;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);
ThemeContext.displayName = "NaradaTheme";

export interface NaradaThemeProviderProps {
  /** Token overrides; any token left out keeps its default. */
  theme?: NaradaThemeOverrides;
  /** `auto` (default) follows the browser's color scheme. */
  colorScheme?: ColorScheme;
  className?: string;
  children?: ReactNode;
}

/**
 * Puts the tokens on a wrapper element as CSS custom properties, and keeps the kit's draft store:
 * one per client, emptied when the user signs out. Goes inside `NaradaProvider`; import
 * `@narada/ui-web/styles.css` once.
 */
export function NaradaThemeProvider(props: NaradaThemeProviderProps): ReactElement {
  const { theme: overrides, colorScheme = "auto", className, children } = props;
  const client = useClient();
  const { state } = useConnection();
  const theme = useMemo(() => resolveTheme(overrides), [overrides]);
  const style = useMemo(() => themeVars(theme) as CSSProperties, [theme]);
  // A new client is a new session: a draft of the last one must not show up in it.
  const drafts = useMemo(() => createDraftStore(), [client]);
  useEffect(() => {
    if (state === "signed_out") drafts.clearAll();
  }, [state, drafts]);
  const value = useMemo(() => ({ theme, drafts, scheme: colorScheme, style }), [theme, drafts, colorScheme, style]);
  return (
    <ThemeContext.Provider value={value}>
      <div className={className === undefined ? "narada-root" : `narada-root ${className}`} data-narada-scheme={colorScheme} style={style}>
        {children}
      </div>
    </ThemeContext.Provider>
  );
}

function useThemeContext(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (value === undefined) throw new Error("Narada UI components need a <NaradaThemeProvider> above them.");
  return value;
}

/** The resolved tokens, for a component of the app that needs a value in script (a canvas, a chart). */
export function useNaradaTheme(): NaradaTheme {
  return useThemeContext().theme;
}

/** The kit's draft store: the text of each room's composer. */
export function useDrafts(): DraftStore {
  return useThemeContext().drafts;
}

/**
 * Draws `children` in a wrapper of its own at the end of `<body>`, with the same tokens: a dialog
 * must not sit inside a scrolling or transformed ancestor, which would clip a fixed position.
 */
export function Overlay(props: { children: ReactNode }): ReactElement {
  const { scheme, style } = useThemeContext();
  return createPortal(
    <div className="narada-root narada-overlay" data-narada-scheme={scheme} style={style}>
      {props.children}
    </div>,
    document.body,
  );
}
