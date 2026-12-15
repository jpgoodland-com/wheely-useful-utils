const { default: AxeBuilder } = require("@axe-core/playwright");
const { test, expect } = require("./fixtures");

/**
 * WCAG 2.2.1 Timing Adjustable: the warning before the idle timeout, against
 * the real server. Waiting out a 30-minute timeout isn't practical, so status
 * checks are faked ("a minute left", "signed out"); extending, and every check
 * after the first in the first test, go to the real /api/auth/session. The
 * re-auth that restarts the 12-hour window is tested at the route level
 * (__tests__/api/auth/sessions.test.js).
 */

async function fakeStatus(page, status, { once = true } = {}) {
  let faked = false;
  await page.route("**/api/auth/session", async (route) => {
    if (route.request().method() !== "GET" || (once && faked)) return route.fallback();
    faked = true;
    await route.fulfill({ json: status });
  });
}

test.describe("session timeout warning", () => {
  test("warns before the session ends and 'Stay signed in' extends it", async ({ page, user }) => {
    await fakeStatus(page, { signedIn: true, expiresInMs: 60_000, canExtend: true });
    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { name: `Welcome, ${user.name}` })).toBeVisible();

    const dialog = page.getByRole("alertdialog", { name: "Are you still there?" });
    await expect(dialog).toBeVisible();
    const stay = dialog.getByRole("button", { name: "Stay signed in" });
    await expect(stay).toBeFocused();
    // Let the fade-in finish so colours are measured at rest (a fixed sleep
    // races it on slow CI runners, where axe then sees a half-faded dialog).
    await page.evaluate(() =>
      Promise.all(
        document
          .getAnimations()
          .filter((a) => Number.isFinite(a.effect?.getComputedTiming().endTime))
          .map((a) => a.finished.catch(() => {})),
      ),
    );
    const { violations }= await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .include('[role="alertdialog"]')
      .analyze();
    expect(violations.map((v) => v.id)).toEqual([]);

    const extended = page.waitForResponse((r) => r.url().endsWith("/api/auth/session") && r.request().method() === "POST");
    await page.keyboard.press("Enter");
    const reply = await (await extended).json();
    expect(reply).toMatchObject({ signedIn: true, canExtend: true });
    expect(reply.expiresInMs).toBeGreaterThan(25 * 60_000);
    await expect(dialog).toBeHidden();
  });

  test("checking the time left doesn't count as activity", async ({ page, user }) => {
    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { name: `Welcome, ${user.name}` })).toBeVisible();
    const left = () => page.evaluate(async () => (await (await fetch("/api/auth/session")).json()).expiresInMs);
    const first = await left();
    await page.waitForTimeout(1500);
    expect(await left()).toBeLessThan(first);
  });

  test("at the 12-hour limit, 'Confirm it's you' opens re-authentication", async ({ page, user: _user }) => {
    await fakeStatus(page, { signedIn: true, expiresInMs: 60_000, canExtend: false });
    await page.goto("/settings/appearance");

    const warning = page.getByRole("alertdialog", { name: "Are you still there?" });
    await expect(warning).toContainText("sessions end 12 hours after you sign in");
    await warning.getByRole("button", { name: "Confirm it's you" }).click();
    await expect(warning).toBeHidden();

    // The e2e user signs in with (mock) Google and has no password, so
    // confirming means signing in with the provider again, back to this page.
    const reauth = page.getByRole("dialog", { name: "Confirm it's you" });
    await expect(reauth).toContainText("stay signed in for another 12 hours");
    await expect(reauth.getByRole("link", { name: "Continue with Google" }))
      .toHaveAttribute("href", `/api/auth/oauth/google?next=${encodeURIComponent("/settings/appearance")}`);
    await reauth.getByRole("button", { name: "Cancel" }).click();
    await expect(warning).toBeVisible();
  });

  test("after the session ends, 'Sign in again' returns to the same page", async ({ page, user: _user }) => {
    await fakeStatus(page, { signedIn: false }, { once: false });
    await page.goto("/settings/appearance");

    const dialog = page.getByRole("alertdialog", { name: "You've been signed out" });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Sign in again" }).click();
    await expect(page).toHaveURL(/\/login\?next=%2Fsettings%2Fappearance$/);
  });
});
