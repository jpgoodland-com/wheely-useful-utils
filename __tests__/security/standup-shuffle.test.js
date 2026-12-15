/**
 * Standup Shuffle security regressions:
 *  - memberId redaction across GET list, GET detail, and POST spin
 *  - loadUserContext().teamRole() with no extra queries
 *  - updateCategories keeps stored memberId, ignores client memberId, rejects duplicate ids
 *  - system-managed TEAMSOURCE#<teamId> index item cannot be unshared
 *  - team wheels cannot be shared outside their org even when externalSharing is "anyone"
 *  - detach (source + memberId + TEAMSOURCE# stripped) on team delete, org purge, and move-out
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return {
    docClient: createFakeDynamo(),
    TableNames: {
      Users: "WheelApp_Users",
      Wheels: "WheelApp_Wheels",
      Orgs: "WheelApp_Orgs",
      Access: "WheelApp_Access",
      Audit: "WheelApp_Audit",
      CapacityPlans: "WheelApp_CapacityPlans",
      CoinFlip: "WheelApp_CoinFlip",
    },
  };
});
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/secureRandom", () => ({ secureRandomFloat: jest.fn(() => 0) }));
jest.mock("@/lib/session", () => ({
  ...jest.requireActual("@/lib/session"),
  getSession: jest.fn(),
}));

const { docClient } = require("@/lib/dynamodb");
const { getSession } = require("@/lib/session");
const { seedOrgWorld } = require("@/__tests__/helpers/accessFixtures");
const { loadUserContext } = require("@/lib/access/context");
const { grantDiff } = require("@/lib/access/grants");
const sharing = require("@/lib/access/sharing");
const { AccessForbiddenError, AccessNotFoundError, mutateAsset } = require("@/lib/access/store");
const orgs = require("@/lib/orgs/store");
const teams = require("@/lib/orgs/teams");
const { deleteWheel, teamSourcePk, wheelAdapter, wheelSideItems } = require("@/lib/wheels/store");
const wheelsRoute = require("@/app/api/wheels/route");
const wheelIdRoute = require("@/app/api/wheels/[id]/route");
const spinRoute = require("@/app/api/wheels/[id]/spin/route");
const accessRoute = require("@/app/api/access/[type]/[assetId]/route");
const accessPrincipalRoute = require("@/app/api/access/[type]/[assetId]/[principalKey]/route");
const accessMoveRoute = require("@/app/api/access/[type]/[assetId]/move/route");

const WHEELS = "WheelApp_Wheels";
const ACCESS = "WheelApp_Access";
const WID = "00000000-0000-4000-8000-0000000000d1";
const WID_PLAIN = "00000000-0000-4000-8000-0000000000d2";
const WID_SINGLE = "00000000-0000-4000-8000-0000000000d3";

const as = (userId) => getSession.mockResolvedValue(userId ? { userId, username: userId, authAt: Date.now() } : null);
const req = (method, body, url = "http://localhost:3000/x") =>
  new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
const params = (p) => ({ params: Promise.resolve(p) });

function seedTeamWheel(world, { wheelId = WID, ownerId = "u-owner", categories, teamAccess, access = {}, orgAccess = null } = {}) {
  const wheel = {
    PK: `WHEEL#${wheelId}`,
    wheelId,
    name: "Core Standup",
    ownerId,
    orgId: world.orgId,
    grantOrgId: world.orgId,
    access,
    teamAccess: teamAccess ?? { [world.core]: "view" },
    orgAccess,
    source: { type: "team", orgId: world.orgId, teamId: world.core },
    categories: categories ?? [
      { id: "c-lead", name: "Owner", weight: 10, color: "#111111", memberId: "u-owner" },
      { id: "c-alice", name: "Alice", weight: 10, color: "#222222", memberId: "u-alice" },
    ],
    version: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  docClient.put(WHEELS, wheel);
  for (const op of grantDiff("wheel", wheelId, null, wheel)) docClient.put(ACCESS, op.Put.Item);
  for (const op of wheelSideItems(null, wheel)) docClient.put(ACCESS, op.Put.Item);
  return wheel;
}

let world;
beforeEach(async () => {
  docClient.reset();
  jest.clearAllMocks();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  world = await seedOrgWorld(docClient);
  // Make u-owner the lead of Core (u-alice is already a regular member of Core).
  await teams.addTeamMember(world.orgId, world.core, "u-boss", "u-owner", "lead");
  // Make u-bob the lead of Ops (a different team in the same org).
  await teams.setTeamRole(world.orgId, world.ops, "u-boss", "u-bob", "lead");
});
afterEach(() => jest.restoreAllMocks());

describe("loadUserContext teamRole()", () => {
  it("exposes live team roles with no extra DynamoDB queries", async () => {
    docClient.calls.length = 0;
    const leadCtx = await loadUserContext("u-owner");
    expect(docClient.calls.map((c) => c.name)).toEqual(["QueryCommand", "BatchGetCommand"]);
    expect(leadCtx.teamRole(world.core)).toBe("lead");
    expect(leadCtx.teamRole(world.ops)).toBe(null);
    expect(leadCtx.teamRole("toString")).toBe(null);

    const memberCtx = await loadUserContext("u-alice");
    expect(memberCtx.teamRole(world.core)).toBe("member");

    await orgs.deleteOrg(world.orgId, "u-boss", "Acme");
    const deletedOrgCtx = await loadUserContext("u-owner");
    expect(deletedOrgCtx.teamRole(world.core)).toBe(null);
  });
});

describe("memberId redaction across GET list, GET detail, and POST spin", () => {
  it("strips memberId for regular team members and same-org viewers (including leads of other teams)", async () => {
    seedTeamWheel(world, { access: { "u-bob": "edit" } });

    for (const userId of ["u-alice", "u-bob"]) {
      as(userId);
      const listBody = await (await wheelsRoute.GET(req("GET"))).json();
      const listed = listBody.find((w) => w.wheelId === WID);
      expect(listed).toBeDefined();
      expect(listed.categories.every((c) => c.memberId === undefined)).toBe(true);
      expect(JSON.stringify(listed.categories)).not.toContain("memberId");

      const detailRes = await wheelIdRoute.GET(req("GET"), params({ id: WID }));
      expect(detailRes.status).toBe(200);
      const detailBody = await detailRes.json();
      expect(detailBody.categories.every((c) => c.memberId === undefined)).toBe(true);
      expect(JSON.stringify(detailBody.categories)).not.toContain("memberId");

      const spinRes = await spinRoute.POST(req("POST", {}), params({ id: WID }));
      expect(spinRes.status).toBe(200);
      const spinBody = await spinRes.json();
      expect(spinBody.winners.every((c) => c.memberId === undefined)).toBe(true);
      expect(spinBody.newCategories.every((c) => c.memberId === undefined)).toBe(true);
      expect(JSON.stringify(spinBody)).not.toContain("memberId");
    }
  });

  it("includes memberId in list/detail for the source team lead, org admin, and org owner, but always strips it from spin", async () => {
    seedTeamWheel(world);

    for (const userId of ["u-owner", "u-admin", "u-boss"]) {
      as(userId);
      const listBody = await (await wheelsRoute.GET(req("GET"))).json();
      const listed = listBody.find((w) => w.wheelId === WID);
      expect(listed.categories.map((c) => c.memberId)).toEqual(["u-owner", "u-alice"]);

      const detailBody = await (await wheelIdRoute.GET(req("GET"), params({ id: WID }))).json();
      expect(detailBody.categories.map((c) => c.memberId)).toEqual(["u-owner", "u-alice"]);

      const spinRes = await spinRoute.POST(req("POST", {}), params({ id: WID }));
      expect(spinRes.status).toBe(200);
      const spinBody = await spinRes.json();
      expect(spinBody.winners.every((c) => c.memberId === undefined)).toBe(true);
      expect(spinBody.newCategories.every((c) => c.memberId === undefined)).toBe(true);
      expect(JSON.stringify(spinBody)).not.toContain("memberId");
    }

    // Stored categories in DynamoDB keep their memberIds after spinning.
    const stored = docClient.get(WHEELS, `WHEEL#${WID}`);
    expect(stored.categories.map((c) => c.memberId)).toEqual(["u-owner", "u-alice"]);
  });

  it("strips memberId even from the wheel steward once demoted from team lead, and on 1-category spins", async () => {
    seedTeamWheel(world);
    await teams.setTeamRole(world.orgId, world.core, "u-boss", "u-owner", "member");

    as("u-owner");
    const listBody = await (await wheelsRoute.GET(req("GET"))).json();
    expect(listBody.find((w) => w.wheelId === WID).categories.every((c) => c.memberId === undefined)).toBe(true);
    const detailBody = await (await wheelIdRoute.GET(req("GET"), params({ id: WID }))).json();
    expect(detailBody.categories.every((c) => c.memberId === undefined)).toBe(true);

    // 1-category fast path in spinWheel must also strip memberId even for an org admin.
    seedTeamWheel(world, {
      wheelId: WID_SINGLE,
      categories: [{ id: "c-only", name: "Alice", weight: 10, color: "#111111", memberId: "u-alice" }],
    });
    as("u-admin");
    const singleSpin = await (await spinRoute.POST(req("POST", {}), params({ id: WID_SINGLE }))).json();
    expect(singleSpin.winners[0].memberId).toBeUndefined();
    expect(singleSpin.newCategories[0].memberId).toBeUndefined();
  });
});

describe("updateCategories: memberId preservation and duplicate id rejection", () => {
  it("ignores client-sent memberId, keeps stored memberId for matching ids, and rejects duplicate ids", async () => {
    seedTeamWheel(world, { access: { "u-bob": "edit" } });

    // Non-lead editor omits memberId on c-alice, spoofs memberId on c-lead, and injects memberId on a new category.
    as("u-bob");
    const res = await wheelIdRoute.PUT(
      req("PUT", {
        action: "updateCategories",
        payload: [
          { id: "c-lead", name: "Lead Renamed", weight: 12, color: "#aaa", memberId: "u-outsider" },
          { id: "c-alice", name: "Alice Renamed", weight: 8, color: "#bbb" },
          { name: "Guest", weight: 10, color: "#ccc", memberId: "u-boss" },
          { id: "toString", name: "Proto", weight: 5, color: "#ddd", memberId: "u-admin" },
        ],
      }),
      params({ id: WID })
    );
    expect(res.status).toBe(200);

    const saved = docClient.get(WHEELS, `WHEEL#${WID}`).categories;
    expect(saved[0]).toMatchObject({ id: "c-lead", name: "Lead Renamed", memberId: "u-owner" });
    expect(saved[1]).toMatchObject({ id: "c-alice", name: "Alice Renamed", memberId: "u-alice" });
    expect(saved[2].memberId).toBeUndefined();
    expect(saved[3]).toMatchObject({ id: "toString", name: "Proto" });
    expect(saved[3].memberId).toBeUndefined();

    // Duplicate category ids are rejected with 400 and do not mutate stored state.
    const beforeVersion = docClient.get(WHEELS, `WHEEL#${WID}`).version;
    const dupRes = await wheelIdRoute.PUT(
      req("PUT", {
        action: "updateCategories",
        payload: [
          { id: "c-alice", name: "Alice 1", weight: 10, color: "#111" },
          { id: "c-alice", name: "Alice 2", weight: 10, color: "#222" },
        ],
      }),
      params({ id: WID })
    );
    expect(dupRes.status).toBe(400);
    expect(docClient.get(WHEELS, `WHEEL#${WID}`).version).toBe(beforeVersion);
  });

  it("drops client-sent memberId on POST /api/wheels", async () => {
    as("u-owner");
    const res = await wheelsRoute.POST(
      req("POST", { name: "Plain", categories: [{ name: "X", memberId: "u-boss" }] })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.categories[0].memberId).toBeUndefined();
    expect(docClient.get(WHEELS, `WHEEL#${body.wheelId}`).categories[0].memberId).toBeUndefined();
  });
});

describe("TEAMSOURCE# index item and external-sharing block", () => {
  it("writes TEAMSOURCE#<teamId> via mutateAsset, refuses unshare() on it, and cleans it on deleteWheel", async () => {
    seedTeamWheel(world);
    const tsPk = teamSourcePk(WID, world.core);
    expect(docClient.get(ACCESS, tsPk)).toMatchObject({
      principalKey: `TEAMSOURCE#${world.core}`,
      assetType: "wheel",
      assetId: WID,
      assetKey: `wheel#${WID}`,
      ownerId: "u-owner",
    });

    // Direct attempt to unshare TEAMSOURCE# fails with 404 and leaves the row intact.
    as("u-owner");
    const directUnshare = await accessPrincipalRoute.DELETE(
      req("DELETE"),
      params({ type: "wheel", assetId: WID, principalKey: encodeURIComponent(`TEAMSOURCE#${world.core}`) })
    );
    expect(directUnshare.status).toBe(404);
    expect(docClient.get(ACCESS, tsPk)).toBeDefined();

    // Unsharing the user-visible TEAM# grant removes TEAM# but keeps TEAMSOURCE#.
    const teamUnshare = await accessPrincipalRoute.DELETE(
      req("DELETE"),
      params({ type: "wheel", assetId: WID, principalKey: encodeURIComponent(`TEAM#${world.core}`) })
    );
    expect(teamUnshare.status).toBe(200);
    expect(docClient.get(ACCESS, `GRANT#wheel#${WID}#TEAM#${world.core}`)).toBeUndefined();
    expect(docClient.get(ACCESS, tsPk)).toBeDefined();

    // Steward handover updates ownerId on TEAMSOURCE# inside mutateAsset.
    await mutateAsset(wheelAdapter, WID, (w) => ({ ...w, ownerId: "u-boss" }), { system: true });
    expect(docClient.get(ACCESS, tsPk).ownerId).toBe("u-boss");

    // Deleting the wheel removes TEAMSOURCE# in the same transaction.
    await deleteWheel(WID, "u-boss");
    expect(docClient.get(WHEELS, `WHEEL#${WID}`)).toBeUndefined();
    expect(docClient.get(ACCESS, tsPk)).toBeUndefined();
  });

  it("refuses cross-org sharing (403) even when externalSharing is 'anyone', while allowing same-org sharing", async () => {
    await orgs.updateOrgSettings(world.orgId, "u-boss", { externalSharing: "anyone" });
    seedTeamWheel(world);

    as("u-owner");
    // Generic access route refuses outsider with 403.
    const externalAccess = await accessRoute.PUT(
      req("PUT", { principal: { type: "user", userId: "u-outsider" }, role: "view" }),
      params({ type: "wheel", assetId: WID })
    );
    expect(externalAccess.status).toBe(403);

    // Wheel-specific PUT share route also refuses outsider with 403.
    const externalWheel = await wheelIdRoute.PUT(
      req("PUT", { action: "share", payload: { identifier: "outsider@corp.com", role: "viewer" } }),
      params({ id: WID })
    );
    expect(externalWheel.status).toBe(403);

    // Sharing with another org is also 403.
    const otherOrg = (await orgs.createOrg("u-owner", { name: "Other", slug: "other" })).orgId;
    const crossOrg = await accessRoute.PUT(
      req("PUT", { principal: { type: "org", orgId: otherOrg }, role: "view" }),
      params({ type: "wheel", assetId: WID })
    );
    expect(crossOrg.status).toBe(403);

    // Same-org user (outside the source team), same-org team, and same-org org-wide sharing are allowed.
    const sameOrgUser = await accessRoute.PUT(
      req("PUT", { principal: { type: "user", userId: "u-bob" }, role: "view" }),
      params({ type: "wheel", assetId: WID })
    );
    expect(sameOrgUser.status).toBe(200);

    const sameOrgTeam = await accessRoute.PUT(
      req("PUT", { principal: { type: "team", teamId: world.ops }, role: "view" }),
      params({ type: "wheel", assetId: WID })
    );
    expect(sameOrgTeam.status).toBe(200);

    // Control: an ordinary (non-team-sourced) org wheel can still be shared externally when externalSharing is "anyone".
    const plain = {
      PK: `WHEEL#${WID_PLAIN}`,
      wheelId: WID_PLAIN,
      name: "Plain Org Wheel",
      ownerId: "u-owner",
      orgId: world.orgId,
      grantOrgId: world.orgId,
      access: {},
      teamAccess: {},
      orgAccess: null,
      categories: [{ id: "c1", name: "A", weight: 10, color: "#fff" }],
      version: 1,
    };
    docClient.put(WHEELS, plain);
    for (const op of grantDiff("wheel", WID_PLAIN, null, plain)) docClient.put(ACCESS, op.Put.Item);
    await sharing.share("wheel", WID_PLAIN, "u-owner", { type: "user", userId: "u-outsider" }, "view");
    expect(docClient.get(WHEELS, `WHEEL#${WID_PLAIN}`).access["u-outsider"]).toBe("view");
  });
});

describe("detach on team delete, org purge, and move-out", () => {
  it("detaches on team delete even if TEAM# was already unshared, leaving an ordinary org wheel", async () => {
    seedTeamWheel(world);
    // Unshare the TEAM# grant first to prove detach uses TEAMSOURCE# rather than TEAM#.
    await sharing.unshare("wheel", WID, "u-owner", `TEAM#${world.core}`);
    expect(docClient.get(ACCESS, teamSourcePk(WID, world.core))).toBeDefined();

    await teams.deleteTeam(world.orgId, world.core, "u-boss");

    const after = docClient.get(WHEELS, `WHEEL#${WID}`);
    expect(after.orgId).toBe(world.orgId);
    expect(after.source).toBeUndefined();
    expect(after.teamAccess).toEqual({});
    expect(after.categories.every((c) => c.memberId === undefined)).toBe(true);
    expect(docClient.get(ACCESS, teamSourcePk(WID, world.core))).toBeUndefined();
  });

  it("detaches on org purge, returning an ordinary personal wheel with no source, memberId, or index rows", async () => {
    seedTeamWheel(world);
    await sharing.unshare("wheel", WID, "u-owner", `TEAM#${world.core}`);

    await orgs.purgeOrg(world.orgId);

    const after = docClient.get(WHEELS, `WHEEL#${WID}`);
    expect(after.orgId).toBeNull();
    expect(after.grantOrgId).toBeNull();
    expect(after.ownerId).toBe("u-owner");
    expect(after.source).toBeUndefined();
    expect(after.teamAccess).toEqual({});
    expect(after.categories.every((c) => c.memberId === undefined)).toBe(true);
    expect(docClient.items(ACCESS)).toEqual([]);
  });

  it("detaches atomically on move-out (moveAsset(..., null)) and blocks non-admins from moving it", async () => {
    seedTeamWheel(world);

    as("u-owner");
    const denied = await accessMoveRoute.POST(
      req("POST", { orgId: null }),
      params({ type: "wheel", assetId: WID })
    );
    expect(denied.status).toBe(403);
    expect(docClient.get(WHEELS, `WHEEL#${WID}`).source).toBeDefined();

    as("u-admin");
    const moved = await accessMoveRoute.POST(
      req("POST", { orgId: null }),
      params({ type: "wheel", assetId: WID })
    );
    expect(moved.status).toBe(200);

    const after = docClient.get(WHEELS, `WHEEL#${WID}`);
    expect(after.orgId).toBeNull();
    expect(after.ownerId).toBe("u-admin");
    expect(after.source).toBeUndefined();
    expect(after.categories.every((c) => c.memberId === undefined)).toBe(true);
    expect(docClient.get(ACCESS, teamSourcePk(WID, world.core))).toBeUndefined();
    expect(docClient.get(ACCESS, `GRANT#wheel#${WID}#ORGHOME#${world.orgId}`)).toBeUndefined();

    // Even the org admin no longer sees any memberId after move-out.
    const detail = await (await wheelIdRoute.GET(req("GET"), params({ id: WID }))).json();
    expect(detail.categories.every((c) => c.memberId === undefined)).toBe(true);
  });

  it("refuses unshare on unknown principalKey directly through sharing.unshare", async () => {
    seedTeamWheel(world);
    await expect(sharing.unshare("wheel", WID, "u-owner", `TEAMSOURCE#${world.core}`)).rejects.toThrow(AccessNotFoundError);
    await expect(sharing.assertMayShareWith(docClient.get(WHEELS, `WHEEL#${WID}`), "u-outsider")).rejects.toThrow(AccessForbiddenError);
  });
});
