import { maxRole } from "./roles";

/**
 * The caller's role on an asset, from the asset item and their live
 * memberships. Pure: `ctx` comes from loadUserContext().
 *
 * Asset fields (every shareable asset has them):
 *   ownerId      personal owner, or steward of an org-owned asset
 *   orgId        null for personal assets; the home org for org-owned ones
 *   access       { [userId]: "view" | "edit" }  direct grants
 *   teamAccess   { [teamId]: role }   teams of `grantOrgId`
 *   orgAccess    role | null          everyone in `grantOrgId`
 *   grantOrgId   the one org whose teams/members the grants above refer to
 *
 * Team and org grants only count while the caller is a member of that org
 * (and the org isn't deleted), so removing someone from an org takes effect
 * at once without touching any asset. Returns null for no access.
 */
export function effectiveRole(asset, userId, ctx) {
  if (!asset || !userId) return null;
  if (asset.ownerId === userId) return "owner";
  let role = asset.access?.[userId] || null;

  if (asset.orgId && ["owner", "admin"].includes(ctx.orgRole(asset.orgId))) role = maxRole(role, "manage");

  const g = asset.grantOrgId;
  if (g && ctx.orgRole(g)) {
    if (asset.orgAccess) role = maxRole(role, asset.orgAccess);
    for (const teamId of ctx.teamIds(g)) {
      const teamRole = asset.teamAccess?.[teamId];
      if (teamRole) role = maxRole(role, teamRole);
    }
  }
  return role;
}

/** A context for code paths with no memberships (e.g. tests, or a user in no orgs). */
export const EMPTY_CONTEXT = { orgRole: () => null, teamIds: () => [], teamRole: () => null, orgIds: () => [] };
