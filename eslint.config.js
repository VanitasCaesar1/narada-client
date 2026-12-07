import js from "@eslint/js";
import tseslint from "typescript-eslint";

// Import rules (design Goal 5, "Repository and tooling"):
//  - @narada/core and @narada/react cannot import react-native, react-dom or any adapter.
//  - The kits and the demo apps import only package entry points, never @narada/core/src/...
const adapters = ["@narada/web", "@narada/react-native", "@narada/nitro", "@narada/nitro-networking"];
const platformGroup = [
  "react-native",
  "react-native/*",
  "react-dom",
  "react-dom/*",
  ...adapters.flatMap((name) => [name, `${name}/*`]),
];

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "**/.turbo/**", "**/generated/**", ".server/**", ".server-min/**", "pnpm-lock.yaml"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["packages/core/src/**/*.{ts,tsx}", "packages/react/src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: platformGroup,
              message:
                "@narada/core and @narada/react are platform-neutral: they cannot import react-native, react-dom or an adapter.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "packages/ui-native/**/*.{ts,tsx}",
      "packages/ui-web/**/*.{ts,tsx}",
      "apps/demo-*/**/*.{ts,tsx}",
      "examples/**/*.{ts,tsx}",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              // The kit's stylesheet is the one subpath an app imports (design, Group 13).
              group: ["@narada/*/*", "!@narada/ui-web/styles.css", "@narada/*/src", "@narada/*/src/**"],
              message: "Import a @narada package by its entry point only, not a subpath or its src/ files.",
            },
            {
              group: [
                "**/packages/*/src/**",
                "**/packages/*/dist/**",
                "../*/src/**",
                "../../*/src/**",
                "../../../*/src/**",
              ],
              message: "Import a @narada package by its name, not by a relative path into another package.",
            },
          ],
        },
      ],
    },
  },
);
