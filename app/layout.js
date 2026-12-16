import "./globals.css";
import { Navigation } from "@/components/Navigation";
import { AuthProvider } from "@/lib/AuthContext";
import { SessionTimeoutWarning } from "@/components/SessionTimeoutWarning";
import Link from "next/link";
import { connection } from "next/server";
import { cookies } from "next/headers";
import { THEME_COOKIE, themeAttribute } from "@/lib/themeShared";

export const metadata = {
  // Every route sets its own title (WCAG 2.4.2), shown as "Page · Wheely
  // Useful Utils!"; client pages do it from a sibling layout.js.
  title: { default: "Wheely Useful Utils!", template: "%s · Wheely Useful Utils!" },
  description: "A toolkit of randomised decision-making utilities — spin wheels, pick from lists, generate teams, and more.",
};

// Fit the device width, and never limit zooming (WCAG 1.4.4): no
// maximumScale or userScalable. colorScheme lets the browser theme native
// controls and scrollbars before CSS loads.
export const viewport = {
  width: "device-width",
  initialScale: 1,
  colorScheme: "light dark",
};

export default async function RootLayout({ children }) {
  // Render per request: the CSP nonce from proxy.js only reaches pages that
  // are rendered dynamically, never prerendered ones.
  await connection();
  // The saved theme is applied on the server, so the first paint is already
  // right and no inline script (which the CSP would block) is needed.
  // "system" renders no attribute and CSS follows prefers-color-scheme.
  const theme = themeAttribute((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html lang="en" data-theme={theme ?? undefined}>
      <body style={{ minHeight: "100vh", display: "flex", flexDirection: "column" }}>
        {/* WCAG 2.4.1: lets keyboard users jump past the header. */}
        <a href="#main" className="skip-link">Skip to main content</a>
        <AuthProvider>
          <Navigation />
          <main id="main" tabIndex={-1} style={{ flex: 1 }}>{children}</main>
          <footer className="site-footer">
            &copy; {new Date().getFullYear()} Wheely Useful Utils! <span aria-hidden="true">&bull;</span> <Link href="/about">About</Link> <span aria-hidden="true">&bull;</span> <Link href="/privacy">Privacy Policy</Link>
          </footer>
          <SessionTimeoutWarning />
        </AuthProvider>
      </body>
    </html>
  );
}
