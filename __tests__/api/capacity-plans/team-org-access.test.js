/**
 * Capacity plans as an access-layer asset: team, org and org-admin access
 * through the generic /api/access routes, enforced by the capacity routes.
 * User grants keep their PLANACCESS# items; WheelApp_Access only holds
 * team, org and org-home rows for plans.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: "WheelApp_Users", CapacityPlans: "WheelApp_CapacityPlans", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access", Audit: "WheelApp_Audit" },
  };
});
jest.mock("@/lib/session", () => ({ ...jest.requireActual("@/lib/session"), getSession: jest.fn() }));

const { docClient } = require("@/lib/dynamodb");
const { getSession } = require("@/lib/session");
const store = require("@/lib/capacity/store");
const orgs = require("@/lib/orgs/store");
const { seedOrgWorld } = require("@/__tests__/helpers/accessFixtures");
const list = require("@/app/api/capacity-plans/route");
const one = require("@/app/api/capacity-plans/[planId]/route");
const availability = require("@/app/api/capacity-plans/[planId]/availability/route");
const planAccess = require("@/app/api/capacity-plans/[planId]/access/route");
const leave = require("@/app/api/capacity-plans/[planId]/leave/route");
const sharing = require("@/app/api/access/[type]/[assetId]/route");
const unshare = require("@/app/api/access/[type]/[assetId]/[principalKey]/route");
const move = require("@/app/api/access/[type]/[assetId]/move/route");
const shared = require("@/app/api/access/shared/route");

const CP = "WheelApp_CapacityPlans";
const ACCESS = "WheelApp_Access";
const cfg = { name: "Roadmap", timeZone: "Australia/Sydney", unit: "points", hoursPerDay: 8, pointsPerDay: 2, workingDays: [1, 2, 3, 4, 5], cadenceStart: "2026-10-05", sprintWeeks: 2 };

const as = (userId) => getSession.mockResolvedValue(userId ? { userId, authAt: Date.now() } : null);
const params = (p) => ({ params: Promise.resolve(p) });
const req = (method, body, url = "http://localhost/x") =>
  new Request(url, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
const status = async (promise) => (await promise).status;

const view = (planId) => one.GET(req("GET"), params({ planId }));
const editDay = (planId, memberId = U.owner) => availability.PATCH(req("PATCH", { memberId, days: { "2026-10-05": 0.5 } }), params({ planId }));
const shareWith = (planId, principal, role) => sharing.PUT(req("PUT", { principal, role }), params({ type: "plan", assetId: planId }));
const listing = async (userId) => {
  as(userId);
  return (await list.GET()).json();
};

const U = Object.fromEntries(["boss", "admin", "owner", "alice", "bob", "outsider", "carol"].map((n, i) => [n, `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`]));
let world;
let planId;
beforeEach(async () => {
  docClient.reset();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  world = await seedOrgWorld(docClient, { id: (name) => U[name] });
  planId = (await store.createPlan(U.owner, cfg, [U.owner])).planId;
});
afterEach(() => jest.restoreAllMocks());

describe("team and org grants on a personal plan", () => {
  it("gives a team edit access, listed with the user's plans, and nobody else", async () => {
    as(U.owner);
    expect(await status(shareWith(planId, { type: "team", teamId: world.core }, "edit"))).toBe(200);

    as(U.alice);
    const data = await (await view(planId)).json();
    expect(data.role).toBe("edit");
    expect(await status(editDay(planId))).toBe(200);
    expect((await listing(U.alice)).editable.map((p) => p.planId)).toEqual([planId]);

    as(U.bob);
    expect(await status(view(planId))).toBe(404);
    expect(await status(editDay(planId))).toBe(404);
    expect((await listing(U.bob)).editable).toEqual([]);
  });

  it("gives the whole org view access, which can't edit or be left", async () => {
    as(U.owner);
    await shareWith(planId, { type: "org", orgId: world.orgId }, "view");
    as(U.bob);
    expect((await (await view(planId)).json()).role).toBe("view");
    expect(await status(editDay(planId))).toBe(403);
    expect((await listing(U.bob)).readOnly.map((p) => p.planId)).toEqual([planId]);
    const left = await leave.POST(req("POST"), params({ planId }));
    expect(left.status).toBe(400);
    expect((await left.json()).error).toMatch(/team or organization/);
  });

  it("loses access as soon as someone leaves the org", async () => {
    as(U.owner);
    await shareWith(planId, { type: "team", teamId: world.core }, "edit");
    await orgs.removeMember(world.orgId, U.boss, U.alice);
    as(U.alice);
    expect(await status(view(planId))).toBe(404);
    expect((await listing(U.alice)).editable).toEqual([]);
  });

  it("indexes team grants in WheelApp_Access and user grants only as PLANACCESS items", async () => {
    as(U.owner);
    await shareWith(planId, { type: "team", teamId: world.core }, "view");
    await shareWith(planId, { type: "user", userId: U.carol }, "edit");
    expect(docClient.items(ACCESS).map((g) => g.principalKey)).toEqual([`TEAM#${world.core}`]);
    expect(docClient.get(CP, `PLANACCESS#${planId}#${U.carol}`)).toMatchObject({ userId: U.carol, role: "edit" });
    expect((await listing(U.carol)).editable.map((p) => p.planId)).toEqual([planId]);

    as(U.owner);
    await unshare.DELETE(req("DELETE"), params({ type: "plan", assetId: planId, principalKey: encodeURIComponent(`USER#${U.carol}`) }));
    expect(docClient.get(CP, `PLANACCESS#${planId}#${U.carol}`)).toBeUndefined();
    as(U.carol);
    expect(await status(view(planId))).toBe(404);
  });

  it("removes the grant rows when the plan is deleted", async () => {
    as(U.owner);
    await shareWith(planId, { type: "team", teamId: world.core }, "view");
    expect(await status(one.DELETE(req("DELETE"), params({ planId })))).toBe(200);
    expect(docClient.items(ACCESS)).toEqual([]);
  });

  it("lets a team editor share, but not above their role or outside their orgs", async () => {
    as(U.owner);
    await shareWith(planId, { type: "team", teamId: world.core }, "view");
    as(U.alice);
    expect(await status(shareWith(planId, { type: "user", userId: U.bob }, "view"))).toBe(403);
    as(U.owner);
    await shareWith(planId, { type: "team", teamId: world.core }, "edit");
    as(U.alice);
    expect(await status(shareWith(planId, { type: "user", userId: U.bob }, "view"))).toBe(200);
    as(U.outsider);
    expect(await status(shareWith(planId, { type: "team", teamId: world.core }, "edit"))).toBe(404);
  });
});

describe("org-owned plans", () => {
  async function moveIntoOrg() {
    as(U.owner);
    const res = await move.POST(req("POST", { orgId: world.orgId }), params({ type: "plan", assetId: planId }));
    expect(res.status).toBe(200);
  }

  it("gives org admins edit (not owner) rights and lists the plan for them", async () => {
    await moveIntoOrg();
    as(U.admin);
    const data = await (await view(planId)).json();
    expect(data.role).toBe("edit");
    expect(await status(editDay(planId))).toBe(200);
    as(U.admin);
    expect(await status(one.PATCH(req("PATCH", { expectedVersion: data.plan.version, settings: { name: "Mine" } }), params({ planId })))).toBe(403);
    expect((await listing(U.admin)).editable.map((p) => [p.planId, p.orgId])).toEqual([[planId, world.orgId]]);
    as(U.alice);
    expect(await status(view(planId))).toBe(404);
  });

  it("refuses to share with outsiders unless the org allows it", async () => {
    await moveIntoOrg();
    as(U.owner);
    expect(await status(planAccess.PUT(req("PUT", { userId: U.outsider, role: "view" }), params({ planId })))).toBe(403);
    expect(await status(shareWith(planId, { type: "user", userId: U.outsider }, "view"))).toBe(403);
    expect(await status(planAccess.PUT(req("PUT", { userId: U.alice, role: "view" }), params({ planId })))).toBe(200);

    await orgs.updateOrgSettings(world.orgId, U.boss, { externalSharing: "anyone" });
    as(U.owner);
    expect(await status(planAccess.PUT(req("PUT", { userId: U.outsider, role: "view" }), params({ planId })))).toBe(200);
  });

  it("passes to the org owner, with the quota, when its steward leaves the org", async () => {
    await moveIntoOrg();
    as(U.owner);
    await planAccess.PUT(req("PUT", { userId: U.alice, role: "edit" }), params({ planId }));
    await orgs.leaveOrg(world.orgId, U.owner);

    const plan = docClient.get(CP, `PLAN#${planId}`);
    expect(plan.ownerId).toBe(U.boss);
    expect(docClient.get(CP, `PLANACCESS#${planId}#${U.boss}`)).toMatchObject({ role: "owner" });
    expect(docClient.get(CP, `PLANQUOTA#${U.boss}`).ownedCount).toBe(1);
    expect(docClient.get(CP, `PLANQUOTA#${U.owner}`).ownedCount).toBe(0);
    expect(docClient.items(ACCESS).find((g) => g.principalKey === `ORGHOME#${world.orgId}`).ownerId).toBe(U.boss);
    expect((await listing(U.boss)).owned.map((p) => p.planId)).toEqual([planId]);
    as(U.owner);
    expect(await status(view(planId))).toBe(404);
    as(U.alice);
    expect(await status(view(planId))).toBe(200);
  });

  it("removes a departing member's direct access to the org's plans", async () => {
    await moveIntoOrg();
    as(U.owner);
    await planAccess.PUT(req("PUT", { userId: U.bob, role: "edit" }), params({ planId }));
    await orgs.leaveOrg(world.orgId, U.bob);
    expect(docClient.get(CP, `PLAN#${planId}`).access).toEqual({});
    expect(docClient.get(CP, `PLANACCESS#${planId}#${U.bob}`)).toBeUndefined();
  });

  it("moves back to personal ownership for an org admin, within their plan limit", async () => {
    await moveIntoOrg();
    for (let i = 0; i < 10; i++) await store.createPlan(U.admin, cfg, [U.admin]);
    as(U.admin);
    const full = await move.POST(req("POST", { orgId: null }), params({ type: "plan", assetId: planId }));
    expect(full.status).toBe(409);
    expect((await full.json()).error).toMatch(/at most 10 plans/);

    as(U.boss);
    expect(await status(move.POST(req("POST", { orgId: null }), params({ type: "plan", assetId: planId })))).toBe(200);
    const plan = docClient.get(CP, `PLAN#${planId}`);
    expect(plan).toMatchObject({ ownerId: U.boss, orgId: null });
    // The previous steward keeps a "member" index item for their team row.
    expect(docClient.get(CP, `PLANACCESS#${planId}#${U.owner}`)).toMatchObject({ role: "member" });
    expect((await listing(U.boss)).owned.map((p) => p.planId)).toEqual([planId]);
  });

  it("appears in the generic shared-with-me listing for team members", async () => {
    as(U.owner);
    await shareWith(planId, { type: "team", teamId: world.ops }, "view");
    as(U.bob);
    const res = await shared.GET(req("GET", undefined, "http://localhost/api/access/shared?type=plan"));
    expect((await res.json()).items).toEqual([expect.objectContaining({ type: "plan", assetId: planId, role: "view" })]);
  });
});
