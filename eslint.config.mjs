import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import jsxA11y from "eslint-plugin-jsx-a11y";

const eslintConfig = defineConfig([
  ...nextVitals,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "coverage/**",
    "playwright-report/**",
    "test-results/**",
  ]),
  {
    rules: {
      "react-hooks/set-state-in-effect": "off",
    },
  },
  {
    // WCAG 2.2 AA: the full jsx-a11y recommended set (eslint-config-next
    // registers the plugin but only turns on a few of its rules).
    files: ["app/**/*.js", "components/**/*.js"],
    rules: {
      ...jsxA11y.flatConfigs.recommended.rules,
      // autoFocus is only used to move focus into something the user just
      // opened (an inline rename, a picker) or to the one field of a step
      // (the MFA code), which WCAG 2.4.3 expects. New uses need the same reason.
      "jsx-a11y/no-autofocus": "off",
      // Scrollable regions must be focusable so keyboard users can scroll
      // them (axe: scrollable-region-focusable); they carry role="region".
      "jsx-a11y/no-noninteractive-tabindex": ["error", { tags: [], roles: ["tabpanel", "region"], allowExpressionValues: true }],
      // Labels may wrap these components, which render the <input> inside.
      "jsx-a11y/label-has-associated-control": ["error", { controlComponents: ["DateField", "PasswordInput"], depth: 4 }],
    },
  },
  {
    // Playwright fixtures call `use()`, which isn't a React hook.
    files: ["e2e/**"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
    },
  },
]);

export default eslintConfig;
