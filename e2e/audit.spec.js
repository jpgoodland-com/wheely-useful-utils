// Security plan H12: the audit trail, as users and admins see it.
const { test, expect, signIn, totpCode } = require("./fixtures");

test.describe("audit trail", () => {
  test("a user's sign-in and security changes appear in their activity", async ({ page, user }) => {
    expect(user.email).toBeTruthy();
    await page.goto("/settings/security");
    const activity = page.getByRole("region", { name: "Recent security activity" });
    await expect(activity.getByText("Signed in")).toBeVisible();

    await page.getByRole("button", { name: "Set up authenticator app" }).click();
    const secret = (await page.getByTestId("totp-secret").textContent()).trim();
    await page.getByLabel("Enter the 6-digit code it shows").fill(totpCode(secret));
    // The recovery-codes panel only renders once the confirm reply arrives.
    // Waiting for the PUT itself — the pattern mfa.spec.js uses for its verify
    // calls — proves the submission was sent and answered, so a
    // dropped request fails here explicitly instead of ending in a 60 s
    // timeout on "I've saved them".
    const confirmed = page.waitForResponse(
      (response) => response.request().method() === "PUT" && response.url().endsWith("/api/auth/mfa/totp"),
      { timeout: 15_000 }
    );
    await page.getByRole("button", { name: "Turn on" }).click();
    expect((await confirmed).status(), "confirming the authenticator app succeeds").toBe(200);
    await page.getByRole("button", { name: "I've saved them" }).click();

    await page.reload();
    await expect(page.getByRole("region", { name: "Recent security activity" }).getByText("Authenticator app turned on")).toBeVisible();
  });

  test("the platform audit log is closed to anyone without admin MFA", async ({ page, clientHeaders }) => {
    await signIn(page, "e2e-admin@example.com", clientHeaders);
    expect((await page.request.get("/api/admin/audit")).status()).toBe(403);
  });

  test("activity is private to its owner", async ({ request }) => {
    expect((await request.get("/api/auth/activity")).status()).toBe(401);
  });
});
