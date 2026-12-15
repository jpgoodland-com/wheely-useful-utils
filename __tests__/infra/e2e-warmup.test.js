const fs = require("node:fs");
const path = require("node:path");
const { discoverAppRoutes, routePathFor } = require("../../e2e/routes");

const APP_DIR = path.resolve(__dirname, "../../app");

function countRouteFiles(dir) {
  let count = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) count += countRouteFiles(full);
    else if (entry.name === "page.js" || entry.name === "route.js") count++;
  }
  return count;
}

describe("e2e route warm-up discovery", () => {
  it("discovers every page.js and route.js under app/ except /api/health", () => {
    const routes = discoverAppRoutes(APP_DIR);
    // Every page.js / route.js maps to a unique route except /api/health (hit by webServer.url).
    expect(routes).toHaveLength(countRouteFiles(APP_DIR) - 1);
    expect(routes).not.toContain("/api/health");
    // No unresolved dynamic segments remain.
    for (const r of routes) {
      expect(r.startsWith("/")).toBe(true);
      expect(r).not.toMatch(/[\[\]()]/);
    }
    // Spot-check pages and API routes previously missed by the manual list.
    expect(routes).toEqual(
      expect.arrayContaining([
        "/",
        "/login/mfa",
        "/settings/appearance",
        "/settings/organizations/warm-up",
        "/api/auth/session",
        "/api/auth/sessions",
        "/api/auth/sessions/warm-up",
        "/api/auth/mfa/totp",
        "/api/orgs/warm-up",
        "/api/capacity-plans/warm-up/availability",
        "/api/coin-flip/toss",
        "/api/wheels/warm-up/spin",
      ])
    );
  });

  it("orders pages before API routes deterministically", () => {
    const routes = discoverAppRoutes(APP_DIR);
    const firstApi = routes.findIndex((r) => r.startsWith("/api/"));
    expect(firstApi).toBeGreaterThan(0);
    for (let i = firstApi; i < routes.length; i++) {
      expect(routes[i].startsWith("/api/") || routes[i].startsWith("/.well-known/")).toBe(true);
    }
  });

  it("strips route groups and replaces dynamic segments in routePathFor", () => {
    const root = "/repo/app";
    expect(routePathFor(root, "/repo/app/page.js")).toBe("/");
    expect(routePathFor(root, "/repo/app/(marketing)/pricing/page.js")).toBe("/pricing");
    expect(routePathFor(root, "/repo/app/api/orgs/[orgId]/members/[userId]/route.js")).toBe(
      "/api/orgs/warm-up/members/warm-up"
    );
    expect(routePathFor(root, "/repo/app/docs/[...slug]/page.js")).toBe("/docs/warm-up");
  });
});
