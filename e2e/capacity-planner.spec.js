const crypto = require("node:crypto");
const { test, expect, signIn, uniqueEmail, newContext, joinOrgViaApi } = require("./fixtures");

/** Same-origin JSON call from the page, as the app's own client code makes them. */
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }, { method, url, body });
}

async function createPlan(page, name) {
  await page.goto("/features/capacity-planner");
  await expect(page.getByRole("heading", { name: "My plans (0 of 10)" })).toBeVisible();
  await page.getByRole("button", { name: "New plan" }).click();

  const dialog = page.getByRole("dialog", { name: "New team plan" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel("Team name").fill(name);
  await expect(dialog.getByLabel("Include me as a team member")).toBeChecked();
  await dialog.getByRole("button", { name: "Create plan" }).click();

  await expect(page).toHaveURL(/\/features\/capacity-planner\/[^/]+$/);
  await expect(page.getByRole("heading", { level: 2, name })).toBeVisible();
}

test.describe("team capacity planner", () => {
  test("a new user sees an empty plan list and can't combine nothing", async ({ page, user }) => {
    await page.goto("/features/capacity-planner");
    await expect(page.getByText("You don't own any plans yet. Create one to get started.")).toBeVisible();

    const combined = page.getByRole("link", { name: /View combined \(0\)/ });
    await expect(combined).toHaveAttribute("aria-disabled", "true");
    // Playwright won't click an aria-disabled element unless forced. The URL
    // check alone would pass before a client-side navigation could start, so
    // wait briefly for one and expect none.
    const navigated = page
      .waitForURL(/\/aggregate/, { timeout: 2_000, waitUntil: "commit" })
      .then(() => true, () => false);
    await combined.click({ force: true });
    expect(await navigated).toBe(false);
    await expect(page).toHaveURL(/\/features\/capacity-planner$/);
  });

  test("creates a plan with the creator as a member and shows the capacity grid", async ({ page, user }) => {
    await createPlan(page, "Platform team");
    const grid = page.getByRole("region", { name: "Capacity by team member and Sprint" });
    await expect(grid).toBeVisible();
    await expect(grid.getByText(user.name).first()).toBeVisible();
    await expect(grid.getByRole("button", { name: /Edit availability/ }).first()).toBeVisible();
  });

  test("cancelling the new plan dialog creates nothing", async ({ page, user }) => {
    await page.goto("/features/capacity-planner");
    await page.getByRole("button", { name: "New plan" }).click();
    const dialog = page.getByRole("dialog", { name: "New team plan" });
    await dialog.getByLabel("Team name").fill("Never saved");
    await dialog.getByRole("button", { name: "Cancel" }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "My plans (0 of 10)" })).toBeVisible();
  });

  test("combines selected plans into one view", async ({ page, user }) => {
    await createPlan(page, "Team Alpha");
    await page.goto("/features/capacity-planner");
    await expect(page.getByRole("heading", { name: "My plans (1 of 10)" })).toBeVisible();

    await page.getByRole("checkbox", { name: "Include Team Alpha in the combined view" }).check();
    await page.getByRole("link", { name: "View combined (1)" }).click();

    await expect(page.getByRole("heading", { name: "Combined capacity" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Combined capacity by team" }).getByText("Team Alpha")).toBeVisible();
  });
});

test("a plan shared with a team is editable by its members until they leave the org", async ({ page, user, browser, baseURL }) => {
  test.slow(); // two signed-in browsers and an org: slow under next dev on CI runners
  expect(user.email).toBeTruthy();
  await createPlan(page, "Shared roadmap");
  const planUrl = page.url();
  const planId = planUrl.split("/").pop();

  const orgName = `Plans ${crypto.randomBytes(3).toString("hex")}`;
  const org = await api(page, "POST", "/api/orgs", { name: orgName });
  expect(org.status).toBe(201);
  const { orgId } = org.body;
  const invite = await api(page, "POST", `/api/orgs/${orgId}/invites`, { kind: "link", role: "member", days: 7, maxUses: 2 });

  const context = await newContext(browser, { baseURL, extraHTTPHeaders: { "x-forwarded-for": `10.230.${crypto.randomInt(250)}.${crypto.randomInt(250)}` } });
  const bob = await context.newPage();
  const bobEmail = uniqueEmail("planteam");
  await signIn(bob, bobEmail, { "x-forwarded-for": `10.231.${crypto.randomInt(250)}.${crypto.randomInt(250)}` });
  await joinOrgViaApi(bob, invite.body.link); // the join screen is covered in orgs.spec.js

  const bobId = (await api(page, "GET", `/api/orgs/${orgId}/members`)).body.members.find((m) => m.role === "member").userId;
  const team = await api(page, "POST", `/api/orgs/${orgId}/teams`, { name: "Planners" });
  const teamId = team.body.team.teamId;
  expect((await api(page, "POST", `/api/orgs/${orgId}/teams/${teamId}/members`, { userId: bobId })).status).toBe(201);
  expect((await api(page, "PUT", `/api/access/plan/${planId}`, { principal: { type: "team", teamId }, role: "edit" })).status).toBe(200);

  // Bob finds the plan among the plans he can edit, and can edit availability.
  await bob.goto("/features/capacity-planner");
  const editable = bob.getByRole("region", { name: "Plans I can edit" });
  await editable.getByRole("link", { name: "Shared roadmap" }).click();
  await expect(bob.getByRole("heading", { level: 2, name: "Shared roadmap" })).toBeVisible();
  const grid = bob.getByRole("region", { name: "Capacity by team member and Sprint" });
  await expect(grid.getByRole("button", { name: /Edit availability/ }).first()).toBeVisible();

  // Removed from the org, he loses the plan at once.
  expect((await api(page, "DELETE", `/api/orgs/${orgId}/members/${bobId}`)).status).toBe(200);
  await bob.reload();
  await expect(bob.getByRole("alert").filter({ hasText: "isn't shared with you" })).toBeVisible();
  await context.close();
});
