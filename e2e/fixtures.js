// Shared Playwright fixtures for the e2e suite.
const { test: base, expect } = require("@playwright/test");
const crypto = require("node:crypto");
const { MFA_ADMIN_POOL, mfaAdminEmail } = require("./mfaAdmins");

/** A fresh, unique mock-OAuth email, so every test gets its own account and data. */
function uniqueEmail(prefix = "e2e") {
  return `${prefix}-${crypto.randomBytes(6).toString("hex")}@example.com`;
}

/**
 * Runs an API setup call for a fixture or spec helper.
 *
 * A transient connection reset from the dev server (ECONNRESET) is retried a
 * couple of times so a hiccup does not fail the test; anything else — and a
 * reset that persists — propagates so the caller's status assertions still
 * fail loudly. Only connection resets are retried: a 4xx/5xx reply
 * is a real answer and must surface, not be retried into a pass.
 */
async function setupRequest(page, method, url, options = {}) {
  const attempts = 3;
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.request[method](url, options);
    } catch (error) {
      const reset = /ECONNRESET/i.test(String(error?.message ?? error));
      if (!reset || attempt >= attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250 * attempt));
    }
  }
}

/**
 * Signs in through the mock OAuth flow without rendering the sandbox page:
 * start the flow (sets the oauth_state cookie), then call the callback with the
 * code the sandbox would have produced. The sandbox UI itself is covered in
 * auth.spec.js. `page.request` shares the page's cookies, so the page is signed in.
 */
async function signIn(page, email, headers = {}) {
  const start = await setupRequest(page, "get", "/api/auth/oauth/google", { maxRedirects: 0, headers });
  expect(start.status(), "OAuth start should redirect to the mock sandbox").toBe(307);
  const sandbox = new URL(start.headers()["location"]);
  expect(sandbox.pathname).toBe("/auth/mock");

  const callback = new URL(sandbox.searchParams.get("redirect_uri"));
  callback.searchParams.set("code", `mock-code-google-${Buffer.from(email).toString("base64")}`);
  callback.searchParams.set("state", sandbox.searchParams.get("state"));
  const done = await setupRequest(page, "get", callback.toString(), { maxRedirects: 0, headers });
  expect(new URL(done.headers()["location"]).pathname, "callback should land on the dashboard").toBe("/dashboard");
}

/** RFC 6238 code for a base32 secret, `offset` steps from now (the server accepts ±1). */
function totpCode(secret, offset = 0) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const ch of secret.replace(/=+$/, "")) bits += alphabet.indexOf(ch).toString(2).padStart(5, "0");
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + offset));
  const hmac = crypto.createHmac("sha1", key).update(counter).digest();
  const o = hmac[hmac.length - 1] & 0xf;
  return String((hmac.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, "0");
}

/**
 * First sign-in step for a user who has MFA: runs the mock OAuth flow and
 * expects to be sent to /login/mfa instead of the dashboard.
 */
async function startMfaSignIn(page, email, headers = {}) {
  const start = await setupRequest(page, "get", "/api/auth/oauth/google", { maxRedirects: 0, headers });
  expect(start.status(), "OAuth start should redirect to the mock sandbox").toBe(307);
  const sandbox = new URL(start.headers()["location"]);
  const callback = new URL(sandbox.searchParams.get("redirect_uri"));
  callback.searchParams.set("code", `mock-code-google-${Buffer.from(email).toString("base64")}`);
  callback.searchParams.set("state", sandbox.searchParams.get("state"));
  const done = await setupRequest(page, "get", callback.toString(), { maxRedirects: 0, headers });
  expect(new URL(done.headers()["location"]).pathname, "an MFA user goes to the second step").toBe("/login/mfa");
}

/**
 * Waits until React has attached its handlers to a server-rendered element.
 * Before hydration, clicks and typing on SSR'd pages (sign in, sandbox) are
 * silently lost, which is slow enough under next dev to fail tests.
 */
async function waitForHydration(locator) {
  await expect
    .poll(() => locator.evaluate((el) => Object.keys(el).some((k) => k.startsWith("__reactProps"))), {
      message: "waiting for React to hydrate",
    })
    .toBe(true);
}

/** The nav links sit behind the hamburger button on narrow screens. */
async function openNav(page) {
  const toggle = page.getByRole("button", { name: "Toggle menu" });
  if (await toggle.isVisible()) await toggle.click();
}

// app/globals.css imports Inter from Google Fonts, and every new browser
// context fetches it again before the page's load event. No test checks the
// font, so answer with an empty stylesheet: faster, and no test depends on
// Google being reachable.
const WEB_FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);
const isWebFont = (url) => WEB_FONT_HOSTS.has(url.hostname);
const emptyFont = (route) => route.fulfill({ status: 200, contentType: "text/css", body: "" });

/** browser.newContext() with web fonts stubbed, for extra users in a test. */
async function newContext(browser, options) {
  const context = await browser.newContext(options);
  await context.route(isWebFont, emptyFont);
  return context;
}

/**
 * Org setup through the API, for tests whose subject isn't creating or
 * joining an org (orgs.spec.js's first test covers those screens).
 * page.request shares the page's cookies and sends no Origin header, which the
 * CSRF check allows as a non-browser client.
 */
async function createOrgViaApi(page, name) {
  const res = await setupRequest(page, "post", "/api/orgs", { data: { name } });
  expect(res.status(), "create org").toBe(201);
  return (await res.json()).orgId;
}

async function createJoinLinkViaApi(page, orgId) {
  const res = await setupRequest(page, "post", `/api/orgs/${orgId}/invites`, { data: { kind: "link", role: "member", days: 7, maxUses: 5 } });
  expect(res.status(), "create join link").toBe(201);
  return (await res.json()).link;
}

async function joinOrgViaApi(page, link) {
  const token = new URL(link).searchParams.get("token");
  const res = await setupRequest(page, "post", "/api/orgs/invites/accept", { data: { token } });
  expect(res.status(), "join org").toBe(200);
}

const test = base.extend({
  // The proxy rate-limits per client IP and treats every local request as the
  // same client, so a parallel run would trip the limits. Each test gets its
  // own X-Forwarded-For so tests stay independent of each other.
  clientHeaders: async ({}, use) => {
    await use({ "x-forwarded-for": `10.${Array.from(crypto.randomBytes(3)).join(".")}` });
  },

  // Routing every app request would disable the HTTP cache and slow next dev
  // down, so the header goes on every request and is stripped again from any
  // third-party one, where it would fail the CORS preflight. Web fonts are
  // stubbed instead (see emptyFont).
  context: async ({ context, baseURL, clientHeaders }, use) => {
    const origin = new URL(baseURL).origin;
    await context.setExtraHTTPHeaders(clientHeaders);
    await context.route(isWebFont, emptyFont);
    await context.route(
      (url) => url.origin !== origin && !isWebFont(url),
      (route) => {
        const headers = { ...route.request().headers() };
        for (const name of Object.keys(clientHeaders)) delete headers[name];
        return route.continue({ headers });
      }
    );
    await use(context);
  },

  // Cookies for a platform admin with an MFA session. Admins need an
  // allowlisted email (ADMIN_EMAILS) and an MFA session: playwright.config.js
  // allowlists one address per worker for this run (e2e/mfaAdmins.js), so each
  // worker sets up its own admin with an authenticator app once and its tests
  // reuse that session. e2e-admin@example.com stays without MFA for the
  // "no MFA, no admin rights" tests.
  // Use with `await context.addCookies(mfaAdmin.cookies)`.
  mfaAdmin: [async ({ browser }, use, workerInfo) => {
    if (workerInfo.workerIndex >= MFA_ADMIN_POOL) throw new Error("Out of allowlisted MFA admin emails; raise MFA_ADMIN_POOL");
    const baseURL = workerInfo.project.use.baseURL || `http://localhost:${process.env.E2E_PORT || 3100}`;
    const headers = { "x-forwarded-for": `10.${Array.from(crypto.randomBytes(3)).join(".")}` };
    const context = await browser.newContext({ baseURL, extraHTTPHeaders: headers });
    const page = await context.newPage();
    const email = mfaAdminEmail(workerInfo.workerIndex);
    await signIn(page, email, headers);
    const setup = await setupRequest(page, "post", "/api/auth/mfa/totp");
    expect(setup.status(), "start authenticator setup").toBe(200);
    const { secret } = await setup.json();
    const confirm = await setupRequest(page, "put", "/api/auth/mfa/totp", { data: { code: totpCode(secret) } });
    expect(confirm.status(), "confirm authenticator").toBe(200);
    const me = await (await page.request.get("/api/auth/me")).json();
    expect(me.user.isAdmin, "an allowlisted admin with MFA").toBe(true);
    const cookies = await context.cookies();
    await context.close();
    await use({ email, cookies });
  }, { scope: "worker" }],

  // A signed-in user with a brand-new account.
  user: async ({ page, clientHeaders }, use) => {
    const email = uniqueEmail();
    await signIn(page, email, clientHeaders);
    await use({ email, name: email.split("@")[0] });
  },
});

module.exports = { test, expect, signIn, newContext, createOrgViaApi, createJoinLinkViaApi, joinOrgViaApi, startMfaSignIn, totpCode, openNav, uniqueEmail, waitForHydration, setupRequest };
