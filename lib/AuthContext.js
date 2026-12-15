"use client";

import { createContext, useCallback, useContext, useState, useEffect } from "react";
import { readThemeCookie, setTheme } from "@/lib/theme";

const AuthContext = createContext({ user: null, loading: true, loginStateLocally: () => {}, logoutLocally: () => {}, refreshUser: async () => null });

// Waits between attempts when the sign-in check itself fails.
export const AUTH_RETRY_DELAYS_MS = [500, 1000, 2000, 4000];

/**
 * The signed-in user (null when signed out). Throws when the check itself
 * fails (network error, aborted request, non-2xx such as a 429 or 500): that
 * says nothing about whether the user is signed in, so callers must not treat
 * it as signed out and send the user to /login.
 */
async function fetchSignedInUser() {
  const res = await fetch("/api/auth/me", { cache: "no-store" });
  if (!res.ok) throw new Error(`Sign-in check failed with ${res.status}`);
  const data = await res.json();
  return data?.user || null;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  // Ask the server who is signed in. A failed check is retried rather than
  // read as "signed out": otherwise a dropped request (Safari aborts fetches
  // as soon as a navigation starts, before the page unloads) or a 429 would
  // make every protected page redirect a signed-in user to /login. If the
  // page navigates away meanwhile, the pending retry simply never runs.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const signedIn = await fetchSignedInUser();
          if (cancelled) return;
          setUser(signedIn);
          setLoading(false);
          return;
        } catch {
          if (cancelled) return;
          if (attempt >= AUTH_RETRY_DELAYS_MS.length) {
            // Still unreachable after every retry: carry on as signed out so
            // pages can show the sign-in screen rather than spin forever.
            setLoading(false);
            return;
          }
          await wait(AUTH_RETRY_DELAYS_MS[attempt]);
          if (cancelled) return;
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // The theme saved on the account wins over this device's cookie, so a
  // choice follows the user to new devices. Signing out keeps the cookie.
  const accountTheme = user?.themePreference;
  useEffect(() => {
    if (accountTheme && accountTheme !== readThemeCookie()) setTheme(accountTheme);
  }, [accountTheme]);

  const loginStateLocally = (userData) => {
    setUser(userData);
  };

  // Re-reads the signed-in user from the server, e.g. after sign-in or after
  // MFA changes, so flags like mfaEnabled and adminMfaRequired are current.
  // A failed check keeps the current user rather than signing them out.
  const refreshUser = useCallback(async () => {
    try {
      const signedIn = await fetchSignedInUser();
      setUser(signedIn);
      return signedIn;
    } catch {
      return null;
    }
  }, []);

  const logoutLocally = () => {
    fetch("/api/auth/logout", { method: "POST" })
      .then(() => setUser(null));
  };

  return (
    <AuthContext.Provider value={{ user, loading, loginStateLocally, logoutLocally, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);
