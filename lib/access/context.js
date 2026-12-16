import { TableNames } from "@/lib/dynamodb";
import { batchGet, queryIndex } from "@/lib/dynamo/tx";

/**
 * A user's live org roles and team memberships, for effectiveRole(). One
 * query on OrgUserIndex plus a BatchGet of the orgs (deleted orgs count as
 * no membership).
 */
export async function loadUserContext(userId) {
  const items = await queryIndex(TableNames.Orgs, "OrgUserIndex", "userId", userId);
  const memberships = items.filter((i) => i.PK.startsWith("ORGMEMBER#"));
  const orgs = memberships.length
    ? await batchGet(TableNames.Orgs, memberships.map((m) => ({ PK: `ORG#${m.orgId}` })))
    : [];
  const live = new Set(orgs.filter((o) => !o.deletedAt).map((o) => o.orgId));
  const roles = Object.fromEntries(memberships.filter((m) => live.has(m.orgId)).map((m) => [m.orgId, m.role]));
  const teams = {};
  const teamRoles = new Map();
  for (const t of items.filter((i) => i.PK.startsWith("TEAMMEMBER#") && live.has(i.orgId))) {
    (teams[t.orgId] ||= []).push(t.teamId);
    teamRoles.set(t.teamId, t.role || null);
  }
  return {
    userId,
    orgRole: (orgId) => roles[orgId] || null,
    teamIds: (orgId) => teams[orgId] || [],
    teamRole: (teamId) => teamRoles.get(teamId) || null,
    orgIds: () => Object.keys(roles),
  };
}
