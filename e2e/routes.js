// Discovers every Next.js App Router page and API route under app/ so
// e2e/global-setup.js warms all of them before tests start. Keeping this list
// automatic avoids warm-up drift: any unwarmed route compiled mid-run by a
// parallel worker stalls next dev and triggers Fast Refresh across open pages.
const fs = require("node:fs");
const path = require("node:path");

const ROUTE_FILES = new Set(["page.js", "route.js"]);

function walk(dir, acc) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, acc);
    else if (ROUTE_FILES.has(entry.name)) acc.push(full);
  }
}

/**
 * Converts a route file's directory (relative to app/) into a warm-up URL path.
 * Route groups like `(marketing)` are stripped; dynamic segments like `[orgId]`
 * or `[...slug]` become `warm-up` placeholders.
 */
function routePathFor(appDir, file) {
  const rel = path.relative(appDir, path.dirname(file));
  if (!rel || rel === ".") return "/";
  const segments = rel
    .split(path.sep)
    .filter((s) => !(s.startsWith("(") && s.endsWith(")")))
    .map((s) => (s.startsWith("[") && s.endsWith("]") ? "warm-up" : s));
  return "/" + segments.join("/");
}

/**
 * Returns every warm-up path under `appDir` (pages first, then API routes,
 * sorted). `/api/health` is omitted because Playwright's webServer readiness
 * check already hits it.
 */
function discoverAppRoutes(appDir = path.join(__dirname, "..", "app")) {
  const files = [];
  walk(appDir, files);
  const pages = new Set();
  const apis = new Set();
  for (const file of files) {
    const urlPath = routePathFor(appDir, file);
    if (urlPath === "/api/health") continue;
    if (urlPath.startsWith("/api/") || path.basename(file) === "route.js") apis.add(urlPath);
    else pages.add(urlPath);
  }
  return [...[...pages].sort(), ...[...apis].sort()];
}

module.exports = { discoverAppRoutes, routePathFor };
