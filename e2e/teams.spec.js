// Teams inside an organization, across two browsers.
const crypto = require("node:crypto");
const { test, expect, signIn, uniqueEmail, newContext, createOrgViaApi, createJoinLinkViaApi, joinOrgViaApi } = require("./fixtures");

async function secondUser(browser, baseURL) {
  const context = await newContext(browser, { baseURL, extraHTTPHeaders: { "x-forwarded-for": `10.220.${crypto.randomInt(250)}.${crypto.randomInt(250)}` } });
  const page = await context.newPage();
  const email = uniqueEmail("team2");
  await signIn(page, email, { "x-forwarded-for": `10.221.${crypto.randomInt(250)}.${crypto.randomInt(250)}` });
  return { context, page, name: email.split("@")[0] };
}

test("teams: create, add a lead, and lose membership when removed from the org", async ({ page, user, browser, baseURL }) => {
  test.slow(); // two signed-in browsers and an org: slow under next dev on CI runners
  expect(user.email).toBeTruthy();
  const orgName = `Teams ${crypto.randomBytes(3).toString("hex")}`;
  // Creating and joining an org through the UI is covered in orgs.spec.js.
  const orgId = await createOrgViaApi(page, orgName);
  const orgUrl = `/settings/organizations/${orgId}`;
  const bob = await secondUser(browser, baseURL);
  await joinOrgViaApi(bob.page, await createJoinLinkViaApi(page, orgId));

  await page.goto(orgUrl);
  await expect(page.getByRole("heading", { level: 2, name: orgName })).toBeVisible();
  await page.getByLabel("New team name").fill("Platform");
  await page.getByRole("button", { name: "Create team" }).click();
  await expect(page.getByRole("status")).toHaveText("Team Platform created.");
  await page.getByRole("link", { name: "Platform" }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Platform" })).toBeVisible();

  await page.getByLabel(/Add a member of/).selectOption({ label: bob.name });
  await page.getByRole("button", { name: "Add to team" }).click();
  await expect(page.getByRole("status")).toHaveText("Added to the team.");
  await page.getByLabel(`Team role for ${bob.name}`).selectOption("lead");
  await expect(page.getByRole("status")).toHaveText("Team role updated.");

  // Bob sees he leads the team, and can manage its members but not rename it.
  await bob.page.goto(orgUrl);
  await expect(bob.page.getByText("you're a lead")).toBeVisible();
  await bob.page.getByRole("link", { name: "Platform" }).click();
  await expect(bob.page.getByLabel(/Add a member of/)).toBeVisible();
  await expect(bob.page.getByRole("heading", { name: "Team settings" })).toHaveCount(0);

  // Removing Bob from the org removes him from its teams.
  await page.goto(orgUrl);
  await page.getByRole("button", { name: `Remove ${bob.name}` }).click();
  await expect(page.getByRole("status")).toHaveText(`${bob.name} was removed.`);
  await page.getByRole("link", { name: "Platform" }).click();
  await expect(page.getByText("Nobody in this team yet.")).toBeVisible();
  await bob.context.close();
});
