"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ChevronRight, Monitor, Moon, Sun } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useTheme } from "@/lib/theme";

const OPTIONS = [
  { value: "system", label: "System", hint: "Match your device's setting.", icon: Monitor },
  { value: "light", label: "Light", hint: "Dark text on a light background.", icon: Sun },
  { value: "dark", label: "Dark", hint: "Light text on a dark background.", icon: Moon },
];

export default function AppearanceSettingsPage() {
  const router = useRouter();
  const { user, loading, refreshUser } = useAuth();
  const { theme, resolvedTheme, setTheme } = useTheme();
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!loading && !user) router.push("/login");
  }, [user, loading, router]);

  const choose = async (value) => {
    // Apply at once on this device; saving to the account is best effort.
    setTheme(value);
    setMessage("");
    try {
      const res = await fetch("/api/auth/preferences", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ themePreference: value }),
      });
      if (!res.ok) throw new Error("save failed");
      await refreshUser();
      setMessage("Saved. Your choice will follow your account to other devices.");
    } catch {
      setMessage("Applied on this device, but we couldn't save it to your account. Try again later.");
    }
  };

  if (loading || !user) {
    return <div className="text-center mt-8">Loading...</div>;
  }

  return (
    <div>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings">Settings</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <span aria-current="page">Appearance</span>
      </nav>

      <div className="page-header">
        <h2>Appearance</h2>
      </div>

      <section className="glass-panel mb-8" style={{ padding: "1.5rem" }}>
        <fieldset className="theme-options">
          <legend className="form-label">Theme</legend>
          {OPTIONS.map(({ value, label, hint, icon: Icon }) => (
            <label key={value} className="theme-option">
              <input
                type="radio"
                name="theme"
                value={value}
                checked={theme === value}
                onChange={() => choose(value)}
                aria-labelledby={`theme-${value}-label`}
                aria-describedby={`theme-${value}-hint`}
              />
              <Icon size={20} aria-hidden="true" />
              <span>
                <strong id={`theme-${value}-label`}>{label}</strong>
                <span id={`theme-${value}-hint`} className="theme-option-hint">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
        {theme === "system" && (
          <p className="mt-4" style={{ fontSize: "0.9rem" }}>
            Your device is currently using the {resolvedTheme} theme.
          </p>
        )}
        <p role="status" aria-live="polite" className="mt-4" style={{ fontSize: "0.9rem", minHeight: "1.5em" }}>
          {message}
        </p>
      </section>
    </div>
  );
}
