import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TableNames } from "@/lib/dynamodb";
import { getItem } from "@/lib/dynamo/tx";
import { getUserSummaries, resolveUserRef } from "@/lib/userLookup";
import { getAdapter } from "./adapters";
import { loadUserContext } from "./context";
import { effectiveRole } from "./resolve";
import { ROLE_RANK, roleAtLeast, SHARE_ROLES } from "./roles";
import {
  AccessConflictError,
  AccessError,
  AccessForbiddenError,
  AccessNotFoundError,
  accessTable,
  loadAsset,
  loadAssets,
  mutateAsset,
} from "./store";

/**
 * Sharing an asset with users, teams or a whole organization, moving it
 * between personal and org ownership, and listing what's shared with you.
 *
 * Grant-time rules:
 *  - you need the asset type's `shareMinRole`, and can't grant more than
 *    your own role;
 *  - team and org grants must all belong to one organization
 *    (`grantOrgId`), one you're a member of; for org-owned assets, that's
 *    the owning org;
 *  - org-owned assets can only be shared with people outside the org when
 *    the org's `externalSharing` setting is "anyone" (default: members only);
 *  - roles are always recomputed from the asset; the grants table is only
 *    an index.
 */

export const MAX_TEAM_GRANTS = 20;

function requireAdapter(type) {
  const adapter = getAdapter(type);
  if (!adapter) throw new AccessNotFoundError("Not found");
  return adapter;
}

/** The asset, the caller's context and role; "not found" without at least view. */
export async function assetForUser(type, assetId, userId) {
  const adapter = requireAdapter(type);
  const [asset, ctx] = await Promise.all([loadAsset(adapter, assetId), loadUserContext(userId)]);
  const role = effectiveRole(asset, userId, ctx);
  if (!asset || !role) throw new AccessNotFoundError("Not found");
  return { adapter, asset, ctx, role };
}

const orgItem = (orgId) => getItem(TableNames.Orgs, { PK: `ORG#${orgId}` });
const teamItem = (teamId) => getItem(TableNames.Orgs, { PK: `TEAM#${teamId}` });
const membershipItem = (orgId, userId) => getItem(TableNames.Orgs, { PK: `ORGMEMBER#${orgId}#${userId}` });

function canShare(adapter, role) {
  return roleAtLeast(role, adapter.shareMinRole);
}

// ── Reading ──────────────────────────────────────────────────────────────────

export async function getSharing(type, assetId, userId) {
  const { adapter, asset, role } = await assetForUser(type, assetId, userId);
  const sharer = canShare(adapter, role);
  const userIds = [asset.ownerId, ...Object.keys(asset.access || {})];
  const [people, teams, homeOrg, grantOrg] = await Promise.all([
    getUserSummaries(userIds),
    Promise.all(Object.keys(asset.grantOrgId ? asset.teamAccess || {} : {}).map(teamItem)),
    asset.orgId ? orgItem(asset.orgId) : null,
    asset.grantOrgId ? orgItem(asset.grantOrgId) : null,
  ]);
  const person = (id) => ({
    userId: id,
    fullName: people[id]?.fullName || "Former user",
    username: people[id]?.username || null,
    ...(sharer && people[id] ? { email: people[id].email } : {}),
  });
  return {
    type,
    assetId,
    name: adapter.name(asset),
    role,
    canShare: sharer,
    canMove: Boolean(adapter.canMove) && (role === "owner" || role === "manage"),
    owner: person(asset.ownerId),
    org: homeOrg ? { orgId: homeOrg.orgId, name: homeOrg.name, externalSharing: homeOrg.settings?.externalSharing || "none" } : null,
    users: Object.entries(asset.access || {}).map(([id, r]) => ({ ...person(id), role: r })),
    teams: teams.filter(Boolean).map((t) => ({ teamId: t.teamId, name: t.name, role: asset.teamAccess[t.teamId] })),
    orgGrant: asset.orgAccess && grantOrg ? { orgId: grantOrg.orgId, name: grantOrg.name, role: asset.orgAccess } : null,
    grantOrgId: asset.grantOrgId || null,
  };
}

// ── Sharing ──────────────────────────────────────────────────────────────────

/**
 * Org-owned assets reach people outside the org only if its externalSharing is
 * "anyone". Team-sourced wheels can never be shared outside their org, even
 * when externalSharing is "anyone".
 */
export async function assertMayShareWith(asset, userId) {
  const teamSourced = asset?.source?.type === "team";
  const orgId = asset?.orgId || (teamSourced ? asset.source.orgId : null);
  if (!orgId) return;
  if (teamSourced) {
    const member = await membershipItem(orgId, userId);
    if (!member) {
      throw new AccessForbiddenError("Team wheels can only be shared within their own organization");
    }
    return;
  }
  const [home, member] = await Promise.all([orgItem(orgId), membershipItem(orgId, userId)]);
  if (!member && (home?.settings?.externalSharing || "none") !== "anyone") {
    throw new AccessForbiddenError(`${home?.name || "This organization"} only allows sharing with its members`);
  }
}

/**
 * principal: { type: "user", userId? identifier? } | { type: "team", teamId } | { type: "org", orgId }
 */
export async function share(type, assetId, actorId, principal, role) {
  const { adapter, asset, ctx, role: actorRole } = await assetForUser(type, assetId, actorId);
  if (!canShare(adapter, actorRole)) throw new AccessForbiddenError("You can't change who this is shared with");
  if (!SHARE_ROLES.includes(role)) throw new AccessError("Role must be view or edit");
  if (ROLE_RANK[role] > ROLE_RANK[actorRole]) throw new AccessForbiddenError("You can't give more access than you have");

  if (principal?.type === "user") {
    const target = principal.userId ? await resolveUserRef({ userId: String(principal.userId) }) : typeof principal.identifier === "string" ? await resolveUserRef({ identifier: principal.identifier }) : null;
    if (!target) throw new AccessNotFoundError("No account with that email or username");
    if (target.userId === asset.ownerId) throw new AccessError("They already own it");
    await assertMayShareWith(asset, target.userId);
    return mutateAsset(adapter, assetId, (a) => {
      const access = { ...(a.access || {}) };
      if (!access[target.userId] && Object.keys(access).length >= adapter.limits.users) {
        throw new AccessConflictError(`It can be shared with at most ${adapter.limits.users} people`);
      }
      access[target.userId] = role;
      return { ...a, access };
    });
  }

  if (principal?.type === "team" || principal?.type === "org") {
    let orgId;
    let teamId = null;
    if (principal.type === "team") {
      const team = typeof principal.teamId === "string" ? await teamItem(principal.teamId) : null;
      if (!team) throw new AccessNotFoundError("Team not found");
      orgId = team.orgId;
      teamId = team.teamId;
    } else {
      orgId = typeof principal.orgId === "string" ? principal.orgId : "";
    }
    // Only teams/orgs the sharer belongs to, so ids can't be probed.
    if (!ctx.orgRole(orgId)) throw new AccessNotFoundError(principal.type === "team" ? "Team not found" : "Organization not found");
    if (asset.orgId && asset.orgId !== orgId) throw new AccessForbiddenError("Org-owned items can only be shared within their own organization");
    if (asset.grantOrgId && asset.grantOrgId !== orgId) {
      throw new AccessConflictError("It's already shared with another organization's teams or members; remove those first");
    }
    return mutateAsset(adapter, assetId, (a) => {
      if (a.grantOrgId && a.grantOrgId !== orgId) throw new AccessConflictError("It's already shared with another organization; remove that first");
      const next = { ...a, grantOrgId: orgId };
      if (teamId) {
        const teamAccess = { ...(a.teamAccess || {}) };
        if (!teamAccess[teamId] && Object.keys(teamAccess).length >= Math.min(MAX_TEAM_GRANTS, adapter.limits.teams)) {
          throw new AccessConflictError(`It can be shared with at most ${Math.min(MAX_TEAM_GRANTS, adapter.limits.teams)} teams`);
        }
        teamAccess[teamId] = role;
        next.teamAccess = teamAccess;
      } else {
        next.orgAccess = role;
      }
      return next;
    });
  }

  throw new AccessError("Share with a person, a team or an organization");
}

/** Clears grantOrgId once no team or org grant is left (org-owned assets keep their own org). */
function tidyGrantOrg(a) {
  if (!Object.keys(a.teamAccess || {}).length && !a.orgAccess) a.grantOrgId = a.orgId || null;
  return a;
}

/** principalKey: USER#<id> | TEAM#<id> | ORG#<id>. Anyone can remove their own direct access. */
export async function unshare(type, assetId, actorId, principalKey) {
  const { adapter, asset, role } = await assetForUser(type, assetId, actorId);
  const self = principalKey === `USER#${actorId}`;
  if (!self && !canShare(adapter, role)) throw new AccessForbiddenError("You can't change who this is shared with");
  const [kind, id] = String(principalKey).split("#");
  const present = kind === "USER" ? asset.access?.[id] : kind === "TEAM" ? asset.teamAccess?.[id] : kind === "ORG" ? asset.grantOrgId === id && asset.orgAccess : null;
  if (!present) throw new AccessNotFoundError("Not shared with them");
  return mutateAsset(adapter, assetId, (a) => {
    if (kind === "USER") {
      const access = { ...(a.access || {}) };
      delete access[id];
      return { ...a, access };
    }
    if (kind === "TEAM") {
      const teamAccess = { ...(a.teamAccess || {}) };
      delete teamAccess[id];
      return tidyGrantOrg({ ...a, teamAccess });
    }
    return tidyGrantOrg({ ...a, orgAccess: null });
  });
}

// ── Moving between personal and org ownership ───────────────────────────────

/**
 * targetOrgId set: the owner moves a personal item into an org they belong
 * to. targetOrgId null: an org admin moves an org item into their own
 * personal space.
 */
export async function moveAsset(type, assetId, actorId, targetOrgId) {
  const { adapter, asset, ctx, role } = await assetForUser(type, assetId, actorId);
  if (!adapter.canMove) throw new AccessForbiddenError("This can't be moved");

  if (targetOrgId) {
    if (asset.orgId) throw new AccessConflictError("It already belongs to an organization");
    if (role !== "owner") throw new AccessForbiddenError("Only the owner can move it into an organization");
    if (!ctx.orgRole(targetOrgId)) throw new AccessNotFoundError("Organization not found");
    if (asset.grantOrgId && asset.grantOrgId !== targetOrgId) {
      throw new AccessConflictError("It's shared with another organization; remove that first");
    }
    const org = await orgItem(targetOrgId);
    if ((org?.settings?.externalSharing || "none") !== "anyone") {
      const outsiders = [];
      for (const userId of Object.keys(asset.access || {})) if (!(await membershipItem(targetOrgId, userId))) outsiders.push(userId);
      if (outsiders.length) {
        throw new AccessConflictError(`${org?.name || "That organization"} only allows sharing with its members; stop sharing with ${outsiders.length} ${outsiders.length === 1 ? "person" : "people"} outside it first`);
      }
    }
    return mutateAsset(adapter, assetId, (a) => ({ ...a, orgId: targetOrgId, grantOrgId: targetOrgId }));
  }

  if (!asset.orgId) throw new AccessConflictError("It's already personal");
  if (role !== "manage" && !(role === "owner" && ["owner", "admin"].includes(ctx.orgRole(asset.orgId)))) {
    throw new AccessForbiddenError("Only an org admin can move it out of the organization");
  }
  return mutateAsset(adapter, assetId, (a) => {
    const access = { ...(a.access || {}) };
    delete access[actorId];
    const moved = tidyGrantOrg({ ...a, orgId: null, ownerId: actorId, access });
    return adapter.onMoveOut ? adapter.onMoveOut(moved) : moved;
  });
}

// ── Shared with me ───────────────────────────────────────────────────────────

async function grantsFor(principalKey, type) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(new QueryCommand({
      TableName: accessTable(),
      IndexName: "PrincipalIndex",
      KeyConditionExpression: type ? "principalKey = :p AND begins_with(assetKey, :t)" : "principalKey = :p",
      ExpressionAttributeValues: { ":p": principalKey, ...(type ? { ":t": `${type}#` } : {}) },
      ExclusiveStartKey,
    }));
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

/**
 * Assets other people own that the caller can use: shared with them
 * directly, with one of their teams, with one of their orgs, or (for org
 * admins) owned by an org they administer.
 */
export async function sharedWithMe(userId, type = null, ctx = null) {
  ctx ||= await loadUserContext(userId);
  const principals = [`USER#${userId}`];
  for (const orgId of ctx.orgIds()) {
    principals.push(`ORG#${orgId}`, ...ctx.teamIds(orgId).map((t) => `TEAM#${t}`));
    if (["owner", "admin"].includes(ctx.orgRole(orgId))) principals.push(`ORGHOME#${orgId}`);
  }
  const grants = (await Promise.all(principals.map((p) => grantsFor(p, type)))).flat();
  const byType = {};
  for (const g of grants) (byType[g.assetType] ||= new Set()).add(g.assetId);

  const out = [];
  for (const [t, ids] of Object.entries(byType)) {
    const adapter = getAdapter(t);
    if (!adapter) continue;
    for (const asset of await loadAssets(adapter, [...ids])) {
      if (asset.ownerId === userId) continue;
      const role = effectiveRole(asset, userId, ctx);
      if (role) out.push({ type: t, assetId: adapter.idOf(asset), name: adapter.name(asset), role, ownerId: asset.ownerId, orgId: asset.orgId || null });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

