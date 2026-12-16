const { test, expect, signIn, waitForHydration } = require("./fixtures");

const htmlTheme = (page) => page.locator("html").getAttribute("data-theme");
const pageBackground = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);

const DARK_BG = "rgb(11, 15, 25)";
const LIGHT_BG = "rgb(248, 250, 252)";

// Saving a choice is a PATCH the radio's onChange sends, and "Saved" only
// appears after that response and a user refresh both land. Waiting for the
// response itself (rather than polling the status) proves the save was sent
// and succeeded; an empty status alone could not tell a slow save from a click
// lost before hydration.
const isThemeSave = (r) => r.request().method() === "PATCH" && r.url().endsWith("/api/auth/preferences");

test.describe("theme", () => {
  test("system follows the device setting when nothing is chosen", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/login");
    expect(await htmlTheme(page)).toBeNull();
    expect(await pageBackground(page)).toBe(LIGHT_BG);

    await page.emulateMedia({ colorScheme: "dark" });
    expect(await pageBackground(page)).toBe(DARK_BG);
  });

  test("a choice applies at once and is rendered by the server on reload", async ({ page, user }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/settings/appearance");
    const light = page.getByRole("radio", { name: "Light" });
    await waitForHydration(light);
    // The save can only go out from React's onChange, so it cannot be sent
    // before hydration; register the wait before clicking so a reply that
    // lands during the checks below is still caught.
    const save = page.waitForResponse(isThemeSave);
    await light.check();

    // The choice applies on this device before anything is saved.
    expect(await htmlTheme(page)).toBe("light");
    expect(await pageBackground(page)).toBe(LIGHT_BG);

    expect((await save).ok(), "the theme save should succeed").toBe(true);
    await expect(page.getByRole("status")).toContainText("Saved");

    // The server HTML already carries the theme, so there's no dark flash.
    const html = await (await page.request.get("/settings/appearance")).text();
    expect(html).toMatch(/<html[^>]*data-theme="light"/);

    await page.reload();
    expect(await htmlTheme(page)).toBe("light");
    await expect(page.getByRole("radio", { name: "Light" })).toBeChecked();
  });

  test("the account's choice follows the user to a new browser", async ({ page, user, browser, baseURL, clientHeaders }) => {
    await page.goto("/settings/appearance");
    const dark = page.getByRole("radio", { name: "Dark" });
    await waitForHydration(dark);
    const save = page.waitForResponse(isThemeSave);
    await dark.check();
    expect((await save).ok(), "the theme save should succeed").toBe(true);
    await expect(page.getByRole("status")).toContainText("Saved");

    const fresh = await browser.newContext({ baseURL, colorScheme: "light", extraHTTPHeaders: clientHeaders });
    try {
      const other = await fresh.newPage();
      await signIn(other, user.email, clientHeaders);
      await other.goto("/dashboard");
      await expect.poll(() => htmlTheme(other)).toBe("dark");
      expect(await pageBackground(other)).toBe(DARK_BG);
    } finally {
      await fresh.close();
    }
  });
});
