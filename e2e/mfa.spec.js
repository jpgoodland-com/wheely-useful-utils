// Security plan H1: two-step verification with an authenticator app,
// recovery codes and passkeys.
const { test, expect, signIn, startMfaSignIn, totpCode, setupRequest } = require("./fixtures");

async function enableTotp(page) {
  await page.goto("/settings/security");
  await page.getByRole("button", { name: "Set up authenticator app" }).click();
  const secret = (await page.getByTestId("totp-secret").textContent()).trim();
  await page.getByLabel("Enter the 6-digit code it shows").fill(totpCode(secret));
  await page.getByRole("button", { name: "Turn on" }).click();
  const region = page.getByRole("region", { name: "Your recovery codes" });
  await expect(region).toBeVisible();
  // One at a time: locator.allTextContents() crashes Firefox's page here
  // (Playwright's Firefox 159 driver); reading each item works.
  const items = region.locator("li");
  const codes = [];
  for (let i = 0; i < (await items.count()); i++) codes.push((await items.nth(i).textContent()).trim());
  expect(codes).toHaveLength(10);
  await page.getByRole("button", { name: "I've saved them" }).click();
  return { secret, codes };
}

async function signOut(page) {
  // Fail loudly on a non-success reply, and survive a transient dev-server
  // connection reset instead of dying mid-setup.
  const res = await setupRequest(page, "post", "/api/auth/logout");
  expect(res.ok(), "logout should succeed").toBe(true);
  await page.context().clearCookies();
}

// The sign-in page loads the available factors from /api/auth/mfa/challenge in
// an effect. Next.js runs development effects twice (React StrictMode), so the
// fetch fires twice per mount; under load the second reply can land after the
// test has already switched factors, and the page's mode selection would be
// reset under it — the form silently reverts to the authenticator-app mode
//. Waiting for the endpoint to go quiet means no late reply can
// clobber the selection.
async function openMfaForm(page) {
  await page.goto("/login/mfa");
  await expect(page.getByRole("heading", { name: "Two-step verification" })).toBeVisible();
  for (;;) {
    const late = await page
      .waitForResponse((response) => response.url().includes("/api/auth/mfa/challenge"), { timeout: 500 })
      .then(() => true)
      .catch(() => false);
    if (!late) break;
  }
}

// Waiting for the verify reply itself (registered before the click, asserted
// before the UI) proves the submission was sent and answered; an empty form
// alone cannot tell a slow reply from a click lost during a re-render
// (the pattern theme.spec.js uses for the theme save).
const isVerifyPost = (response) => response.request().method() === "POST" && response.url().endsWith("/api/auth/mfa/verify");

test.describe("two-step verification", () => {
  test("authenticator app: set up, then sign-in asks for a code", async ({ page, user, clientHeaders }) => {
    const { secret } = await enableTotp(page);
    await expect(page.getByText("On: signing in asks for a second step")).toBeVisible();

    await signOut(page);
    await startMfaSignIn(page, user.email, clientHeaders);
    // Not signed in yet: protected API calls still fail.
    expect((await (await page.request.get("/api/auth/me")).json()).user).toBeNull();

    await openMfaForm(page);
    const wrong = page.waitForResponse(isVerifyPost, { timeout: 15_000 });
    await page.getByLabel("Code from your authenticator app").fill("000000");
    await page.getByRole("button", { name: "Verify" }).click();
    expect((await wrong).status(), "a wrong code is rejected").toBe(401);
    await expect(page.getByRole("alert").filter({ hasText: "didn't work" })).toBeVisible();

    // The code used during setup is spent; the next step's code works.
    const good = page.waitForResponse(isVerifyPost, { timeout: 15_000 });
    await page.getByLabel("Code from your authenticator app").fill(totpCode(secret, 1));
    await page.getByRole("button", { name: "Verify" }).click();
    expect((await good).status(), "the next code is accepted").toBe(200);
    await expect(page).toHaveURL(/\/dashboard$/);
    expect((await (await page.request.get("/api/auth/me")).json()).user.mfa).toBe(true);
  });

  test("a recovery code works once", async ({ page, user, clientHeaders }) => {
    const { codes } = await enableTotp(page);
    for (const expectSuccess of [true, false]) {
      await signOut(page);
      await startMfaSignIn(page, user.email, clientHeaders);
      await openMfaForm(page);
      await page.getByRole("button", { name: "Use a recovery code" }).click();
      await expect(page.getByLabel("Recovery code")).toBeVisible();
      await page.getByLabel("Recovery code").fill(codes[0]);
      await expect(page.getByLabel("Recovery code")).toHaveValue(codes[0]);
      const verify = page.waitForResponse(isVerifyPost, { timeout: 15_000 });
      await page.getByRole("button", { name: "Verify" }).click();
      const res = await verify;
      if (expectSuccess) {
        expect(res.status(), "an unused recovery code is accepted").toBe(200);
        await expect(page).toHaveURL(/\/dashboard$/);
      } else {
        expect(res.status(), "a reused recovery code is rejected").toBe(401);
        expect((await res.json()).error).toContain("didn't work");
        await expect(page.getByRole("alert").filter({ hasText: "didn't work" })).toBeVisible();
      }
    }
  });

  test("without the second step the challenge alone opens nothing", async ({ page, user, clientHeaders }) => {
    await enableTotp(page);
    await signOut(page);
    await startMfaSignIn(page, user.email, clientHeaders);
    for (const path of ["/api/auth/sessions", "/api/wheels", "/api/auth/mfa"]) {
      expect((await page.request.get(path)).status(), path).toBe(401);
    }
    await page.goto("/dashboard", { waitUntil: "commit" });
    await expect(page).toHaveURL(/\/login(\?|$)/);
  });
});

test.describe("passkeys", () => {
  test.skip(({ browserName }) => browserName !== "chromium", "virtual authenticators need Chromium's DevTools protocol");

  test("add a passkey, then sign in with it", async ({ page, user, clientHeaders }) => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
    });

    await page.goto("/settings/security");
    await page.getByLabel("Passkey name").fill("Test key");
    await page.getByRole("button", { name: "Add a passkey" }).click();
    await expect(page.getByRole("button", { name: "Remove passkey Test key" })).toBeVisible();
    await page.getByRole("button", { name: "I've saved them" }).click();

    await signOut(page);
    await startMfaSignIn(page, user.email, clientHeaders);
    await openMfaForm(page);
    const verified = page.waitForResponse(isVerifyPost, { timeout: 15_000 });
    await page.getByRole("button", { name: "Use a passkey" }).click();
    expect((await verified).status(), "the passkey assertion is accepted").toBe(200);
    await expect(page).toHaveURL(/\/dashboard$/);
    expect((await (await page.request.get("/api/auth/me")).json()).user.mfa).toBe(true);
  });
});

test.describe("admin rights", () => {
  test("an admin without two-step verification gets no admin access", async ({ page, clientHeaders }) => {
    await signIn(page, "e2e-admin@example.com", clientHeaders);
    expect((await page.request.get("/api/admin/users")).status()).toBe(403);
    await page.goto("/settings");
    // Wait for the cards: the Administration link is also absent while the
    // page is still loading the user, which made this check meaningless and
    // let the next navigation abort that request (a WebKit race in CI).
    await expect(page.getByRole("link", { name: /Security/ })).toBeVisible();
    await expect(page.getByRole("link", { name: /Administration/ })).toHaveCount(0);
    await page.goto("/settings/security");
    await expect(page.getByRole("alert").filter({ hasText: "administrator rights" })).toBeVisible();
  });
});
