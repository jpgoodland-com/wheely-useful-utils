const crypto = require("node:crypto");
const { test, expect, signIn, uniqueEmail, newContext, joinOrgViaApi } = require("./fixtures");

/** Same-origin JSON call from the page, as the app's own client code makes them. */
async function api(page, method, url, body) {
  return page.evaluate(async ({ method, url, body }) => {
    const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  }, { method, url, body });
}

const flipButton = (page) => page.getByRole("button", { name: "Flip Coin" });
// One coin announces "Landed on heads!"; several announce a count such as "3 heads, 2 tails".
const result = (page) => page.getByText(/^(Landed on (heads|tails)!|\d+ heads, \d+ tails)$/);

const sharp = require("sharp");

const coinLocator = (page) => page.locator('[class*="__heads"]').first().locator("..");

async function pixels(locator) {
  // Capture at CSS scale (1x) rather than device scale (3x on iPhone 15):
  // we downscale to 48x48 anyway, and 1x avoids rasterizing 9x as many
  // pixels on software-rendered WebKit runners.
  const png = await locator.screenshot({ animations: "disabled", scale: "css" });
  return sharp(png).resize(48, 48).greyscale().raw().toBuffer();
}

function distance(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

/**
 * Wait for any finite animations inside the flipper (flight, spin, glow,
 * shadow) to finish and for two animation frames so WebKit commits the
 * settled resting class before we take a screenshot.
 */
async function waitForCoinSettled(coin) {
  await coin.evaluate(async (el) => {
    const root = el.closest('[role="button"]') || el;
    const anims =
      typeof root.getAnimations === "function"
        ? root.getAnimations({ subtree: true })
        : typeof el.getAnimations === "function"
        ? el.getAnimations()
        : [];
    const finite = anims.filter((a) => {
      const iterations = a.effect?.getTiming?.().iterations;
      return (a.playState === "running" || a.playState === "pending") && iterations !== Infinity;
    });
    await Promise.allSettled(finite.map((a) => a.finished));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

/**
 * Ensure any coin face <img> elements have loaded and decoded (important when
 * capturing a face that started with visibility: hidden on WebKit).
 */
async function waitForFaceReady(coin) {
  await coin.evaluate(async (el) => {
    const imgs = [...el.querySelectorAll("img")];
    await Promise.all(
      imgs.map(async (img) => {
        if (!img.complete) {
          await new Promise((resolve, reject) => {
            img.addEventListener("load", resolve, { once: true });
            img.addEventListener("error", () => reject(new Error(`coin face image failed to load: ${img.src}`)), { once: true });
          });
        }
        if (img.naturalWidth === 0) {
          throw new Error(`coin face image did not decode: ${img.src}`);
        }
        if (typeof img.decode === "function") {
          await img.decode().catch(() => {});
        }
      })
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
}

/**
 * Flat (2D) shots of each face of the first coin on its own, used as the
 * references for visibleFace(). The references don't depend on the engine
 * getting 3D transforms and backface-visibility right, which is what this
 * checks and jsdom can't. Take them once per test, not on every poll: taking
 * three 3x-DPR screenshots inside a 10s expect.poll timed out on mobile-safari
 * before the first poll could finish. They are stable across flips
 * because the face layers are forced visible and flat inline, and the landing
 * glow ends fully transparent.
 */
async function faceReferences(page) {
  const coin = coinLocator(page);
  await coin.scrollIntoViewIfNeeded();
  const flat = (side) =>
    coin.evaluate((el, show) => {
      const saved = [el, ...el.children].map((c) => c.getAttribute("style"));
      el.style.transition = "none";
      el.style.transform = "none";
      // Show only the chosen face, flat; hide the other face and the rim layers.
      for (const layer of el.children) {
        const shown = layer.className.includes(`__${show}`);
        layer.style.transform = "none";
        layer.style.visibility = shown ? "visible" : "hidden";
      }
      return saved;
    }, side);
  const restore = (saved) =>
    coin.evaluate((el, styles) => {
      [el, ...el.children].forEach((c, i) => (styles[i] === null ? c.removeAttribute("style") : c.setAttribute("style", styles[i])));
    }, saved);

  const reference = {};
  for (const side of ["heads", "tails"]) {
    const saved = await flat(side);
    try {
      await waitForFaceReady(coin);
      reference[side] = await pixels(coin);
    } finally {
      await restore(saved);
    }
  }
  reference.diff = Number(distance(reference.heads, reference.tails).toFixed(2));
  expect(reference.diff, "heads and tails reference shots should be visually distinct").toBeGreaterThan(5);
  return reference;
}

/**
 * Which face the first coin is showing, judged from what the browser actually
 * painted. Returns both reference distances so a failure logs both scores.
 */
async function visibleFace(page, reference) {
  const coin = coinLocator(page);
  await waitForCoinSettled(coin);
  const landed = await pixels(coin);
  const headsDistance = Number(distance(landed, reference.heads).toFixed(2));
  const tailsDistance = Number(distance(landed, reference.tails).toFixed(2));
  return {
    face: headsDistance < tailsDistance ? "heads" : "tails",
    headsDistance,
    tailsDistance,
  };
}

async function openCoinFlip(page) {
  await page.goto("/features/coin-flip");
  await expect(page.getByText("Click the coin or press Flip below")).toBeVisible();
  await expect(page.getByText("Total Flips: 0")).toBeVisible();
}

test.describe("coin flip", () => {
  test("a flip locks the controls, then shows a result that matches the tally", async ({ page, user }) => {
    await openCoinFlip(page);

    await flipButton(page).click();
    await expect(page.getByText("Flipping...")).toBeVisible();
    await expect(flipButton(page)).toBeDisabled();

    await expect(result(page)).toBeVisible();
    await expect(flipButton(page)).toBeEnabled();
    const side = (await result(page).textContent()).match(/heads|tails/)[0];

    await expect(page.getByText("Total Flips: 1")).toBeVisible();
    await expect(page.getByText(side === "heads" ? "Heads: 1 (100%)" : "Tails: 1 (100%)")).toBeVisible();
  });

  test("the coin shows the face it announced, for both heads and tails", async ({ page, user }) => {
    test.slow(); // keeps flipping until it has seen both sides
    await openCoinFlip(page);
    const reference = await faceReferences(page);
    const seen = new Set();
    for (let flips = 1; flips <= 12 && seen.size < 2; flips++) {
      await flipButton(page).click();
      await expect(page.getByText(`Total Flips: ${flips}`)).toBeVisible();
      const side = (await result(page).textContent()).match(/heads|tails/)[0];
      // One CSS-scale element screenshot per poll, after animations settle.
      // Keep the 30s poll budget for slower CI WebKit runners, and attach both
      // reference distances if a mismatch or timeout ever occurs.
      let lastSample = null;
      try {
        await expect
          .poll(
            async () => {
              lastSample = await visibleFace(page, reference);
              return lastSample.face;
            },
            { message: `flip ${flips} announced ${side}`, timeout: 30_000 }
          )
          .toBe(side);
      } catch (err) {
        const detail = lastSample
          ? `last distances: heads=${lastSample.headsDistance}, tails=${lastSample.tailsDistance}, refDiff=${reference.diff} (detected=${lastSample.face})`
          : `no sample completed before timeout (refDiff=${reference.diff})`;
        err.message = `${err.message}\n${detail}`;
        throw err;
      }
      seen.add(side);
    }
    expect([...seen].sort()).toEqual(["heads", "tails"]);
  });

  test("the coin itself flips on click and from the keyboard", async ({ page, user }) => {
    await openCoinFlip(page);
    const coin = page.getByRole("button", { name: /^Coin flipper/ });

    await coin.click();
    await expect(result(page)).toBeVisible();
    await expect(page.getByText("Total Flips: 1")).toBeVisible();

    await coin.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Flipping...")).toBeVisible();
    await expect(result(page)).toBeVisible();
    await expect(page.getByText("Total Flips: 2")).toBeVisible();
  });

  test("5x flips five coins in one go and keeps them in history", async ({ page, user }) => {
    await openCoinFlip(page);
    await page.getByRole("button", { name: "5x" }).click();
    await flipButton(page).click();

    await expect(result(page)).toBeVisible();
    await expect(page.getByText("Total Flips: 5")).toBeVisible();
    const recent = page.getByText("Recent flips (last 20):").locator("xpath=following-sibling::div[1]").locator("span");
    await expect(recent).toHaveCount(5);

    // History is saved server-side, so it survives a reload.
    await page.reload();
    await expect(page.getByText("Total Flips: 5")).toBeVisible();
  });

  test("clear history asks first and resets the statistics", async ({ page, user }) => {
    await openCoinFlip(page);
    await flipButton(page).click();
    await expect(page.getByText("Total Flips: 1")).toBeVisible();

    const clear = page.getByRole("button", { name: "Clear History" });
    page.once("dialog", (d) => d.dismiss());
    await clear.click();
    await expect(page.getByText("Total Flips: 1")).toBeVisible();

    page.once("dialog", (d) => d.accept());
    await clear.click();
    await expect(page.getByText("Total Flips: 0")).toBeVisible();
    await expect(page.getByText("No flips yet. Spin above to start!")).toBeVisible();
  });
});

test("a coin shared with a team can be used, not edited, by its members until they leave the org", async ({ page, user, browser, baseURL }) => {
  test.slow(); // two signed-in browsers and an org: slow under next dev on CI runners
  expect(user.email).toBeTruthy();
  await openCoinFlip(page);
  const created = await api(page, "PUT", "/api/coin-flip/config", {
    name: "Team coin", style: "classic", headsColor: "#112233", tailsColor: "#445566", rimColor: "#778899",
    heads: { type: "text", value: "GO" }, tails: { type: "text", value: "STOP" },
  });
  expect(created.status).toBe(200);
  const coinId = created.body.config.id;

  const orgName = `Coins ${crypto.randomBytes(3).toString("hex")}`;
  const { orgId } = (await api(page, "POST", "/api/orgs", { name: orgName })).body;
  const invite = await api(page, "POST", `/api/orgs/${orgId}/invites`, { kind: "link", role: "member", days: 7, maxUses: 2 });

  const context = await newContext(browser, { baseURL, extraHTTPHeaders: { "x-forwarded-for": `10.234.${crypto.randomInt(250)}.${crypto.randomInt(250)}` } });
  const bob = await context.newPage();
  await signIn(bob, uniqueEmail("cointeam"), { "x-forwarded-for": `10.235.${crypto.randomInt(250)}.${crypto.randomInt(250)}` });
  await joinOrgViaApi(bob, invite.body.link); // the join screen is covered in orgs.spec.js

  const bobId = (await api(page, "GET", `/api/orgs/${orgId}/members`)).body.members.find((m) => m.role === "member").userId;
  const teamId = (await api(page, "POST", `/api/orgs/${orgId}/teams`, { name: "Deciders" })).body.team.teamId;
  expect((await api(page, "POST", `/api/orgs/${orgId}/teams/${teamId}/members`, { userId: bobId })).status).toBe(201);
  expect((await api(page, "PUT", `/api/access/coin/${coinId}`, { principal: { type: "team", teamId }, role: "view" })).status).toBe(200);

  // Bob sees it as shared, can't edit or delete it, doesn't use up his own allowance, and can toss with it.
  await openCoinFlip(bob);
  const card = bob.locator("div").filter({ hasText: /^Team coinShared • Classic$/ }).last();
  await expect(card).toBeVisible();
  await expect(bob.getByTitle("Edit custom coin")).toHaveCount(0);
  await expect(bob.getByTitle("Delete custom coin")).toHaveCount(0);
  await expect(bob.getByText("Custom coins: 0/5 saved")).toBeVisible();
  await bob.getByText("Team coin", { exact: true }).click();
  await expect.poll(async () => (await api(bob, "GET", "/api/coin-flip")).body.activeId).toBe(coinId);

  // Removed from the org, the coin disappears and he's back on the default.
  expect((await api(page, "DELETE", `/api/orgs/${orgId}/members/${bobId}`)).status).toBe(200);
  await openCoinFlip(bob);
  await expect(bob.getByText("Team coin", { exact: true })).toHaveCount(0);
  expect((await api(bob, "GET", "/api/coin-flip")).body.activeId).toBe("preset:quarter");
  await context.close();
});
