// Theme values shared by the server (root layout, preferences route) and the
// client (lib/theme.js). No React or browser APIs here.

export const THEMES = ["system", "light", "dark"];
export const THEME_COOKIE = "theme";

export function isTheme(value) {
  return typeof value === "string" && THEMES.includes(value);
}

/**
 * The `data-theme` value for <html>, or null for "system" (and anything
 * unknown), which leaves the choice to `prefers-color-scheme` in CSS.
 */
export function themeAttribute(theme) {
  return theme === "light" || theme === "dark" ? theme : null;
}
