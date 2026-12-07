import { act, render, screen } from "@testing-library/react-native/pure";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StyleSheet, Text } from "react-native";
import { defaultColors, defaultRadii, defaultSpacing, defaultText } from "@narada/ui-shared";
import { NaradaProvider } from "@narada/react";
import { NaradaThemeProvider, defaultTheme, resolveTheme, useNaradaColors, useNaradaTheme } from "../src";
import { fakeClient } from "./fake";
import { setColorScheme, setReduceMotion } from "./mocks/react-native";
import { useThemeContext } from "../src/theme/provider";
import { colorsFor } from "../src/theme/tokens";

afterEach(() => vi.useRealTimers());

function Probe(): ReturnType<typeof Text> {
  const colors = useNaradaColors();
  const theme = useNaradaTheme();
  const { scheme, reduceMotion } = useThemeContext();
  return <Text testID="probe">{`${scheme}|${colors.background}|${theme.radii.bubble}|${reduceMotion}`}</Text>;
}

function mount(props: Parameters<typeof NaradaThemeProvider>[0] = {}) {
  const fake = fakeClient();
  return render(
    <NaradaProvider client={fake.client}>
      <NaradaThemeProvider {...props}>
        <Probe />
      </NaradaThemeProvider>
    </NaradaProvider>,
  );
}

describe("NaradaThemeProvider", () => {
  it("resolves each color token for the device's appearance", async () => {
    setColorScheme("dark");
    await mount();
    expect(screen.getByTestId("probe").props["children"]).toBe(`dark|${defaultColors.background.dark}|18|false`);
  });

  it("follows the device unless told a scheme, and treats no preference as light", async () => {
    setColorScheme("dark");
    await mount({ colorScheme: "light" });
    expect(String(screen.getByTestId("probe").props["children"]).startsWith("light|")).toBe(true);
    await screen.unmount();
    setColorScheme(null);
    await mount();
    expect(String(screen.getByTestId("probe").props["children"]).startsWith("light|")).toBe(true);
  });

  it("keeps the defaults for a token the app leaves out", async () => {
    await mount({ theme: { radii: { bubble: 4 }, colors: { background: { light: "#fafafa", dark: "#050505" } } } });
    expect(screen.getByTestId("probe").props["children"]).toBe("light|#fafafa|4|false");
  });

  it("paints the background token on a wrapper that fills its parent", async () => {
    const { toJSON } = await mount({ theme: { colors: { background: { light: "#fafafa", dark: "#050505" } } } });
    const root = toJSON() as unknown as { props: { style: unknown } };
    expect(StyleSheet.flatten(root.props.style as never)).toMatchObject({ flex: 1, backgroundColor: "#fafafa" });
  });

  it("follows the system's reduce-motion setting, before and after it changes", async () => {
    setReduceMotion(true);
    await mount();
    expect(String(screen.getByTestId("probe").props["children"]).endsWith("|true")).toBe(true);
    await act(async () => setReduceMotion(false));
    expect(String(screen.getByTestId("probe").props["children"]).endsWith("|false")).toBe(true);
  });

  it("is the only way tokens reach a component: a component without it fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(render(<Probe />)).rejects.toThrow("NaradaThemeProvider");
    error.mockRestore();
  });
});

describe("tokens", () => {
  it("has the web kit's token names, with the shared defaults", () => {
    expect(defaultTheme.colors).toEqual(defaultColors);
    expect(defaultTheme.radii).toEqual(defaultRadii);
    expect(defaultTheme.spacing).toEqual(defaultSpacing);
    expect(defaultTheme.type.body).toEqual(defaultText.body);
    expect(Object.keys(defaultTheme.colors).sort()).toEqual(
      ["accent", "background", "border", "bubbleMine", "bubbleTheirs", "danger", "onAccent", "onBubbleMine", "onBubbleTheirs", "surface", "text", "textMuted"],
    );
    expect(Object.keys(defaultTheme.radii).sort()).toEqual(["avatar", "bubble", "bubbleJoined", "input"]);
    expect(Object.keys(defaultTheme.spacing)).toEqual(["xs", "s", "m", "l", "xl"]);
  });

  it("resolveTheme fills gaps token by token, and colorsFor picks the scheme", () => {
    const theme = resolveTheme({ type: { body: { fontSize: 20 } }, spacing: { m: 10 } });
    expect(theme.type.body).toEqual({ ...defaultText.body, fontSize: 20 });
    expect(theme.type.title).toEqual(defaultText.title);
    expect(theme.spacing).toEqual({ ...defaultSpacing, m: 10 });
    expect(colorsFor(theme, "dark").text).toBe(defaultColors.text.dark);
    expect(colorsFor(theme, "light").text).toBe(defaultColors.text.light);
  });

  it("uses the system font unless the app names one", () => {
    expect(resolveTheme().type.fontFamily).toBeUndefined();
    expect(resolveTheme({ type: { fontFamily: "Inter" } }).type.fontFamily).toBe("Inter");
  });

  it("enters slower than it exits, and has one short rise", () => {
    const { motion } = defaultTheme;
    expect(motion.enterMs).toBeGreaterThan(motion.exitMs);
    expect(motion.distance).toBeLessThanOrEqual(12);
  });
});
