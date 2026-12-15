import { TableNames } from "@/lib/dynamodb";
import { txDelete, txPut } from "@/lib/dynamo/tx";
import { getAdapter } from "./adapters";

/**
 * Keeps WheelApp_Access in step with an asset's grant fields. Each grant is
 * GRANT#<type>#<assetId>#<principalKey>, where the principal is
 * USER#<id>, TEAM#<id>, ORG#<id>, or ORGHOME#<id> (marks an org-owned
 * asset, so an org's assets can be listed). Team and org grants of
 * personal assets also carry ownerOrgKey so they can be removed when the
 * owner leaves that org.
 *
 * Adapters with `indexUsers: false` (capacity plans, which keep their own
 * per-user index) get no USER# rows.
 */

const T = () => TableNames.Access;
export const grantPk = (type, assetId, principalKey) => `GRANT#${type}#${assetId}#${principalKey}`;

/** principalKey -> role for an asset's current grant fields. */
export function principalsOf(asset) {
  const out = new Map();
  if (!asset) return out;
  for (const [userId, role] of Object.entries(asset.access || {})) out.set(`USER#${userId}`, role);
  if (asset.grantOrgId) {
    for (const [teamId, role] of Object.entries(asset.teamAccess || {})) out.set(`TEAM#${teamId}`, role);
    if (asset.orgAccess) out.set(`ORG#${asset.grantOrgId}`, asset.orgAccess);
  }
  if (asset.orgId) out.set(`ORGHOME#${asset.orgId}`, "home");
  return out;
}

function grantItem(type, assetId, asset, principalKey, role) {
  const personalOrgGrant = !asset.orgId && (principalKey.startsWith("TEAM#") || principalKey.startsWith("ORG#"));
  return {
    PK: grantPk(type, assetId, principalKey),
    assetType: type,
    assetId,
    assetKey: `${type}#${assetId}`,
    principalKey,
    role,
    ownerId: asset.ownerId,
    ...(personalOrgGrant ? { ownerOrgKey: `${asset.ownerId}#${asset.grantOrgId}` } : {}),
  };
}

/**
 * Transaction items that turn the index for `before` into the index for
 * `after` (either may be null for create/delete).
 */
export function grantDiff(type, assetId, before, after) {
  const indexed = (map) => {
    if (getAdapter(type)?.indexUsers !== false) return map;
    for (const key of map.keys()) if (key.startsWith("USER#")) map.delete(key);
    return map;
  };
  const prev = indexed(principalsOf(before));
  const next = indexed(principalsOf(after));
  const items = [];
  for (const [key, role] of next) {
    const was = prev.get(key);
    const item = grantItem(type, assetId, after, key, role);
    const old = was ? grantItem(type, assetId, before, key, was) : null;
    if (!old || JSON.stringify(old) !== JSON.stringify(item)) items.push(txPut(T(), { ...item, updatedAt: new Date().toISOString() }));
  }
  for (const key of prev.keys()) if (!next.has(key)) items.push(txDelete(T(), { PK: grantPk(type, assetId, key) }));
  return items;
}
