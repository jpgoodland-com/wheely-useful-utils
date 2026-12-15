/**
 * Theme tokens in app/globals.css: the light theme's two copies (explicit
 * choice and "system") stay identical, and text tokens meet WCAG 2.2 AA
 * contrast (4.5:1) on the page background in both themes.
 */
const fs = require("fs");
const path = require("path");

const css = fs.readFileSync(path.resolve(__dirname, "../../app/globals.css"), "utf8");

function blockAfter(selector) {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`missing ${selector}`);
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return css.slice(css.indexOf("{", start) + 1, i);
  }
  throw new Error(`unclosed ${selector}`);
}

function declarations(block) {
  const out = {};
  for (const m of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const dark = declarations(blockAfter(":root"));
const lightExplicit = blockAfter(':root[data-theme="light"]');
const lightSystem = blockAfter(":root:not([data-theme])");
const light = { ...dark, ...declarations(lightExplicit) };

function luminance(hex) {
  const n = hex.replace("#", "");
  const full = n.length === 3 ? [...n].map((c) => c + c).join("") : n;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT_TOKENS = [
  "--text-main", "--text-muted", "--text-neutral", "--accent-text",
  "--accent-2-text", "--success-text", "--warning-text", "--danger-text", "--violet-text",
];

describe("theme tokens", () => {
  it("defines the light theme identically for an explicit choice and for system", () => {
    expect(declarations(lightSystem)).toEqual(declarations(lightExplicit));
    expect(lightSystem).toMatch(/color-scheme:\s*light/);
  });

  it("only overrides tokens that the dark theme defines", () => {
    const unknown = Object.keys(declarations(lightExplicit)).filter((k) => !(k in dark));
    expect(unknown).toEqual([]);
  });

  describe.each([["dark", dark], ["light", light]])("%s theme", (_name, tokens) => {
    it.each(TEXT_TOKENS)("%s has at least 4.5:1 contrast on the page", (token) => {
      expect(contrast(tokens[token], tokens["--surface-0"])).toBeGreaterThanOrEqual(4.5);
    });
  });

  describe.each([["dark", dark], ["light", light]])("%s theme", (_name, tokens) => {
    it("text on filled accent surfaces (buttons) has at least 4.5:1 contrast", () => {
      expect(contrast(tokens["--text-on-accent"], tokens["--accent-solid"])).toBeGreaterThanOrEqual(4.5);
      expect(contrast(tokens["--text-on-accent"], tokens["--accent-solid-hover"])).toBeGreaterThanOrEqual(4.5);
    });
  });
});
