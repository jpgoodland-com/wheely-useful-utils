/**
 * Asset roles, lowest to highest. Pure and client-safe.
 *   view    see and use the asset
 *   edit    change its contents (and share it, where the asset type allows)
 *   manage  org admins on org-owned assets: everything except delete/transfer
 *   owner   the asset's owner (or, for org-owned assets, its steward)
 */
export const ROLE_RANK = { view: 1, edit: 2, manage: 3, owner: 4 };
export const SHARE_ROLES = ["view", "edit"];

export const roleAtLeast = (role, minimum) => (ROLE_RANK[role] || 0) >= ROLE_RANK[minimum];
export const maxRole = (a, b) => ((ROLE_RANK[a] || 0) >= (ROLE_RANK[b] || 0) ? a || b || null : b);
