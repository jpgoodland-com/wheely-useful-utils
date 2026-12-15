/**
 * Theme guard: UI colours come from the tokens in app/globals.css, so a theme
 * only has to redefine those tokens. Raw hex/rgb/hsl values anywhere else in
 * the UI fail this test unless they are data (wheel slices, coin presets,
 * brand logos, canvas palettes) listed in ALLOWED below.
 *
 * Use `var(--token)` or `rgb(var(--token-rgb) / alpha)` instead.
 */
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const SCAN_DIRS = ["app", "components", "lib"];
const TOKEN_FILE = "app/globals.css";

// Files whose colours are content or data rather than UI styling.
const ALLOWED_FILES = [
  /^app\/api\//, // email templates and stored defaults
  /^app\/auth\/mock\//, // dev-only stand-in for third-party sign-in pages
  /^lib\/wheel\//, // canvas renderers and host palettes
  /^lib\/coinConstants\.js$/, // coin presets
  /^lib\/featureRegistry\.js$/, // dashboard card accents
];

// Individual data values allowed in otherwise themed files.
const ALLOWED_VALUES = {
  "components/SocialLoginButtons.js": ["#4285F4", "#34A853", "#FBBC05", "#EA4335", "#f25022", "#7fba00", "#00a4ef", "#ffb900"],
  "components/CoinFlipper.js": ["#3b82f6", "#ec4899", "#e5e5ec"],
  "app/features/coin-flip/page.js": ["#3b82f6", "#ec4899", "#e5e5ec"],
  "app/features/wheel/page.js": ["#3b82f6", "#ec4899", "#10b981", "#f87171", "#fbbf24", "#34d399", "#60a5fa", "#a78bfa", "#f472b6", "#ffffff"],
  "lib/wheels/validate.js": ["#ffffff"], // default slice colour stored on new categories
  "app/settings/page.js": ["#3b82f6", "#10b981", "#8b5cf6", "#06b6d4", "#ec4899"],
};

const RAW_COLOR = /(?<![&\w])#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(\s*[\d.]/g;

function listFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(rel));
    else if (/\.(js|jsx|css)$/.test(entry.name)) out.push(rel);
  }
  return out;
}

function rawColors(rel) {
  const allowed = new Set((ALLOWED_VALUES[rel] || []).map((v) => v.toLowerCase()));
  const found = [];
  fs.readFileSync(path.join(ROOT, rel), "utf8")
    .split("\n")
    .forEach((line, i) => {
      for (const match of line.matchAll(RAW_COLOR)) {
        if (!allowed.has(match[0].toLowerCase())) found.push(`${rel}:${i + 1}: ${line.trim()}`);
      }
    });
  return found;
}

describe("UI colours come from theme tokens", () => {
  const files = SCAN_DIRS.flatMap(listFiles).filter(
    (rel) => rel !== TOKEN_FILE && !ALLOWED_FILES.some((re) => re.test(rel))
  );

  it("scans the UI sources", () => {
    expect(files).toEqual(expect.arrayContaining(["components/Modal.module.css", "app/layout.js"]));
  });

  it("has no raw colour values outside app/globals.css", () => {
    expect(files.flatMap(rawColors)).toEqual([]);
  });

  it("only defines raw colours in the token block of app/globals.css", () => {
    const css = fs.readFileSync(path.join(ROOT, TOKEN_FILE), "utf8");
    const rules = css.slice(css.indexOf("* {\n  box-sizing"));
    expect(rules.match(RAW_COLOR) || []).toEqual([]);
  });
});
