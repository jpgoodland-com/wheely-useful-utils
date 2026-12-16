const crypto = require("node:crypto");
const { test, expect, newContext, signIn } = require("./fixtures");

/**
 * WCAG 1.4.10 Reflow: at 320 CSS px wide (1280px at 400% zoom) every page
 * fits without scrolling sideways. Wide data (the capacity grid) may scroll
 * inside its own region, never the page.
 */

const WIDTHS = [320, 768, 1024, 1440];

/** Same-origin JSON call from the page, as the app's own client code makes them. */
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }, { method, url, body });
}

async function createPlan(page, name) {
  await page.goto("/features/capacity-planner");
  await page.getByRole("button", { name: "New plan" }).click();
  const dialog = page.getByRole("dialog", { name: "New team plan" });
  await dialog.getByLabel("Team name").fill(name);
  await dialog.getByRole("button", { name: "Create plan" }).click();
  await expect(page).toHaveURL(/\/features\/capacity-planner\/[^/]+$/);
  return new URL(page.url()).pathname;
}

/**
 * Elements that stick out past the right edge of the viewport, ignoring
 * anything inside a scroll container (which is allowed to be wider).
 */
function overflowReport(page) {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const scrollsInside = (el) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const { overflowX } = getComputedStyle(p);
        if (overflowX === "auto" || overflowX === "scroll" || overflowX === "hidden") return true;
      }
      return false;
    };
    const offenders = [];
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.right <= vw + 1 || scrollsInside(el)) continue;
      offenders.push(`${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}.${String(el.className).split(" ")[0]} right=${Math.round(r.right)}`);
    }
    return { pageWidth: document.documentElement.scrollWidth, viewport: vw, offenders: offenders.slice(0, 8) };
  });
}

/**
 * Load each page once, then sweep the widths by resizing it. Nothing in the app
 * reads the viewport width from script (the only matchMedia queries are colour
 * scheme and reduced motion), so all reflow is CSS and a resized page lays out
 * exactly as a fresh load at that width would. Reloading every page at every
 * width cost 4x the loads, which ran past the per-test budget on the
 * CI WebKit runners.
 */
async function checkWidths(page, path, { networkidle = true } = {}) {
  await page.setViewportSize({ width: WIDTHS[0], height: 800 });
  await page.goto(path);
  if (networkidle) await page.waitForLoadState("networkidle");
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    const report = await overflowReport(page);
    expect.soft(report, `${path} at ${width}px`).toMatchObject({ pageWidth: report.viewport });
  }
}

test.describe("reflow", () => {
  test("public pages fit every width without sideways scrolling", async ({ page }) => {
    for (const path of ["/", "/login", "/signup", "/forgot-password", "/about", "/privacy"]) {
      await checkWidths(page, path, { networkidle: false });
    }
  });

  test("signed-in pages fit every width without sideways scrolling", async ({ page, user }) => {
    test.setTimeout(180_000);
    await page.goto("/dashboard");
    // Let the page finish its own sign-in check before navigating on.
    await expect(page.getByRole("heading", { name: `Welcome, ${user.name}` })).toBeVisible();
    const wheel = await api(page, "POST", "/api/wheels", {
      name: "A wheel with a fairly long name to test wrapping",
      categories: [{ name: "Pizza" }, { name: "A category with a long name" }, { name: "Tacos" }],
    });
    expect(wheel.status).toBe(200);
    const planPath = await createPlan(page, "Platform team");

    const paths = [
      "/dashboard", "/settings", "/settings/account", "/settings/appearance", "/settings/security",
      "/settings/organizations", "/features/wheel", `/features/wheel/${wheel.body.wheelId}`,
      "/features/coin-flip", "/features/capacity-planner", planPath,
    ];
    for (const path of paths) await checkWidths(page, path);
  });

  test("the admin usage metrics page fits every width", async ({ browser, baseURL, page, context, mfaAdmin }) => {
    // The admin user list shows every account in the database, so seed one
    // whose email has no line-break opportunity at all (no hyphen, space or
    // slash). Without it the check would depend on which accounts other specs
    // happened to create first.
    const headers = { "x-forwarded-for": `10.${Array.from(crypto.randomBytes(3)).join(".")}` };
    const other = await newContext(browser, { baseURL, extraHTTPHeaders: headers });
    await signIn(await other.newPage(), `reflow${crypto.randomBytes(16).toString("hex")}@example.com`, headers);
    await other.close();

    await context.addCookies(mfaAdmin.cookies);
    for (const path of ["/settings/admin", "/settings/admin/metrics"]) await checkWidths(page, path);
  });

  test("the capacity grid scrolls inside its own labelled region", async ({ page, user }) => {
    await createPlan(page, "Scroll team");
    await page.setViewportSize({ width: 320, height: 800 });
    await page.reload();
    const region = page.getByRole("region", { name: /capacity/i }).first();
    await expect(region).toBeVisible();
    await expect(region).toHaveAttribute("tabindex", "0");
    expect(["auto", "scroll"]).toContain(await region.evaluate((el) => getComputedStyle(el).overflowX));
  });
});
