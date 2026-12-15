/**
 * Sharing escalation regressions (security plan findings H9 and M6).
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access" } };
});

const { docClient } = require("@/lib/dynamodb");
const sharing = require("@/lib/access/sharing");
const orgs = require("@/lib/orgs/store");
const teams = require("@/lib/orgs/teams");
const { getNote, seedNote, seedOrgWorld } = require("@/__tests__/helpers/accessFixtures");

let world;
beforeEach(async () => {
  docClient.reset();
  world = await seedOrgWorld(docClient);
});

it("a viewer can't share, and an editor can't hand out more than edit", async () => {
  seedNote(docClient, { access: { "u-alice": "view", "u-bob": "edit" } });
  await expect(sharing.share("note", "n-1", "u-alice", { type: "user", userId: "u-carol" }, "view")).rejects.toThrow(/can't change/);
  await expect(sharing.share("note", "n-1", "u-bob", { type: "user", userId: "u-carol" }, "owner")).rejects.toThrow(/view or edit/);
  await expect(sharing.unshare("note", "n-1", "u-alice", "USER#u-bob")).rejects.toThrow(/can't change/);
});

it("an outsider can't reach another org's team or org with a guessed id", async () => {
  const mine = (await orgs.createOrg("u-outsider", { name: "Mine", slug: "mine" })).orgId;
  seedNote(docClient, { ownerId: "u-outsider" });
  await expect(sharing.share("note", "n-1", "u-outsider", { type: "team", teamId: world.core }, "edit")).rejects.toThrow(/not found/);
  await expect(sharing.share("note", "n-1", "u-outsider", { type: "org", orgId: world.orgId }, "edit")).rejects.toThrow(/not found/);
  await sharing.share("note", "n-1", "u-outsider", { type: "org", orgId: mine }, "view");
  expect(getNote(docClient).grantOrgId).toBe(mine);
});

it("org-owned items stay inside the org unless it allows external sharing (H9)", async () => {
  seedNote(docClient, { orgId: world.orgId, grantOrgId: world.orgId });
  await expect(sharing.share("note", "n-1", "u-owner", { type: "user", identifier: "outsider@corp.com" }, "view")).rejects.toThrow(/only allows sharing with its members/);
  // An admin of a different org can't pull it out either.
  await expect(sharing.moveAsset("note", "n-1", "u-outsider", null)).rejects.toThrow(/Not found/);
  // A plain member can't move it out.
  await sharing.share("note", "n-1", "u-owner", { type: "user", userId: "u-bob" }, "edit");
  await expect(sharing.moveAsset("note", "n-1", "u-bob", null)).rejects.toThrow(/Only an org admin/);
});

it("a team grant gives nothing to people outside the team or org, or after removal", async () => {
  seedNote(docClient, {});
  await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.core }, "edit");
  await expect(sharing.getSharing("note", "n-1", "u-outsider")).rejects.toThrow(/Not found/);
  await expect(sharing.getSharing("note", "n-1", "u-bob")).rejects.toThrow(/Not found/);
  expect((await sharing.getSharing("note", "n-1", "u-alice")).role).toBe("edit");
  await teams.removeTeamMember(world.orgId, world.core, "u-boss", "u-alice");
  await expect(sharing.getSharing("note", "n-1", "u-alice")).rejects.toThrow(/Not found/);
});

it("being an org admin gives nothing on members' personal items", async () => {
  seedNote(docClient, { ownerId: "u-alice" });
  await expect(sharing.getSharing("note", "n-1", "u-admin")).rejects.toThrow(/Not found/);
  await expect(sharing.getSharing("note", "n-1", "u-boss")).rejects.toThrow(/Not found/);
});
