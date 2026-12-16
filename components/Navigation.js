"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/lib/AuthContext";
import { LogOut, LayoutDashboard, Settings, Menu, X } from "lucide-react";

export function Navigation() {
  const { user, logoutLocally } = useAuth();
  const pathname = usePathname();
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPath, setMenuPath] = useState(pathname);
  const toggleRef = useRef(null);

  // The phone menu closes whenever the page changes (adjusting state during
  // render, so the old menu never paints on the new page).
  if (menuPath !== pathname) {
    setMenuPath(pathname);
    setMenuOpen(false);
  }

  // Escape closes the open menu and puts focus back on its button.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key !== "Escape") return;
      setMenuOpen(false);
      toggleRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [menuOpen]);

  const close = () => setMenuOpen(false);

  return (
    <header className="header">
      <Link href="/" className="logo">
        <span className="logo-mark" aria-hidden="true">🛠️</span> Wheely Useful Utils!
      </Link>

      <button
        ref={toggleRef}
        type="button"
        className="hamburger"
        onClick={() => setMenuOpen((open) => !open)}
        aria-label="Toggle menu"
        aria-expanded={menuOpen}
        aria-controls="site-nav"
      >
        {menuOpen ? <X size={24} aria-hidden="true" /> : <Menu size={24} aria-hidden="true" />}
      </button>

      <nav id="site-nav" aria-label="Main" className={`nav-links${menuOpen ? " nav-open" : ""}`}>
        {user ? (
          <>
            <span className="nav-link nav-greeting">
              Hi, {user.firstName || user.username}
            </span>
            <Link href="/dashboard" className="nav-link" onClick={close} aria-current={pathname === "/dashboard" ? "page" : undefined}>
              <LayoutDashboard size={20} aria-hidden="true" />
              Dashboard
            </Link>
            <Link href="/settings" className="nav-link" onClick={close} aria-current={pathname === "/settings" ? "page" : undefined}>
              <Settings size={20} aria-hidden="true" />
              Settings
            </Link>
            <button
              type="button"
              onClick={() => {
                logoutLocally();
                close();
              }}
              className="btn btn-outline nav-btn"
            >
              <LogOut size={16} aria-hidden="true" /> Logout
            </button>
          </>
        ) : (
          <>
            <Link href="/login" className="nav-link" onClick={close} aria-current={pathname === "/login" ? "page" : undefined}>
              Login
            </Link>
            <Link href="/signup" className="btn btn-primary nav-btn" onClick={close} aria-current={pathname === "/signup" ? "page" : undefined}>
              Sign Up
            </Link>
          </>
        )}
      </nav>
    </header>
  );
}
