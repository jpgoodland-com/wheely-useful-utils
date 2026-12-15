/**
 * The access layer against real DynamoDB Local: PrincipalIndex queries with
 * begins_with on assetKey, OwnerOrgIndex, and the version / legacy-claim
 * conditions are checked by DynamoDB itself.
 *
 *   docker compose up -d dynamodb-local && node scripts/init-db.mjs
 *   DYNAMODB_INTEGRATION=1 npx jest __tests__/integration
 *
 * A test-only "itnote" asset type is stored in the Wheels table under a
 * NOTE# prefix; everything created is removed afterwards.
 */
const enabled = process.env.DYNAMODB_INTEGRATION === "1";
const run = enabled ? describe : describe.skip;

if (enabled) {
  process.env.DYNAMODB_ENDPOINT ||= "http://localhost:8000";
  process.env.AWS_ACCESS_KEY_ID ||= "fakeMyKeyId";
  process.env.AWS_SECRET_ACCESS_KEY ||= "fakeSecretAccessKey";
  process.env.AWS_REGION ||= "us-west-2";
}

const crypto = require("crypto");

run("access layer on DynamoDB Local", () => {
  let docClient, TableNames, PutCommand, DeleteCommand, GetCommand;
  let sharing, orgs, teams, lifecycle;
  const id = crypto.randomBytes(4).toString("hex");
  const u = { owner: `it-o-${id}`, alice: `it-a-${id}`, bob: `it-b-${id}` };
  const noteId = `n${id}`;
  let orgId;
  let teamId;

  beforeAll(async () => {
    ({ docClient, TableNames } = require("@/lib/dynamodb"));
    ({ PutCommand, DeleteCommand, GetCommand } = require("@aws-sdk/lib-dynamodb"));
    require("@/lib/access/adapters").registerAdapter({
      type: "itnote",
      table: () => TableNames.Wheels,
      key: (nid) => ({ PK: `NOTE#${nid}` }),
      idOf: (a) => a.noteId,
      idPattern: /^n[0-9a-f]{8}$/,
      name: (a) => a.title,
      limits: { users: 10, teams: 5 },
      shareMinRole: "edit",
      canMove: true,
    });
    sharing = require("@/lib/access/sharing");
    orgs = require("@/lib/orgs/store");
    teams = require("@/lib/orgs/teams");
    lifecycle = require("@/lib/access/lifecycle");
    for (const userId of Object.values(u)) {
      await docClient.send(new PutCommand({ TableName: TableNames.Users, Item: { PK: `USER#${userId}`, userId, username: userId, email: `${userId}@example.com`, EmailOrUsername: `${userId}@example.com` } }));
    }
    orgId = (await orgs.createOrg(u.owner, { name: "Access IT", slug: `it-acc-${id}` })).orgId;
    const { token } = await orgs.createInvite(orgId, u.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
    await orgs.acceptInvite(token, { userId: u.alice });
    await orgs.acceptInvite(token, { userId: u.bob });
    teamId = (await teams.createTeam(orgId, u.owner, { name: "IT team" })).teamId;
    await teams.addTeamMember(orgId, teamId, u.owner, u.alice);
    // A legacy item without a version.
    await docClient.send(new PutCommand({ TableName: TableNames.Wheels, Item: { PK: `NOTE#${noteId}`, noteId, title: "IT note", ownerId: u.owner, access: {} } }));
  });

  afterAll(async () => {
    await lifecycle.onUserDeleted(u.alice).catch(() => {});
    await docClient.send(new DeleteCommand({ TableName: TableNames.Wheels, Key: { PK: `NOTE#${noteId}` } }));
    await orgs.purgeOrg(orgId).catch(() => {});
    for (const userId of Object.values(u)) await docClient.send(new DeleteCommand({ TableName: TableNames.Users, Key: { PK: `USER#${userId}` } }));
  });

  it("shares with a team and finds it through PrincipalIndex with a type prefix", async () => {
    await sharing.share("itnote", noteId, u.owner, { type: "team", teamId }, "edit");
    const item = (await docClient.send(new GetCommand({ TableName: TableNames.Wheels, Key: { PK: `NOTE#${noteId}` } }))).Item;
    expect(item).toMatchObject({ version: 1, grantOrgId: orgId, teamAccess: { [teamId]: "edit" } });
    expect((await sharing.sharedWithMe(u.alice, "itnote")).map((i) => [i.assetId, i.role])).toEqual([[noteId, "edit"]]);
    expect(await sharing.sharedWithMe(u.bob, "itnote")).toEqual([]);
  });

  it("removes a personal item's org grants through OwnerOrgIndex when the owner leaves", async () => {
    await sharing.share("itnote", noteId, u.owner, { type: "org", orgId }, "view");
    expect((await sharing.sharedWithMe(u.bob, "itnote")).length).toBe(1);
    // The owner can't leave their own org; simulate the lifecycle step directly.
    await lifecycle.onOrgMemberRemoved(orgId, u.owner);
    const item = (await docClient.send(new GetCommand({ TableName: TableNames.Wheels, Key: { PK: `NOTE#${noteId}` } }))).Item;
    expect(item).toMatchObject({ grantOrgId: null, orgAccess: null, teamAccess: {} });
    expect(await sharing.sharedWithMe(u.bob, "itnote")).toEqual([]);
  });

  it("lists and authorises a capacity plan shared with a team, with no USER# rows for plans", async () => {
    const capacity = require("@/lib/capacity/store");
    const cfg = { name: "IT plan", timeZone: "UTC", unit: "points", hoursPerDay: 8, pointsPerDay: 2, workingDays: [1, 2, 3, 4, 5], cadenceStart: "2026-10-05", sprintWeeks: 2 };
    const plan = await capacity.createPlan(u.bob, cfg, [u.bob]);
    try {
      await sharing.share("plan", plan.planId, u.bob, { type: "team", teamId }, "edit");
      expect((await capacity.getPlanWithRole(plan.planId, u.alice)).role).toBe("edit");
      expect((await capacity.listPlansForUser(u.alice)).editable.map((p) => p.planId)).toEqual([plan.planId]);
      await expect(capacity.getPlanWithRole(plan.planId, u.owner)).rejects.toBeInstanceOf(capacity.NotFoundError);
      const userRow = await docClient.send(new GetCommand({ TableName: TableNames.Access, Key: { PK: `GRANT#plan#${plan.planId}#USER#${u.bob}` } }));
      expect(userRow.Item).toBeUndefined();
    } finally {
      await capacity.deletePlan(plan.planId, u.bob);
      await docClient.send(new DeleteCommand({ TableName: TableNames.CapacityPlans, Key: { PK: `PLANQUOTA#${u.bob}` } }));
    }
    const teamRow = await docClient.send(new GetCommand({ TableName: TableNames.Access, Key: { PK: `GRANT#plan#${plan.planId}#TEAM#${teamId}` } }));
    expect(teamRow.Item).toBeUndefined();
  });

  it("keeps TEAMSOURCE# in PrincipalIndex after TEAM# unshare and detaches on team deletion", async () => {
    const wheels = require("@/lib/wheels/store");
    const { mutateAsset } = require("@/lib/access/store");
    const tempTeamId = (await teams.createTeam(orgId, u.owner, { name: `Standup ${id}` })).teamId;
    const wheelId = crypto.randomUUID();
    const base = {
      PK: `WHEEL#${wheelId}`,
      wheelId,
      name: "IT Standup Wheel",
      ownerId: u.owner,
      orgId,
      grantOrgId: orgId,
      access: {},
      teamAccess: { [tempTeamId]: "view" },
      orgAccess: null,
      categories: [{ id: "c1", name: "Alice", weight: 10, color: "#ffffff", memberId: u.alice }],
      version: 1,
    };
    await docClient.send(new PutCommand({ TableName: TableNames.Wheels, Item: base }));
    try {
      await mutateAsset(wheels.wheelAdapter, wheelId, (w) => ({ ...w, source: { type: "team", orgId, teamId: tempTeamId } }), { system: true });
      const tsKey = { PK: wheels.teamSourcePk(wheelId, tempTeamId) };
      expect((await docClient.send(new GetCommand({ TableName: TableNames.Access, Key: tsKey }))).Item).toMatchObject({
        principalKey: `TEAMSOURCE#${tempTeamId}`,
        assetKey: `wheel#${wheelId}`,
      });

      // Unsharing TEAM# leaves TEAMSOURCE# in place.
      await sharing.unshare("wheel", wheelId, u.owner, `TEAM#${tempTeamId}`);
      expect((await docClient.send(new GetCommand({ TableName: TableNames.Access, Key: tsKey }))).Item).toBeDefined();

      // Deleting the team finds the wheel via TEAMSOURCE# and detaches it.
      await teams.deleteTeam(orgId, tempTeamId, u.owner);
      const detached = (await docClient.send(new GetCommand({ TableName: TableNames.Wheels, Key: { PK: `WHEEL#${wheelId}` } }))).Item;
      expect(detached.source).toBeUndefined();
      expect(detached.categories[0].memberId).toBeUndefined();
      expect((await docClient.send(new GetCommand({ TableName: TableNames.Access, Key: tsKey }))).Item).toBeUndefined();
    } finally {
      await wheels.deleteWheel(wheelId, u.owner).catch(() => {});
    }
  });
});
