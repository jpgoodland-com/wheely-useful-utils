"use client";

import { useEffect, useState } from "react";
import { THEMES, THEME_COOKIE, isTheme, themeAttribute } from "./themeShared";

export { THEMES, THEME_COOKIE, isTheme, themeAttribute };

const LIGHT_QUERY = "(prefers-color-scheme: light)";

/** The saved choice ("system" | "light" | "dark") from the theme cookie. */
export function readThemeCookie() {
  if (typeof document === "undefined") return "system";
  const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${THEME_COOKIE}=([^;]*)`));
  const value = match ? decodeURIComponent(match[1]) : "system";
  return isTheme(value) ? value : "system";
}

/**
 * Saves the choice for a year. Not HttpOnly: it holds no secret, and the
 * root layout reads it on the server so the first paint is already themed.
 */
export function writeThemeCookie(theme) {
  if (typeof document === "undefined" || !isTheme(theme)) return;
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${THEME_COOKIE}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

/** Applies a choice to the page without a reload. */
export function applyTheme(theme) {
  if (typeof document === "undefined") return;
  const attr = themeAttribute(theme);
  if (attr) document.documentElement.dataset.theme = attr;
  else delete document.documentElement.dataset.theme;
  window.dispatchEvent(new CustomEvent("themechange", { detail: { theme } }));
}

/** Applies, persists in the cookie and notifies listeners in one step. */
export function setTheme(theme) {
  if (!isTheme(theme)) return;
  writeThemeCookie(theme);
  applyTheme(theme);
}

function systemPrefersLight() {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  try {
    return !!window.matchMedia(LIGHT_QUERY)?.matches;
  } catch {
    return false;
  }
}

/** "light" or "dark": the theme actually showing for a given choice. */
export function resolveTheme(theme) {
  if (theme === "light" || theme === "dark") return theme;
  return systemPrefersLight() ? "light" : "dark";
}

/**
 * The current choice and the theme it resolves to. Re-renders when the
 * choice changes (setTheme) or, for "system", when the OS setting changes.
 */
export function useTheme() {
  const [theme, setThemeState] = useState("system");
  const [resolved, setResolved] = useState("dark");

  useEffect(() => {
    const sync = () => {
      const current = readThemeCookie();
      setThemeState(current);
      setResolved(resolveTheme(current));
    };
    sync();
    window.addEventListener("themechange", sync);
    let mql = null;
    try {
      mql = typeof window.matchMedia === "function" ? window.matchMedia(LIGHT_QUERY) : null;
    } catch {
      mql = null;
    }
    mql?.addEventListener?.("change", sync);
    return () => {
      window.removeEventListener("themechange", sync);
      mql?.removeEventListener?.("change", sync);
    };
  }, []);

  return { theme, resolvedTheme: resolved, setTheme };
}
