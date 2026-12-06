import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NaradaProvider } from "@narada/react";
import type { Client } from "@narada/core";
import { Composer, defaultTheme, resolveTheme, themeVars } from "../src";
import type { ColorToken } from "../src";
import { fakeClient } from "./fake";

const css = readFileSync(join(process.cwd(), "src/styles.css"), "utf8");

function root(container: HTMLElement): HTMLElement {
  const el = container.querySelector<HTMLElement>(".narada-root");
  if (el === null) throw new Error("no wrapper");
  return el;
}

describe("NaradaThemeProvider", () => {
  it("sets every token as a CSS custom property on its wrapper", () => {
    const { wrapper } = fakeClient();
    const Wrapper = wrapper();
    const { container } = render(<Wrapper>child</Wrapper>);
    const style = root(container).style;
    for (const name of Object.keys(defaultTheme.colors) as ColorToken[]) {
      expect(style.getPropertyValue(`--narada-${name}-light`)).toBe(defaultTheme.colors[name].light);
      expect(style.getPropertyValue(`--narada-${name}-dark`)).toBe(defaultTheme.colors[name].dark);
    }
    expect(style.getPropertyValue("--narada-radius-bubble")).toBe("18px");
    expect(style.getPropertyValue("--narada-radius-bubbleJoined")).toBe("6px");
    expect(style.getPropertyValue("--narada-radius-input")).toBe("12px");
    expect(style.getPropertyValue("--narada-radius-avatar")).toBe("999px");
    expect(style.getPropertyValue("--narada-space-xs")).toBe("4px");
    expect(style.getPropertyValue("--narada-space-xl")).toBe("24px");
    expect(style.getPropertyValue("--narada-font-family")).toBe(defaultTheme.type.fontFamily);
    expect(style.getPropertyValue("--narada-title-size")).toBe("17px");
    expect(style.getPropertyValue("--narada-caption-line")).toBe("16px");
    expect(style.getPropertyValue("--narada-body-weight")).toBe("400");
    expect(style.getPropertyValue("--narada-t-enter")).toBe("200ms");
    expect(style.getPropertyValue("--narada-t-exit")).toBe("120ms");
  });

  it("keeps the defaults for a token the app leaves out", () => {
    const { wrapper } = fakeClient();
    const Wrapper = wrapper({ theme: { colors: { accent: { light: "#112233", dark: "#445566" } }, radii: { bubble: 4 }, type: { body: { fontSize: 20 } } } });
    const { container } = render(<Wrapper>child</Wrapper>);
    const style = root(container).style;
    expect(style.getPropertyValue("--narada-accent-light")).toBe("#112233");
    expect(style.getPropertyValue("--narada-accent-dark")).toBe("#445566");
    expect(style.getPropertyValue("--narada-radius-bubble")).toBe("4px");
    expect(style.getPropertyValue("--narada-radius-bubbleJoined")).toBe("6px");
    expect(style.getPropertyValue("--narada-body-size")).toBe("20px");
    expect(style.getPropertyValue("--narada-body-line")).toBe("21px");
    expect(style.getPropertyValue("--narada-text-light")).toBe(defaultTheme.colors.text.light);
  });

  it("follows the browser's color scheme unless told one", () => {
    const { wrapper } = fakeClient();
    const Auto = wrapper();
    const Dark = wrapper({ colorScheme: "dark" });
    expect(root(render(<Auto>a</Auto>).container).dataset["naradaScheme"]).toBe("auto");
    expect(root(render(<Dark>a</Dark>).container).dataset["naradaScheme"]).toBe("dark");
  });

  it("is the only way tokens reach a component: a component without it fails", () => {
    const { client } = fakeClient();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() =>
      render(
        <NaradaProvider client={client as Client}>
          <Composer roomId="room1" />
        </NaradaProvider>,
      ),
    ).toThrow(/NaradaThemeProvider/);
    spy.mockRestore();
  });

  it("themeVars gives a light and a dark value for each color, and resolveTheme fills gaps", () => {
    const vars = themeVars(resolveTheme({ spacing: { m: 10 } }));
    expect(vars["--narada-space-m"]).toBe("10px");
    expect(vars["--narada-space-l"]).toBe("16px");
    expect(Object.keys(vars).filter((k) => k.endsWith("-light"))).toHaveLength(12);
    expect(Object.keys(vars).filter((k) => k.endsWith("-dark"))).toHaveLength(12);
  });
});

describe("styles.css", () => {
  it("picks the light or the dark value of every color token", () => {
    for (const name of Object.keys(defaultTheme.colors)) {
      expect(css).toContain(`--narada-${name}: light-dark(var(--narada-${name}-light), var(--narada-${name}-dark));`);
    }
  });

  it("turns slides into fades under reduced motion", () => {
    const block = /@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}\n/.exec(css)?.[1] ?? "";
    expect(block).toContain("--narada-distance: 0px;");
    expect(block).toContain("--narada-scale: 1;");
    expect(block).toContain("--narada-enter-ease: var(--narada-t-ease-fade);");
    expect(block).toContain("animation-name: narada-fade-in;");
  });

  it("slides a new message by the distance token", () => {
    expect(css).toMatch(/\.narada-row-inner\[data-enter\] \{\s*animation: narada-rise-in var\(--narada-t-enter\)/);
    expect(/@keyframes narada-rise-in \{[^}]*\{[^}]*transform: translateY\(var\(--narada-distance\)\)/.test(css)).toBe(true);
  });

  it("has no idle or looping animation", () => {
    expect(css).not.toMatch(/infinite/);
  });

  it("does not animate tap feedback", () => {
    for (const selector of [".narada-button", ".narada-room-row", ".narada-reaction", ".narada-link", ".narada-more"]) {
      const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => (sel ?? "").split(",").some((s) => s.trim().startsWith(selector)));
      expect(rules.length).toBeGreaterThan(0);
      for (const [, , body] of rules) expect(body).not.toMatch(/transition|animation/);
    }
  });

  it("enters slower than it exits", () => {
    expect(defaultTheme.motion.enterMs).toBeGreaterThan(defaultTheme.motion.exitMs);
  });
});
