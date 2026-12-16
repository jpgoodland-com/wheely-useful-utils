/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { act, renderHook } from "@testing-library/react";
import { THEMES, isTheme, themeAttribute } from "@/lib/themeShared";
import { applyTheme, readThemeCookie, resolveTheme, setTheme, useTheme, writeThemeCookie } from "@/lib/theme";

function mockSystem({ light }) {
  const listeners = new Set();
  const mql = {
    matches: light,
    addEventListener: (_e, fn) => listeners.add(fn),
    removeEventListener: (_e, fn) => listeners.delete(fn),
  };
  window.matchMedia = jest.fn(() => mql);
  return {
    listeners,
    change(next) {
      mql.matches = next;
      listeners.forEach((fn) => fn());
    },
  };
}

function clearCookie() {
  document.cookie = "theme=; Path=/; Max-Age=0";
}

beforeEach(() => {
  clearCookie();
  delete document.documentElement.dataset.theme;
  delete window.matchMedia;
});

describe("themeShared", () => {
  it("knows the three choices", () => {
    expect(THEMES).toEqual(["system", "light", "dark"]);
    expect(THEMES.every(isTheme)).toBe(true);
    expect([undefined, null, "", "sepia", 1, "LIGHT"].some(isTheme)).toBe(false);
  });

  it("maps a choice to the <html data-theme> value", () => {
    expect(themeAttribute("light")).toBe("light");
    expect(themeAttribute("dark")).toBe("dark");
    expect(themeAttribute("system")).toBeNull();
    expect(themeAttribute("<script>")).toBeNull();
    expect(themeAttribute(undefined)).toBeNull();
  });
});

describe("theme cookie", () => {
  it("defaults to system", () => {
    expect(readThemeCookie()).toBe("system");
  });

  it("round-trips a choice and ignores unknown values", () => {
    writeThemeCookie("light");
    expect(readThemeCookie()).toBe("light");
    writeThemeCookie("sepia");
    expect(readThemeCookie()).toBe("light");
    document.cookie = "theme=sepia; Path=/";
    expect(readThemeCookie()).toBe("system");
  });
});

describe("applyTheme / setTheme", () => {
  it("sets data-theme for light and dark and removes it for system", () => {
    applyTheme("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    applyTheme("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    applyTheme("system");
    expect(document.documentElement).not.toHaveAttribute("data-theme");
  });

  it("setTheme saves the cookie, applies it and notifies listeners", () => {
    const heard = jest.fn();
    window.addEventListener("themechange", heard);
    setTheme("light");
    expect(readThemeCookie()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(heard).toHaveBeenCalledTimes(1);
    setTheme("nope");
    expect(heard).toHaveBeenCalledTimes(1);
    window.removeEventListener("themechange", heard);
  });
});

describe("resolveTheme", () => {
  it("returns explicit choices as they are", () => {
    expect(resolveTheme("light")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
  });

  it("follows the OS for system, and falls back to dark without matchMedia", () => {
    expect(resolveTheme("system")).toBe("dark");
    mockSystem({ light: true });
    expect(resolveTheme("system")).toBe("light");
    window.matchMedia = () => { throw new Error("unsupported"); };
    expect(resolveTheme("system")).toBe("dark");
  });
});

describe("useTheme", () => {
  it("reads the saved choice and follows later changes", () => {
    writeThemeCookie("dark");
    const { result } = renderHook(() => useTheme());
    expect(result.current).toMatchObject({ theme: "dark", resolvedTheme: "dark" });
    act(() => result.current.setTheme("light"));
    expect(result.current).toMatchObject({ theme: "light", resolvedTheme: "light" });
  });

  it("tracks the OS setting while the choice is system, and stops listening on unmount", () => {
    const system = mockSystem({ light: false });
    const { result, unmount } = renderHook(() => useTheme());
    expect(result.current).toMatchObject({ theme: "system", resolvedTheme: "dark" });
    act(() => system.change(true));
    expect(result.current.resolvedTheme).toBe("light");
    unmount();
    expect(system.listeners.size).toBe(0);
  });
});
