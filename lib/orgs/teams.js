import crypto from "crypto";
import { TableNames } from "@/lib/dynamodb";
import { getUserSummaries } from "@/lib/userLookup";
import { failedAt, getItem, queryIndex, transact, txDelete, txPut } from "@/lib/dynamo/tx";
import { onTeamDeleted } from "@/lib/access/lifecycle";
import { getMembership, requireMember } from "./store";
import { OrgConflictError, OrgError, OrgForbiddenError, OrgNotFoundError, roleAtLeast } from "./validate";

/**
 * Teams inside an organization (same table as orgs).
 *
 *   TEAM#<teamId>                 { orgId, teamId, name, description, scimManaged, createdAt }
 *   TEAMNAME#<orgId>#<lowername>  { orgId, teamId } unique team name per org
 *   TEAMMEMBER#<teamId>#<userId>  { orgId, teamId, userId, role: lead|member, addedAt }
 *
 * Team items carry orgId, so OrgIdIndex lists them and org purges remove
 * them; TEAMMEMBER items carry userId, so OrgUserIndex lists a user's
 * teams. Org admins manage every team; a team lead manages their own
 * team's members. Teams created by SCIM are read-only here.
 */

export const MAX_TEAMS_PER_ORG = 100;
export const MAX_TEAM_MEMBERS = 500;
export const TEAM_ROLES = ["lead", "member"];

const T = () => TableNames.Orgs;
const teamKey = (teamId) => ({ PK: `TEAM#${teamId}` });
const nameKey = (orgId, name) => ({ PK: `TEAMNAME#${orgId}#${name.toLowerCase()}` });
const teamMemberKey = (teamId, userId) => ({ PK: `TEAMMEMBER#${teamId}#${userId}` });
const absent = { ConditionExpression: "attribute_not_exists(PK)" };
const exists = { ConditionExpression: "attribute_exists(PK)" };
const nowIso = () => new Date().toISOString();

const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,'&()/-]{0,47}$/u;

export function normalizeTeamInput(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body?.name !== undefined) {
    const name = typeof body?.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
    if (!NAME_RE.test(name)) throw new OrgError("Team names are 1-48 characters: letters, numbers, spaces and . , ' & ( ) / -");
    out.name = name;
  }
  if (body?.description !== undefined) {
    if (typeof body.description !== "string" || body.description.length > 200) throw new OrgError("Descriptions are up to 200 characters");
    out.description = body.description.trim();
  }
  if (partial && !Object.keys(out).length) throw new OrgError("Nothing to update");
  return out;
}

export function normalizeTeamRole(role) {
  if (!TEAM_ROLES.includes(role)) throw new OrgError("Team role must be lead or member");
  return role;
}

const publicTeam = (t, members = []) => ({
  teamId: t.teamId,
  name: t.name,
  description: t.description || "",
  scimManaged: t.scimManaged === true,
  memberCount: members.length,
  createdAt: t.createdAt,
});

async function loadTeam(orgId, teamId) {
  if (typeof teamId !== "string" || !/^[0-9a-f-]{36}$/.test(teamId)) throw new OrgNotFoundError("Team not found");
  const team = await getItem(T(), teamKey(teamId));
  if (!team || team.orgId !== orgId) throw new OrgNotFoundError("Team not found");
  return team;
}

/**
 * Org admins may manage any team; a lead may manage their own team's
 * members. Returns { org, member, team, teamRole }.
 */
async function requireTeamManager(orgId, teamId, actorId, { leadsAllowed = true } = {}) {
  const { org, member } = await requireMember(orgId, actorId);
  const team = await loadTeam(orgId, teamId);
  const mine = await getItem(T(), teamMemberKey(teamId, actorId));
  const isAdmin = roleAtLeast(member.role, "admin");
  if (!isAdmin && !(leadsAllowed && mine?.role === "lead")) throw new OrgForbiddenError("You don't have permission to manage this team");
  return { org, member, team, teamRole: mine?.role || null };
}

function refuseScim(team) {
  if (team.scimManaged) throw new OrgConflictError("This team is managed by your identity provider (SCIM); change it there");
}

async function teamMembers(teamId) {
  // TEAMMEMBER items for one team: they share the "TEAMMEMBER#<teamId>#" prefix.
  const team = await getItem(T(), teamKey(teamId));
  if (!team) return [];
  return (await queryIndex(T(), "OrgIdIndex", "orgId", team.orgId, `TEAMMEMBER#${teamId}#`));
}

/** The teams a user belongs to in one org (used by access checks). */
export async function teamIdsForUser(orgId, userId) {
  const items = await queryIndex(T(), "OrgUserIndex", "userId", userId, "TEAMMEMBER#");
  return items.filter((i) => i.orgId === orgId).map((i) => i.teamId);
}

// ── Teams ────────────────────────────────────────────────────────────────────

export function formatTeams(teams, memberships, actorId) {
  const byTeam = {};
  for (const m of memberships) (byTeam[m.teamId] ||= []).push(m);
  return teams
    .map((t) => ({ ...publicTeam(t, byTeam[t.teamId]), myRole: byTeam[t.teamId]?.find((m) => m.userId === actorId)?.role || null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function listTeams(orgId, actorId) {
  await requireMember(orgId, actorId);
  const [teams, memberships] = await Promise.all([
    queryIndex(T(), "OrgIdIndex", "orgId", orgId, "TEAM#"),
    queryIndex(T(), "OrgIdIndex", "orgId", orgId, "TEAMMEMBER#"),
  ]);
  return formatTeams(teams, memberships, actorId);
}

export async function createTeam(orgId, actorId, { name, description = "" }, { scimGroupId = null } = {}) {
  if (!scimGroupId) await requireMember(orgId, actorId, "admin");
  const existing = await queryIndex(T(), "OrgIdIndex", "orgId", orgId, "TEAM#");
  if (existing.length >= MAX_TEAMS_PER_ORG) throw new OrgConflictError(`An organization can have at most ${MAX_TEAMS_PER_ORG} teams`);
  const teamId = crypto.randomUUID();
  const team = {
    ...teamKey(teamId), orgId, teamId, name, description,
    scimManaged: Boolean(scimGroupId), ...(scimGroupId ? { scimGroupId } : {}),
    createdAt: nowIso(), createdBy: actorId,
  };
  try {
    await transact([
      txPut(T(), team, absent),
      txPut(T(), { ...nameKey(orgId, name), orgId, teamId }, absent),
    ]);
  } catch (e) {
    if (failedAt(e, 1)) throw new OrgConflictError("There's already a team with that name");
    throw e;
  }
  return publicTeam(team);
}

export async function getTeam(orgId, teamId, actorId) {
  const { member } = await requireMember(orgId, actorId);
  const team = await loadTeam(orgId, teamId);
  const members = await teamMembers(teamId);
  const people = await getUserSummaries(members.map((m) => m.userId));
  const showEmail = roleAtLeast(member.role, "admin");
  const myRole = members.find((m) => m.userId === actorId)?.role || null;
  return {
    team: publicTeam(team, members),
    myRole,
    canManage: roleAtLeast(member.role, "admin") || myRole === "lead",
    canEdit: roleAtLeast(member.role, "admin"),
    members: members
      .map((m) => ({
        userId: m.userId,
        role: m.role,
        addedAt: m.addedAt,
        username: people[m.userId]?.username || null,
        fullName: people[m.userId]?.fullName || "Former user",
        ...(showEmail && people[m.userId] ? { email: people[m.userId].email } : {}),
      }))
      .sort((a, b) => (a.role === b.role ? a.fullName.localeCompare(b.fullName) : a.role === "lead" ? -1 : 1)),
  };
}

/** Rename or describe a team (org admins). */
export async function updateTeam(orgId, teamId, actorId, patch) {
  const { team } = await requireTeamManager(orgId, teamId, actorId, { leadsAllowed: false });
  refuseScim(team);
  const next = { ...team, ...patch, updatedAt: nowIso() };
  const items = [txPut(T(), next, exists)];
  if (patch.name && patch.name.toLowerCase() !== team.name.toLowerCase()) {
    items.push(txPut(T(), { ...nameKey(orgId, patch.name), orgId, teamId }, absent), txDelete(T(), nameKey(orgId, team.name)));
  }
  try {
    await transact(items);
  } catch (e) {
    if (failedAt(e, 1)) throw new OrgConflictError("There's already a team with that name");
    throw e;
  }
  return publicTeam(next);
}

/** Delete a team and its memberships (org admins; SCIM groups are deleted through SCIM). */
export async function deleteTeam(orgId, teamId, actorId, { scim = false } = {}) {
  const team = scim ? await loadTeam(orgId, teamId) : (await requireTeamManager(orgId, teamId, actorId, { leadsAllowed: false })).team;
  if (!scim) refuseScim(team);
  const members = await teamMembers(teamId);
  const keys = [teamKey(teamId), nameKey(orgId, team.name), ...members.map((m) => ({ PK: m.PK }))];
  // Memberships first, the team last, so a failure never leaves orphans.
  for (let i = keys.length - 1; i >= 0; i -= 25) {
    await transact(keys.slice(Math.max(0, i - 24), i + 1).map((k) => txDelete(T(), k)));
  }
  await onTeamDeleted(teamId);
  return publicTeam(team, members);
}

// ── Team members ─────────────────────────────────────────────────────────────

/** Validation of `role` happens after the permission check, so outsiders always get 404. */
export async function addTeamMember(orgId, teamId, actorId, userId, role = "member", { scim = false } = {}) {
  let team;
  if (scim) team = await loadTeam(orgId, teamId);
  else {
    const ctx = await requireTeamManager(orgId, teamId, actorId);
    team = ctx.team;
    refuseScim(team);
    normalizeTeamRole(role);
    if (typeof userId !== "string" || userId.length > 64) throw new OrgError("Choose a member");
    // A lead may add members, but only org admins appoint leads.
    if (role === "lead" && !roleAtLeast(ctx.member.role, "admin")) throw new OrgForbiddenError("Only org admins can make someone a team lead");
  }
  if (!(await getMembership(orgId, userId))) throw new OrgNotFoundError("That person isn't a member of this organization");
  const members = await teamMembers(teamId);
  if (members.some((m) => m.userId === userId)) throw new OrgConflictError("Already in this team");
  if (members.length >= MAX_TEAM_MEMBERS) throw new OrgConflictError(`A team can have at most ${MAX_TEAM_MEMBERS} members`);
  try {
    await transact([
      txPut(T(), { ...teamMemberKey(teamId, userId), orgId, teamId, userId, role, addedAt: nowIso(), addedBy: actorId }, absent),
      // The person must still be in the org at the moment they're added.
      { ConditionCheck: { TableName: T(), Key: { PK: `ORGMEMBER#${orgId}#${userId}` }, ConditionExpression: "attribute_exists(PK)" } },
    ]);
  } catch (e) {
    if (failedAt(e, 0)) throw new OrgConflictError("Already in this team");
    if (failedAt(e, 1)) throw new OrgNotFoundError("That person isn't a member of this organization");
    throw e;
  }
  return { userId, role };
}

export async function setTeamRole(orgId, teamId, actorId, userId, role) {
  const { team } = await requireTeamManager(orgId, teamId, actorId, { leadsAllowed: false });
  refuseScim(team);
  normalizeTeamRole(role);
  const current = await getItem(T(), teamMemberKey(teamId, userId));
  if (!current) throw new OrgNotFoundError("Not in this team");
  await transact([txPut(T(), { ...current, role }, exists)]);
  return { userId, role, previousRole: current.role };
}

/**
 * Org admins remove anyone; leads remove members (not other leads); anyone
 * may leave a team they're in.
 */
export async function removeTeamMember(orgId, teamId, actorId, userId, { scim = false } = {}) {
  let team;
  if (scim) team = await loadTeam(orgId, teamId);
  else if (userId === actorId) {
    await requireMember(orgId, actorId);
    team = await loadTeam(orgId, teamId);
    refuseScim(team);
  } else {
    const ctx = await requireTeamManager(orgId, teamId, actorId);
    team = ctx.team;
    refuseScim(team);
    const target = await getItem(T(), teamMemberKey(teamId, userId));
    if (target?.role === "lead" && !roleAtLeast(ctx.member.role, "admin")) throw new OrgForbiddenError("Only org admins can remove a team lead");
  }
  try {
    await transact([txDelete(T(), teamMemberKey(teamId, userId), exists)]);
  } catch (e) {
    if (failedAt(e, 0)) throw new OrgNotFoundError("Not in this team");
    throw e;
  }
  return { userId };
}
