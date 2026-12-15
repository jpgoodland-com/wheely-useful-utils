// Usage metrics for platform admins.
const fs = require("node:fs");
const { test, expect } = require("./fixtures");

const today = () => new Date().toISOString().slice(0, 10);

test.describe("admin usage metrics", () => {
  test("an MFA admin sees 7- and 28-day totals and can download the CSV", async ({ page, context, mfaAdmin }) => {
    await context.addCookies(mfaAdmin.cookies);
    await page.goto("/settings/admin");
    await page.getByRole("link", { name: "Usage metrics" }).click();
    await expect(page).toHaveURL(/\/settings\/admin\/metrics$/);
    await expect(page).toHaveTitle(/^Usage metrics/);
    await expect(page.getByRole("heading", { name: "Last 7 days" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Last 28 days" })).toBeVisible();
    await expect(page.getByRole("table").first().getByRole("row", { name: /wheel\.spun/ })).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Download CSV" }).click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/^usage-metrics-\d{4}-\d{2}-\d{2}-to-\d{4}-\d{2}-\d{2}\.csv$/);
    const csv = fs.readFileSync(await download.path(), "utf8");
    const [header, ...rows] = csv.trim().split("\r\n");
    expect(header).toMatch(/^date,wheel\.created,/);
    expect(rows).toHaveLength(28);
    expect(rows.at(-1).startsWith(`${today()},`)).toBe(true);
  });

  test("everyone else is refused", async ({ page, user }) => {
    expect(user.email).toBeTruthy();
    const res = await page.request.get(`/api/admin/metrics?from=${today()}&to=${today()}`);
    expect(res.status()).toBe(403);
    expect(res.headers()["cache-control"]).toContain("no-store");
    await page.goto("/settings/admin/metrics");
    await expect(page).toHaveURL(/\/settings$/);
  });
});
