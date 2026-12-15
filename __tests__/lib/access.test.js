jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access" } };
});

import { docClient } from "@/lib/dynamodb";
import { effectiveRole, EMPTY_CONTEXT } from "@/lib/access/resolve";
import { maxRole, roleAtLeast } from "@/lib/access/roles";
import { grantDiff, principalsOf } from "@/lib/access/grants";
import { loadUserContext } from "@/lib/access/context";
import * as sharing from "@/lib/access/sharing";
import * as lifecycle from "@/lib/access/lifecycle";
import { AccessConflictError, AccessError, AccessForbiddenError, AccessNotFoundError, mutateAsset } from "@/lib/access/store";
import * as orgs from "@/lib/orgs/store";
import * as teams from "@/lib/orgs/teams";
import { getNote, noteAdapter, NOTES, seedNote, seedOrgWorld } from "@/__tests__/helpers/accessFixtures";

const ACCESS = "WheelApp_Access";

describe("roles", () => {
  it("orders roles and takes the higher", () => {
    expect(roleAtLeast("edit", "view")).toBe(true);
    expect(roleAtLeast("view", "edit")).toBe(false);
    expect(roleAtLeast(null, "view")).toBe(false);
    expect(maxRole("view", "edit")).toBe("edit");
    expect(maxRole("manage", "edit")).toBe("manage");
    expect(maxRole(null, "view")).toBe("view");
    expect(maxRole(null, null)).toBe(null);
  });
});

describe("effectiveRole", () => {
  const ctx = (orgRoles = {}, teams = {}) => ({ orgRole: (o) => orgRoles[o] || null, teamIds: (o) => teams[o] || [], orgIds: () => Object.keys(orgRoles) });
  const asset = (fields) => ({ ownerId: "owner", orgId: null, access: {}, teamAccess: {}, orgAccess: null, grantOrgId: null, ...fields });

  it.each([
    ["the owner", asset({}), "owner", ctx(), "owner"],
    ["a direct grant", asset({ access: { u: "view" } }), "u", ctx(), "view"],
    ["no grant", asset({}), "u", ctx(), null],
    ["a team grant, as a team member", asset({ grantOrgId: "o", teamAccess: { t: "edit" } }), "u", ctx({ o: "member" }, { o: ["t"] }), "edit"],
    ["a team grant, not in the team", asset({ grantOrgId: "o", teamAccess: { t: "edit" } }), "u", ctx({ o: "member" }, { o: ["x"] }), null],
    ["a team grant, after leaving the org", asset({ grantOrgId: "o", teamAccess: { t: "edit" } }), "u", ctx({}, { o: ["t"] }), null],
    ["an org grant, as a member", asset({ grantOrgId: "o", orgAccess: "view" }), "u", ctx({ o: "member" }), "view"],
    ["an org grant for another org", asset({ grantOrgId: "o", orgAccess: "view" }), "u", ctx({ p: "member" }), null],
    ["highest of direct and team", asset({ access: { u: "view" }, grantOrgId: "o", teamAccess: { t: "edit" } }), "u", ctx({ o: "member" }, { o: ["t"] }), "edit"],
    ["an org admin on an org-owned asset", asset({ orgId: "o", grantOrgId: "o" }), "u", ctx({ o: "admin" }), "manage"],
    ["an org owner on an org-owned asset", asset({ orgId: "o", grantOrgId: "o" }), "u", ctx({ o: "owner" }), "manage"],
    ["an org admin on someone's personal asset", asset({ grantOrgId: "o", orgAccess: "view" }), "u", ctx({ o: "admin" }), "view"],
    ["an org member on an org-owned asset without grants", asset({ orgId: "o", grantOrgId: "o" }), "u", ctx({ o: "member" }), null],
    ["a stale team id from another org", asset({ grantOrgId: "o", teamAccess: { t: "edit" } }), "u", ctx({ p: "member" }, { p: ["t"] }), null],
  ])("%s", (_label, a, userId, c, expected) => {
    expect(effectiveRole(a, userId, c)).toBe(expected);
  });

  it("handles missing input", () => {
    expect(effectiveRole(null, "u", EMPTY_CONTEXT)).toBe(null);
    expect(effectiveRole(asset({}), null, EMPTY_CONTEXT)).toBe(null);
    expect(EMPTY_CONTEXT.teamRole("t")).toBe(null);
  });

  it("rejects unknown lifecycle events on registerLifecycleHandler", () => {
    const { registerLifecycleHandler, lifecycleHandlersFor } = require("@/lib/access/adapters");
    expect(() => registerLifecycleHandler("unknownEvent", "k", () => {})).toThrow(/Unknown lifecycle event/);
    expect(lifecycleHandlersFor("unknownEvent")).toEqual([]);
  });
});

describe("grant index", () => {
  it("lists principals, including the org home marker", () => {
    expect([...principalsOf({ ownerId: "o", orgId: "org", grantOrgId: "org", access: { u: "view" }, teamAccess: { t: "edit" }, orgAccess: "view" })]).toEqual([
      ["USER#u", "view"], ["TEAM#t", "edit"], ["ORG#org", "view"], ["ORGHOME#org", "home"],
    ]);
    expect(principalsOf({ ownerId: "o", teamAccess: { t: "edit" } }).size).toBe(0); // no grantOrgId: inert
  });

  it("writes only what changed, and marks personal org grants with ownerOrgKey", () => {
    const before = { ownerId: "a", access: { u: "view" }, grantOrgId: null };
    const after = { ownerId: "a", access: { u: "edit" }, grantOrgId: "org", teamAccess: { t: "view" } };
    const ops = grantDiff("note", "n-1", before, after);
    expect(ops.map((o) => (o.Put ? ["put", o.Put.Item.principalKey, o.Put.Item.ownerOrgKey] : ["del", o.Delete.Key.PK]))).toEqual([
      ["put", "USER#u", undefined], ["put", "TEAM#t", "a#org"],
    ]);
    expect(grantDiff("note", "n-1", after, after)).toEqual([]);
    expect(grantDiff("note", "n-1", after, null).every((o) => o.Delete)).toBe(true);
  });
});

describe("sharing", () => {
  let world;
  beforeEach(async () => {
    docClient.reset();
    world = await seedOrgWorld(docClient);
  });

  const index = () => docClient.items(ACCESS).map((g) => g.principalKey).sort();

  it("shares with a user by email and keeps the index in step", async () => {
    seedNote(docClient, {});
    await sharing.share("note", "n-1", "u-owner", { type: "user", identifier: "alice@corp.com" }, "view");
    expect(getNote(docClient).access).toEqual({ "u-alice": "view" });
    expect(index()).toEqual(["USER#u-alice"]);
    expect((await sharing.getSharing("note", "n-1", "u-alice")).role).toBe("view");
    await expect(sharing.getSharing("note", "n-1", "u-bob")).rejects.toThrow(AccessNotFoundError);
  });

  it("enforces the share role, no escalation, and limits", async () => {
    seedNote(docClient, { access: { "u-alice": "view", "u-bob": "edit" } });
    await expect(sharing.share("note", "n-1", "u-alice", { type: "user", userId: "u-carol" }, "view")).rejects.toThrow(AccessForbiddenError);
    await expect(sharing.share("note", "n-1", "u-owner", { type: "user", userId: "u-carol" }, "owner")).rejects.toThrow(AccessError);
    await sharing.share("note", "n-1", "u-bob", { type: "user", userId: "u-carol" }, "edit");
    await expect(sharing.share("note", "n-1", "u-owner", { type: "user", userId: "u-admin" }, "view")).rejects.toThrow(/at most 3/);
    await expect(sharing.share("note", "n-1", "u-owner", { type: "user", identifier: "nobody@corp.com" }, "view")).rejects.toThrow(/No account/);
    await expect(sharing.share("note", "n-1", "u-owner", { type: "user", userId: "u-owner" }, "view")).rejects.toThrow(/already own/);
    await expect(sharing.share("note", "n-1", "u-owner", { type: "planet" }, "view")).rejects.toThrow(AccessError);
  });

  it("shares with a team or the whole org, but only of an org the sharer belongs to", async () => {
    seedNote(docClient, {});
    await expect(sharing.share("note", "n-1", "u-outsider", { type: "team", teamId: world.core }, "view")).rejects.toThrow(AccessNotFoundError);
    seedNote(docClient, { ownerId: "u-outsider", noteId: "n-2" });
    await expect(sharing.share("note", "n-2", "u-outsider", { type: "team", teamId: world.core }, "view")).rejects.toThrow(/Team not found/);
    await expect(sharing.share("note", "n-2", "u-outsider", { type: "org", orgId: world.orgId }, "view")).rejects.toThrow(/Organization not found/);

    await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.core }, "edit");
    expect((await sharing.getSharing("note", "n-1", "u-alice")).role).toBe("edit");
    await expect(sharing.getSharing("note", "n-1", "u-bob")).rejects.toThrow(AccessNotFoundError);
    await sharing.share("note", "n-1", "u-owner", { type: "org", orgId: world.orgId }, "view");
    expect((await sharing.getSharing("note", "n-1", "u-bob")).role).toBe("view");
    const view = await sharing.getSharing("note", "n-1", "u-owner");
    expect(view).toMatchObject({ teams: [{ name: "Core", role: "edit" }], orgGrant: { name: "Acme", role: "view" }, canShare: true });
    expect(index()).toEqual(["ORG#" + world.orgId, "TEAM#" + world.core]);
  });

  it("keeps team and org grants to one organization", async () => {
    const other = (await orgs.createOrg("u-owner", { name: "Other", slug: "other" })).orgId;
    seedNote(docClient, {});
    await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.core }, "view");
    await expect(sharing.share("note", "n-1", "u-owner", { type: "org", orgId: other }, "view")).rejects.toThrow(AccessConflictError);
  });

  it("org-owned items: only their org, and members only unless the org allows anyone", async () => {
    seedNote(docClient, { orgId: world.orgId, grantOrgId: world.orgId });
    expect((await sharing.getSharing("note", "n-1", "u-admin")).role).toBe("manage");
    await expect(sharing.share("note", "n-1", "u-owner", { type: "user", userId: "u-outsider" }, "view")).rejects.toThrow(/only allows sharing with its members/);
    await orgs.updateOrgSettings(world.orgId, "u-boss", { externalSharing: "anyone" });
    await sharing.share("note", "n-1", "u-owner", { type: "user", userId: "u-outsider" }, "view");
    const other = (await orgs.createOrg("u-owner", { name: "Other", slug: "other" })).orgId;
    await expect(sharing.share("note", "n-1", "u-owner", { type: "org", orgId: other }, "view")).rejects.toThrow(/own organization/);
  });

  it("unshares; anyone can remove themselves; tidies grantOrgId", async () => {
    seedNote(docClient, { access: { "u-alice": "view" } });
    await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.ops }, "view");
    await expect(sharing.unshare("note", "n-1", "u-bob", "USER#u-alice")).rejects.toThrow(AccessForbiddenError);
    await sharing.unshare("note", "n-1", "u-alice", "USER#u-alice");
    await sharing.unshare("note", "n-1", "u-owner", `TEAM#${world.ops}`);
    expect(getNote(docClient)).toMatchObject({ access: {}, teamAccess: {}, grantOrgId: null });
    await expect(sharing.unshare("note", "n-1", "u-owner", `ORG#${world.orgId}`)).rejects.toThrow(AccessNotFoundError);
    expect(docClient.items(ACCESS)).toEqual([]);
  });

  it("moves personal items into an org and back out", async () => {
    seedNote(docClient, { access: { "u-outsider": "view" } });
    await expect(sharing.moveAsset("note", "n-1", "u-owner", world.orgId)).rejects.toThrow(/outside it first/);
    await sharing.unshare("note", "n-1", "u-owner", "USER#u-outsider");
    await expect(sharing.moveAsset("note", "n-1", "u-alice", world.orgId)).rejects.toThrow(AccessNotFoundError);
    await sharing.moveAsset("note", "n-1", "u-owner", world.orgId);
    expect(getNote(docClient)).toMatchObject({ orgId: world.orgId, grantOrgId: world.orgId });
    expect(index()).toContain(`ORGHOME#${world.orgId}`);
    await expect(sharing.moveAsset("note", "n-1", "u-owner", null)).rejects.toThrow(/Only an org admin/);
    await sharing.moveAsset("note", "n-1", "u-admin", null);
    expect(getNote(docClient)).toMatchObject({ orgId: null, ownerId: "u-admin" });
  });

  it("lists what's shared with me through every route, without my own items", async () => {
    seedNote(docClient, { noteId: "n-direct", title: "Direct", access: { "u-alice": "view" } });
    seedNote(docClient, { noteId: "n-team", title: "Team" });
    seedNote(docClient, { noteId: "n-org", title: "Org" });
    seedNote(docClient, { noteId: "n-mine", title: "Mine", ownerId: "u-alice", access: { "u-bob": "view" } });
    seedNote(docClient, { noteId: "n-home", title: "Home" });
    await sharing.share("note", "n-direct", "u-owner", { type: "user", userId: "u-alice" }, "view");
    await sharing.share("note", "n-team", "u-owner", { type: "team", teamId: world.core }, "edit");
    await sharing.share("note", "n-org", "u-owner", { type: "org", orgId: world.orgId }, "view");
    await sharing.moveAsset("note", "n-home", "u-owner", world.orgId);
    expect((await sharing.sharedWithMe("u-alice")).map((i) => [i.name, i.role])).toEqual([["Direct", "view"], ["Org", "view"], ["Team", "edit"]]);
    expect((await sharing.sharedWithMe("u-admin")).map((i) => [i.name, i.role])).toEqual([["Home", "manage"], ["Org", "view"]]);
    expect(await sharing.sharedWithMe("u-alice", "wheel")).toEqual([]);
  });

  it("retries on a concurrent change and then gives up", async () => {
    seedNote(docClient, {});
    docClient.beforeSend = (name, input, client) => {
      if (name === "TransactWriteCommand") client.put(NOTES, { ...client.get(NOTES, "NOTE#n-1"), version: client.get(NOTES, "NOTE#n-1").version + 1 });
    };
    await expect(mutateAsset(noteAdapter, "n-1", (a) => a)).rejects.toThrow(AccessConflictError);
  });

  it("claims items written before versions existed", async () => {
    docClient.put(NOTES, { PK: "NOTE#n-old", noteId: "n-old", title: "Old", ownerId: "u-owner", access: {} });
    await mutateAsset(noteAdapter, "n-old", (a) => ({ ...a, title: "New" }));
    expect(getNote(docClient, "n-old")).toMatchObject({ title: "New", version: 1 });
  });
});

describe("lifecycle", () => {
  let world;
  beforeEach(async () => {
    docClient.reset();
    world = await seedOrgWorld(docClient);
  });

  it("leaving an org strips grants that came through it and hands over stewarded items", async () => {
    // Alice's personal note shared into the org; an org note shared directly with her; an org note she stewards.
    seedNote(docClient, { noteId: "n-mine", ownerId: "u-alice" });
    await sharing.share("note", "n-mine", "u-alice", { type: "org", orgId: world.orgId }, "view");
    seedNote(docClient, { noteId: "n-orgdirect", orgId: world.orgId, grantOrgId: world.orgId });
    await sharing.share("note", "n-orgdirect", "u-owner", { type: "user", userId: "u-alice" }, "edit");
    seedNote(docClient, { noteId: "n-steward", ownerId: "u-alice" });
    await sharing.moveAsset("note", "n-steward", "u-alice", world.orgId);

    await orgs.removeMember(world.orgId, "u-boss", "u-alice");

    expect(getNote(docClient, "n-mine")).toMatchObject({ ownerId: "u-alice", orgAccess: null, grantOrgId: null });
    expect(getNote(docClient, "n-orgdirect").access).toEqual({});
    expect(getNote(docClient, "n-steward")).toMatchObject({ ownerId: "u-boss", orgId: world.orgId });
    expect(await sharing.sharedWithMe("u-alice")).toEqual([]);
  });

  it("deleting a team removes its grants", async () => {
    seedNote(docClient, {});
    await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.core }, "view");
    await teams.deleteTeam(world.orgId, world.core, "u-boss");
    expect(getNote(docClient)).toMatchObject({ teamAccess: {}, grantOrgId: null });
    expect(docClient.items(ACCESS)).toEqual([]);
  });

  it("purging an org returns its items to their stewards and clears org grants", async () => {
    seedNote(docClient, { noteId: "n-home" });
    await sharing.moveAsset("note", "n-home", "u-owner", world.orgId);
    await sharing.share("note", "n-home", "u-owner", { type: "team", teamId: world.core }, "edit");
    seedNote(docClient, { noteId: "n-personal", ownerId: "u-bob" });
    await sharing.share("note", "n-personal", "u-bob", { type: "org", orgId: world.orgId }, "view");
    await orgs.purgeOrg(world.orgId);
    expect(getNote(docClient, "n-home")).toMatchObject({ ownerId: "u-owner", orgId: null, grantOrgId: null, teamAccess: {} });
    expect(getNote(docClient, "n-personal")).toMatchObject({ orgAccess: null, grantOrgId: null });
    expect(docClient.items(ACCESS)).toEqual([]);
  });

  it("deleting an account removes it from everything shared with it", async () => {
    seedNote(docClient, { access: { "u-alice": "view", "u-bob": "edit" } });
    await lifecycle.onUserDeleted("u-alice");
    expect(getNote(docClient).access).toEqual({ "u-bob": "edit" });
  });

  it("ignores deleted orgs in the context", async () => {
    await orgs.deleteOrg(world.orgId, "u-boss", "Acme");
    const ctx = await loadUserContext("u-alice");
    expect(ctx.orgRole(world.orgId)).toBe(null);
    expect(ctx.teamIds(world.orgId)).toEqual([]);
  });
});

describe("edge paths", () => {
  let world;
  beforeEach(async () => {
    docClient.reset();
    world = await seedOrgWorld(docClient);
  });

  it("lists registered adapters and refuses moves of immovable types", async () => {
    const { allAdapters, registerAdapter } = require("@/lib/access/adapters");
    expect(allAdapters().map((a) => a.type)).toContain("note");
    registerAdapter({ ...noteAdapter, type: "fixed", canMove: false, key: (id) => ({ PK: `NOTE#${id}` }) });
    seedNote(docClient, {});
    await expect(sharing.moveAsset("fixed", "n-1", "u-owner", world.orgId)).rejects.toThrow(/can't be moved/);
  });

  it("refuses odd moves", async () => {
    seedNote(docClient, {});
    await expect(sharing.moveAsset("note", "n-1", "u-owner", null)).rejects.toThrow(/already personal/);
    await sharing.moveAsset("note", "n-1", "u-owner", world.orgId);
    await expect(sharing.moveAsset("note", "n-1", "u-owner", world.orgId)).rejects.toThrow(/already belongs/);
    seedNote(docClient, { noteId: "n-2" });
    const other = (await orgs.createOrg("u-owner", { name: "Other", slug: "other" })).orgId;
    await sharing.share("note", "n-2", "u-owner", { type: "org", orgId: other }, "view");
    await expect(sharing.moveAsset("note", "n-2", "u-owner", world.orgId)).rejects.toThrow(/another organization/);
  });

  it("enforces the team limit and an unknown team", async () => {
    seedNote(docClient, {});
    const third = (await teams.createTeam(world.orgId, "u-boss", { name: "Third" })).teamId;
    await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.core }, "view");
    await sharing.share("note", "n-1", "u-owner", { type: "team", teamId: world.ops }, "view");
    await expect(sharing.share("note", "n-1", "u-owner", { type: "team", teamId: third }, "view")).rejects.toThrow(/at most 2 teams/);
    await expect(sharing.share("note", "n-1", "u-owner", { type: "team", teamId: "nope" }, "view")).rejects.toThrow(/Team not found/);
  });

  it("lifecycle steps skip assets that are gone or untouched", async () => {
    seedNote(docClient, { access: { "u-alice": "view" } });
    const { DeleteCommand } = require("@aws-sdk/lib-dynamodb");
    await docClient.send(new DeleteCommand({ TableName: NOTES, Key: { PK: "NOTE#n-1" } }));
    await lifecycle.onUserDeleted("u-alice");
    await lifecycle.onTeamDeleted("no-such-team");
    await lifecycle.onOrgMemberRemoved(world.orgId, "u-nobody");
    docClient.put("WheelApp_Access", { PK: "GRANT#ghost#x#USER#u-bob", assetType: "ghost", assetId: "x", assetKey: "ghost#x", principalKey: "USER#u-bob", role: "view" });
    await lifecycle.onUserDeleted("u-bob");
  });
});
