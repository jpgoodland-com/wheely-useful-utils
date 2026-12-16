jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Orgs: "WheelApp_Orgs" } };
});

import { docClient } from "@/lib/dynamodb";
import * as orgs from "@/lib/orgs/store";
import * as teams from "@/lib/orgs/teams";
import { OrgConflictError, OrgError, OrgForbiddenError, OrgNotFoundError } from "@/lib/orgs/validate";
import { seedUser } from "@/__tests__/helpers/users";

const ORGS = "WheelApp_Orgs";
const U = { owner: "u-owner", admin: "u-admin", lead: "u-lead", member: "u-member", other: "u-other", outsider: "u-outsider" };

let orgId;
beforeEach(async () => {
  docClient.reset();
  for (const [name, userId] of Object.entries(U)) seedUser(docClient, { userId, username: name, email: `${name}@corp.com` });
  orgId = (await orgs.createOrg(U.owner, { name: "Acme", slug: "acme" })).orgId;
  const { token } = await orgs.createInvite(orgId, U.owner, { kind: "link", role: "member", days: 7, maxUses: 10 });
  for (const u of [U.admin, U.lead, U.member, U.other]) await orgs.acceptInvite(token, { userId: u });
  await orgs.changeRole(orgId, U.owner, U.admin, "admin");
});

async function coreTeam() {
  const team = await teams.createTeam(orgId, U.admin, { name: "Core", description: "Platform" });
  await teams.addTeamMember(orgId, team.teamId, U.admin, U.lead, "lead");
  await teams.addTeamMember(orgId, team.teamId, U.admin, U.member);
  return team;
}

describe("validation", () => {
  it("accepts and tidies names, and rejects unsafe ones", () => {
    expect(teams.normalizeTeamInput({ name: "  Front   end  " })).toEqual({ name: "Front end" });
    expect(() => teams.normalizeTeamInput({ name: "<b>" })).toThrow(OrgError);
    expect(() => teams.normalizeTeamInput({ name: "x".repeat(49) })).toThrow(OrgError);
    expect(() => teams.normalizeTeamInput({ name: "Ok", description: "x".repeat(201) })).toThrow(OrgError);
    expect(() => teams.normalizeTeamInput({}, { partial: true })).toThrow(/Nothing/);
    expect(() => teams.normalizeTeamRole("admin")).toThrow(OrgError);
  });
});

describe("teams", () => {
  it("org admins create teams; names are unique per org, case-insensitively", async () => {
    await expect(teams.createTeam(orgId, U.member, { name: "Core" })).rejects.toThrow(OrgForbiddenError);
    await coreTeam();
    await expect(teams.createTeam(orgId, U.owner, { name: "core" })).rejects.toThrow(/already a team/);
    const list = await teams.listTeams(orgId, U.member);
    expect(list).toEqual([expect.objectContaining({ name: "Core", memberCount: 2, myRole: "member" })]);
  });

  it("is invisible outside the org, and team ids from another org are not found", async () => {
    const team = await coreTeam();
    await expect(teams.listTeams(orgId, U.outsider)).rejects.toThrow(OrgNotFoundError);
    const other = (await orgs.createOrg(U.outsider, { name: "Other", slug: "other" })).orgId;
    await expect(teams.getTeam(other, team.teamId, U.outsider)).rejects.toThrow(OrgNotFoundError);
    await expect(teams.addTeamMember(other, team.teamId, U.outsider, U.outsider)).rejects.toThrow(OrgNotFoundError);
    await expect(teams.getTeam(orgId, "../x", U.owner)).rejects.toThrow(OrgNotFoundError);
  });

  it("only admins rename or delete; renaming frees the old name", async () => {
    const team = await coreTeam();
    await expect(teams.updateTeam(orgId, team.teamId, U.lead, { name: "Mine" })).rejects.toThrow(OrgForbiddenError);
    await teams.updateTeam(orgId, team.teamId, U.admin, { name: "Platform" });
    await teams.createTeam(orgId, U.admin, { name: "Core" });
    await expect(teams.deleteTeam(orgId, team.teamId, U.lead)).rejects.toThrow(OrgForbiddenError);
    await teams.deleteTeam(orgId, team.teamId, U.owner);
    expect(docClient.items(ORGS).filter((i) => i.teamId === team.teamId)).toEqual([]);
  });

  it("shows emails only to org admins and says who can manage", async () => {
    const team = await coreTeam();
    const asLead = await teams.getTeam(orgId, team.teamId, U.lead);
    expect(asLead).toMatchObject({ myRole: "lead", canManage: true, canEdit: false });
    expect(asLead.members.every((m) => m.email === undefined)).toBe(true);
    expect(asLead.members.map((m) => m.role)).toEqual(["lead", "member"]);
    expect((await teams.getTeam(orgId, team.teamId, U.admin)).members[0].email).toBe("lead@corp.com");
  });
});

describe("members", () => {
  it("leads add members but can't appoint leads or remove other leads", async () => {
    const team = await coreTeam();
    await teams.addTeamMember(orgId, team.teamId, U.lead, U.other);
    await expect(teams.addTeamMember(orgId, team.teamId, U.lead, U.admin, "lead")).rejects.toThrow(/Only org admins/);
    await teams.addTeamMember(orgId, team.teamId, U.admin, U.admin, "lead");
    await expect(teams.removeTeamMember(orgId, team.teamId, U.lead, U.admin)).rejects.toThrow(/team lead/);
    await teams.removeTeamMember(orgId, team.teamId, U.lead, U.other);
    expect((await teams.getTeam(orgId, team.teamId, U.owner)).members.map((m) => m.userId)).not.toContain(U.other);
  });

  it("members can't manage others but can leave", async () => {
    const team = await coreTeam();
    await expect(teams.addTeamMember(orgId, team.teamId, U.member, U.other)).rejects.toThrow(OrgForbiddenError);
    await expect(teams.removeTeamMember(orgId, team.teamId, U.member, U.lead)).rejects.toThrow(OrgForbiddenError);
    await teams.removeTeamMember(orgId, team.teamId, U.member, U.member);
    await expect(teams.removeTeamMember(orgId, team.teamId, U.member, U.member)).rejects.toThrow(OrgNotFoundError);
  });

  it("only org members can be added, once", async () => {
    const team = await coreTeam();
    await expect(teams.addTeamMember(orgId, team.teamId, U.admin, U.outsider)).rejects.toThrow(/isn't a member/);
    await expect(teams.addTeamMember(orgId, team.teamId, U.admin, U.member)).rejects.toThrow(OrgConflictError);
  });

  it("admins change team roles", async () => {
    const team = await coreTeam();
    expect(await teams.setTeamRole(orgId, team.teamId, U.admin, U.member, "lead")).toMatchObject({ role: "lead", previousRole: "member" });
    await expect(teams.setTeamRole(orgId, team.teamId, U.lead, U.member, "member")).rejects.toThrow(OrgForbiddenError);
    await expect(teams.setTeamRole(orgId, team.teamId, U.admin, U.other, "lead")).rejects.toThrow(OrgNotFoundError);
  });

  it("leaving or being removed from the org removes you from its teams", async () => {
    const team = await coreTeam();
    expect(await teams.teamIdsForUser(orgId, U.member)).toEqual([team.teamId]);
    await orgs.removeMember(orgId, U.owner, U.member);
    expect(await teams.teamIdsForUser(orgId, U.member)).toEqual([]);
    await orgs.leaveOrg(orgId, U.lead);
    expect((await teams.getTeam(orgId, team.teamId, U.owner)).members).toEqual([]);
  });

  it("an add racing with the person's removal from the org fails", async () => {
    const team = await coreTeam();
    // Simulate removal by deleting the membership right before the write.
    docClient.beforeSend = async (name, input, client) => {
      if (name === "TransactWriteCommand" && input.TransactItems[0].Put?.Item?.PK?.startsWith("TEAMMEMBER#")) {
        const { DeleteCommand } = require("@aws-sdk/lib-dynamodb");
        client.beforeSend = null;
        await client.send(new DeleteCommand({ TableName: ORGS, Key: { PK: `ORGMEMBER#${orgId}#${U.other}` } }));
      }
    };
    await expect(teams.addTeamMember(orgId, team.teamId, U.admin, U.other)).rejects.toThrow(/isn't a member/);
  });
});

describe("SCIM-managed teams", () => {
  it("are read-only here, but SCIM itself can change them", async () => {
    const team = await teams.createTeam(orgId, "scim", { name: "Synced" }, { scimGroupId: "g-1" });
    expect((await teams.listTeams(orgId, U.owner))[0].scimManaged).toBe(true);
    await expect(teams.updateTeam(orgId, team.teamId, U.owner, { name: "X" })).rejects.toThrow(/SCIM/);
    await expect(teams.addTeamMember(orgId, team.teamId, U.owner, U.member)).rejects.toThrow(/SCIM/);
    await expect(teams.deleteTeam(orgId, team.teamId, U.owner)).rejects.toThrow(/SCIM/);
    await teams.addTeamMember(orgId, team.teamId, "scim", U.member, "member", { scim: true });
    await expect(teams.removeTeamMember(orgId, team.teamId, U.member, U.member)).rejects.toThrow(/SCIM/);
    await teams.removeTeamMember(orgId, team.teamId, "scim", U.member, { scim: true });
    await teams.deleteTeam(orgId, team.teamId, "scim", { scim: true });
    expect(await teams.listTeams(orgId, U.owner)).toEqual([]);
  });
});
