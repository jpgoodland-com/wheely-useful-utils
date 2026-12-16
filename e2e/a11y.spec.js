const { default: AxeBuilder } = require("@axe-core/playwright");
const { test, expect } = require("./fixtures");

/**
 * WCAG 2.2 AA automated checks with axe-core, on every page in both themes.
 * axe finds roughly a third of WCAG issues; the manual checklist in
 * docs/accessibility.md covers the rest.
 */

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const THEMES = ["light", "dark"];

const PUBLIC_PAGES = ["/", "/login", "/signup", "/forgot-password", "/about", "/privacy"];

/** Same-origin JSON call from the page, as the app's own client code makes them. */
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }, { method, url, body });
}

async function setTheme(context, baseURL, theme) {
  await context.addCookies([{ name: "theme", value: theme, url: baseURL }]);
}

/** axe violations as short, readable strings (rule, impact, first targets). */
async function violations(page, { include } = {}) {
  let builder = new AxeBuilder({ page }).withTags(TAGS);
  if (include) builder = builder.include(include);
  const { violations: found } = await builder.analyze();
  return found.map((v) => `${v.id} (${v.impact}): ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
}

/**
 * Wait until every finite CSS animation and transition has finished, so axe
 * measures colours at rest. A fixed sleep isn't enough: on a busy CI runner
 * WebKit can still be part-way through a fade-in (opacity < 1) after 400ms,
 * which axe reports as low contrast. Infinite animations (spinners) are skipped.
 */
async function animationsDone(page) {
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
        .map((a) => a.finished.catch(() => {})),
    ),
  );
}

async function settle(page) {
  await page.waitForLoadState("networkidle");
  await animationsDone(page);
}

test.describe("accessibility (axe, WCAG 2.2 AA)", () => {
  for (const theme of THEMES) {
    test(`public pages, ${theme} theme`, async ({ page, context, baseURL }) => {
      await setTheme(context, baseURL, theme);
      for (const path of PUBLIC_PAGES) {
        await page.goto(path);
        await settle(page);
        expect.soft(await violations(page), `${path} (${theme})`).toEqual([]);
      }
    });

    test(`signed-in pages, ${theme} theme`, async ({ page, context, baseURL, user }) => {
      // ~150s of 180s on the CI mobile-safari shard; keep headroom.
      test.setTimeout(240_000);
      await setTheme(context, baseURL, theme);
      await page.goto("/dashboard");
      await expect(page.getByRole("heading", { name: `Welcome, ${user.name}` })).toBeVisible();
      const wheel = await api(page, "POST", "/api/wheels", {
        name: "Lunch",
        categories: [{ name: "Pizza", color: "#f87171" }, { name: "Tacos", color: "#fbbf24" }, { name: "Sushi", color: "#60a5fa" }],
      });
      expect(wheel.status).toBe(200);

      await page.goto("/features/capacity-planner");
      await page.getByRole("button", { name: "New plan" }).click();
      const dialog = page.getByRole("dialog", { name: "New team plan" });
      await expect(dialog).toBeVisible();
      await animationsDone(page);
      expect.soft(await violations(page, { include: '[role="dialog"]' }), `new plan dialog (${theme})`).toEqual([]);
      await dialog.getByLabel("Team name").fill("Platform");
      await dialog.getByRole("button", { name: "Create plan" }).click();
      await expect(page).toHaveURL(/\/features\/capacity-planner\/[^/]+$/);
      const planPath = new URL(page.url()).pathname;

      const paths = [
        "/dashboard", "/settings", "/settings/account", "/settings/appearance", "/settings/security",
        "/settings/organizations", "/features/wheel", `/features/wheel/${wheel.body.wheelId}`,
        "/features/coin-flip", "/features/capacity-planner", planPath, "/features/donate",
      ];
      for (const path of paths) {
        await page.goto(path);
        await settle(page);
        expect.soft(await violations(page), `${path} (${theme})`).toEqual([]);
      }
    });

    test(`admin usage metrics page, ${theme} theme`, async ({ page, context, baseURL, mfaAdmin }) => {
      await context.addCookies(mfaAdmin.cookies);
      await setTheme(context, baseURL, theme);
      await page.goto("/settings/admin/metrics");
      await expect(page.getByRole("table")).toHaveCount(2);
      await settle(page);
      expect.soft(await violations(page), `/settings/admin/metrics (${theme})`).toEqual([]);
    });
  }

  test("the phone menu, open", async ({ page, user }) => {
    await page.setViewportSize({ width: 375, height: 700 });
    await page.goto("/dashboard");
    await page.getByRole("button", { name: "Toggle menu" }).click();
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    expect(await violations(page)).toEqual([]);
  });

  test.describe("keyboard", () => {
    test.use({ reducedMotion: "reduce" });

    test("the skip link is the first stop and jumps to the main content", async ({ page, browserName }) => {
      // Safari only tabs to links when "Press Tab to highlight each item" is on.
      test.skip(browserName === "webkit", "WebKit skips links in the Tab order by default");
      await page.goto("/login");
      await page.keyboard.press("Tab");
      const skip = page.getByRole("link", { name: "Skip to main content" });
      await expect(skip).toBeFocused();
      await expect(skip).toBeInViewport();
      await page.keyboard.press("Enter");
      await expect(page.locator("main#main")).toBeFocused();
    });

    test("focused controls show a visible focus ring", async ({ page }) => {
      await page.goto("/login");
      const field = page.getByLabel("Email or Username");
      await field.focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(field).toBeFocused();
      const outline = await field.evaluate((el) => {
        const cs = getComputedStyle(el);
        return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth) };
      });
      expect(outline.style).not.toBe("none");
      expect(outline.width).toBeGreaterThanOrEqual(2);
    });

    test("the wheel spins and announces its result without a mouse", async ({ page, user }) => {
      await page.goto("/dashboard");
      await expect(page.getByRole("heading", { name: `Welcome, ${user.name}` })).toBeVisible();
      const wheel = await api(page, "POST", "/api/wheels", { name: "Keys", categories: [{ name: "Left" }, { name: "Right" }] });
      await page.goto(`/features/wheel/${wheel.body.wheelId}`);
      const spin = page.getByRole("button", { name: "SPIN IT" });
      await expect(spin).toBeEnabled();
      await spin.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("status").filter({ hasText: /The wheel landed on (Left|Right)\./ })).toHaveCount(1, { timeout: 20_000 });
    });

    test("a coin can be chosen and flipped without a mouse", async ({ page, user }) => {
      await page.goto("/features/coin-flip");
      const euro = page.getByRole("button", { name: /Euro/ });
      await euro.focus();
      await page.keyboard.press("Enter");
      await expect(euro).toHaveAttribute("aria-pressed", "true");
      const flip = page.getByRole("button", { name: "Flip Coin" });
      await flip.focus();
      await page.keyboard.press(" ");
      await expect(page.getByText("Total Flips: 1")).toBeVisible({ timeout: 15_000 });
    });
  });
});
