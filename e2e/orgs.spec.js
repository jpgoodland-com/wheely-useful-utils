// Organizations: create, invite by join link, roles, removal, ownership
// transfer, delete and restore, across two real browsers.
const crypto = require("node:crypto");
const { test, expect, signIn, uniqueEmail, newContext, createOrgViaApi, createJoinLinkViaApi, joinOrgViaApi } = require("./fixtures");

async function secondUser(browser, baseURL) {
  const context = await newContext(browser, { baseURL, extraHTTPHeaders: { "x-forwarded-for": `10.210.${crypto.randomInt(250)}.${crypto.randomInt(250)}` } });
  const page = await context.newPage();
  const email = uniqueEmail("org2");
  await signIn(page, email, { "x-forwarded-for": `10.211.${crypto.randomInt(250)}.${crypto.randomInt(250)}` });
  return { context, page, name: email.split("@")[0] };
}

async function createOrg(page, name) {
  await page.goto("/settings/organizations");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Create organization" }).click();
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
  return new URL(page.url()).pathname.split("/").pop();
}

async function createJoinLink(page) {
  await page.getByRole("button", { name: "Create join link" }).click();
  return page.getByRole("textbox", { name: "Join link" }).inputValue();
}

const orgName = () => `E2E ${crypto.randomBytes(3).toString("hex")}`;

// The first test creates and joins an org through the UI; the others set that
// up through the API and go straight to the screen they test.
async function openOrg(page, orgId, name) {
  await page.goto(`/settings/organizations/${orgId}`);
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
}

test.describe("organizations", () => {
  test("create, invite with a join link, promote and remove a member", async ({ page, user, browser, baseURL }) => {
    test.slow(); // two signed-in browsers and an org: slow under next dev on CI runners
    expect(user.email).toBeTruthy();
    const name = orgName();
    const orgId = await createOrg(page, name);
    const link = await createJoinLink(page);
    expect(link).toMatch(/\/orgs\/join\?token=[0-9a-f]{64}$/);

    const bob = await secondUser(browser, baseURL);
    await bob.page.goto(link);
    await bob.page.getByRole("button", { name: `Join ${name}` }).click();
    await expect(bob.page.getByRole("heading", { level: 2, name })).toBeVisible();
    // Members can't manage invitations.
    await expect(bob.page.getByRole("heading", { name: "Invitations" })).toHaveCount(0);

    await page.reload();
    const role = page.getByRole("combobox", { name: `Role for ${bob.name}` });
    await role.selectOption("admin");
    await expect(page.getByRole("status")).toHaveText("Role updated.");
    await bob.page.reload();
    await expect(bob.page.getByRole("heading", { name: "Invitations" })).toBeVisible();

    // The status already says "Role updated.", so wait for the save itself;
    // otherwise its reply can land after the removal and overwrite the status.
    const demoted = page.waitForResponse((r) => r.request().method() === "PATCH" && r.url().includes(`/api/orgs/${orgId}/members/`));
    await role.selectOption("member");
    expect((await demoted).status()).toBe(200);
    await page.getByRole("button", { name: `Remove ${bob.name}` }).click();
    await expect(page.getByRole("status")).toHaveText(`${bob.name} was removed.`);
    await bob.page.reload();
    await expect(bob.page.getByRole("heading", { name: "Organization not found" })).toBeVisible();
    expect((await bob.page.request.get(`/api/orgs/${orgId}/members`)).status()).toBe(404);
    await bob.context.close();
  });

  test("ownership moves only when the new owner accepts", async ({ page, user, browser, baseURL }) => {
    test.slow(); // two signed-in browsers and an org: slow under next dev on CI runners
    expect(user.email).toBeTruthy();
    const name = orgName();
    const orgId = await createOrgViaApi(page, name);
    const bob = await secondUser(browser, baseURL);
    await joinOrgViaApi(bob.page, await createJoinLinkViaApi(page, orgId));

    await openOrg(page, orgId, name);
    await page.getByLabel("Transfer ownership to").selectOption({ label: bob.name });
    await page.getByRole("button", { name: "Offer ownership" }).click();
    await expect(page.getByText(/waiting for them to accept/)).toBeVisible();
    // The owner can't leave yet.
    await expect(page.getByRole("button", { name: `Leave ${name}` })).toHaveCount(0);

    await bob.page.goto("/settings/organizations");
    await bob.page.getByRole("button", { name: `Accept ownership of ${name}` }).click();
    await expect(bob.page.getByRole("status")).toHaveText("You're now the owner.");

    await page.reload();
    await expect(page.getByText(/^Admin · 2 members/)).toBeVisible();
    await page.getByRole("button", { name: `Leave ${name}` }).click();
    await expect(page).toHaveURL(/\/settings\/organizations$/);
    await bob.context.close();
  });

  test("deleting hides the org from members; the owner can restore it", async ({ page, user }) => {
    expect(user.email).toBeTruthy();
    const name = orgName();
    const orgId = await createOrgViaApi(page, name);
    await openOrg(page, orgId, name);
    const del = page.getByRole("button", { name: "Delete organization" });
    await expect(del).toBeDisabled();
    await page.getByLabel(`Type "${name}" to delete it`).fill(name);
    await del.click();
    await expect(page).toHaveURL(/\/settings\/organizations$/);
    await expect(page.getByText(/deleted, removed for good on/)).toBeVisible();
    expect((await page.request.get(`/api/orgs/${orgId}/members`)).status()).toBe(404);

    await page.getByRole("button", { name: `Restore ${name}` }).click();
    await expect(page.getByRole("link", { name })).toBeVisible();
    expect((await page.request.get(`/api/orgs/${orgId}/members`)).status()).toBe(200);
  });

  test("an invitation link is useless to someone not signed in, and a bad token explains itself", async ({ page, user, browser, baseURL }) => {
    expect(user.email).toBeTruthy();
    const link = await createJoinLinkViaApi(page, await createOrgViaApi(page, orgName()));

    const anon = await newContext(browser, { baseURL });
    const anonPage = await anon.newPage();
    await anonPage.goto(link, { waitUntil: "commit" });
    await expect(anonPage).toHaveURL(/\/login\?next=%2Forgs%2Fjoin/);
    expect((await anonPage.request.post("/api/orgs/invites/accept", { data: { token: new URL(link).searchParams.get("token") } })).status()).toBe(401);
    await anon.close();

    await page.goto(`/orgs/join?token=${"0".repeat(64)}`);
    await expect(page.getByRole("alert").filter({ hasText: "invalid, used up or expired" })).toBeVisible();
  });
});
