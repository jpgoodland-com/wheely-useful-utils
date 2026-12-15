import { TableNames } from "@/lib/dynamodb";
import { getItem, queryIndex } from "@/lib/dynamo/tx";
import { getUserSummaries } from "@/lib/userLookup";
import { listAudit } from "@/lib/audit";
import {
  formatJoinRequests,
  formatMembers,
  formatTransfer,
  publicInvite,
  publicOrg,
  requireMember,
  transferKey,
} from "./store";
import { formatTeams } from "./teams";
import { roleAtLeast } from "./validate";

const T = () => TableNames.Orgs;

/**
 * Everything the organization settings page renders, fetched behind a single
 * session and membership check instead of six separate API requests.
 *
 * Plain members never receive admin-only lists (invites, join requests, audit)
 * or other members' email addresses.
 */
export async function getOrgDetails(orgId, userId) {
  const { org, member } = await requireMember(orgId, userId, "member", { allowDeleted: true });
  if (org.deletedAt) {
    return {
      org: publicOrg(org),
      role: member.role,
      transfer: null,
      members: [],
      teams: [],
      invites: [],
      requests: [],
      audit: [],
    };
  }

  const isAdmin = roleAtLeast(member.role, "admin");
  const [transfer, rawMembers, rawTeams, rawTeamMembers, rawInvites, rawRequests, auditPage] = await Promise.all([
    getItem(T(), transferKey(orgId)),
    queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGMEMBER#"),
    queryIndex(T(), "OrgIdIndex", "orgId", orgId, "TEAM#"),
    queryIndex(T(), "OrgIdIndex", "orgId", orgId, "TEAMMEMBER#"),
    isAdmin ? queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGINVITE#") : null,
    isAdmin ? queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGJOINREQ#") : null,
    isAdmin ? listAudit(`org#${orgId}`, { limit: 50 }) : null,
  ]);

  const now = Date.now();
  const liveRequests = (rawRequests || []).filter((r) => r.expiresAtMs > now);
  const people = await getUserSummaries([
    ...rawMembers.map((m) => m.userId),
    ...liveRequests.map((r) => r.userId),
  ]);

  return {
    org: publicOrg(org),
    role: member.role,
    transfer: formatTransfer(transfer, userId, member.role),
    members: formatMembers(rawMembers, people, member.role),
    teams: formatTeams(rawTeams, rawTeamMembers, userId),
    invites: isAdmin ? rawInvites.filter((i) => i.expiresAtMs > now && i.uses < i.maxUses).map(publicInvite) : [],
    requests: isAdmin ? formatJoinRequests(liveRequests, people) : [],
    audit: isAdmin ? auditPage.records.map(({ scope: _s, ...r }) => r) : [],
  };
}
