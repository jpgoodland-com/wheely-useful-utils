import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TableNames } from "@/lib/dynamodb";
import { getItem, queryIndex } from "@/lib/dynamo/tx";
import { allAdapters, getAdapter, lifecycleHandlersFor, registerLifecycleHandler } from "./adapters";
import { accessTable, AccessNotFoundError, mutateAsset } from "./store";
import "./registry";

export { registerLifecycleHandler };

/**
 * Keeps sharing consistent when memberships change. Effective roles are
 * already computed from live memberships, so these only remove grants
 * that would otherwise linger (and could come back if someone rejoined).
 * Each step is idempotent, so callers can retry.
 */

async function query(IndexName, keyName, value) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(new QueryCommand({
      TableName: accessTable(),
      IndexName,
      KeyConditionExpression: `${keyName} = :v`,
      ExpressionAttributeValues: { ":v": value },
      ExclusiveStartKey,
    }));
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

const byPrincipal = (principalKey) => query("PrincipalIndex", "principalKey", principalKey);

/** Direct grants to a user, including asset types that keep their own user index. */
async function directGrants(userId) {
  const own = await Promise.all(
    allAdapters()
      .filter((a) => a.indexUsers === false && a.assetIdsForUser)
      .map(async (a) => (await a.assetIdsForUser(userId)).map((assetId) => ({ assetType: a.type, assetId })))
  );
  return [...(await byPrincipal(`USER#${userId}`)), ...own.flat()];
}

/** Applies `change` to each distinct asset in `grants`; skips assets that are gone. */
async function forEachAsset(grants, change) {
  const seen = new Set();
  let changed = 0;
  for (const g of grants) {
    const key = `${g.assetType}#${g.assetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const adapter = getAdapter(g.assetType);
    if (!adapter) continue;
    try {
      let touched = false;
      await mutateAsset(adapter, g.assetId, (a) => {
        const next = change(a);
        touched = next !== a;
        return next;
      }, { system: true });
      if (touched) changed++;
    } catch (e) {
      if (!(e instanceof AccessNotFoundError)) throw e;
    }
  }
  return changed;
}

function withoutUser(a, userId) {
  if (!a.access?.[userId]) return a;
  const access = { ...a.access };
  delete access[userId];
  return { ...a, access };
}

function withoutOrgGrants(a, orgId) {
  if (a.grantOrgId !== orgId || a.orgId === orgId) return a;
  return { ...a, teamAccess: {}, orgAccess: null, grantOrgId: a.orgId || null };
}

/**
 * Someone left or was removed from an org:
 *  - their direct grants on the org's own assets are removed;
 *  - their personal assets lose team/org grants into that org;
 *  - org assets they looked after (ownerId) pass to the org's owner.
 */
export async function onOrgMemberRemoved(orgId, userId) {
  const org = await getItem(TableNames.Orgs, { PK: `ORG#${orgId}` });
  const direct = await directGrants(userId);
  await forEachAsset(direct, (a) => (a.orgId === orgId ? withoutUser(a, userId) : a));
  await forEachAsset(await query("OwnerOrgIndex", "ownerOrgKey", `${userId}#${orgId}`), (a) => withoutOrgGrants(a, orgId));
  const stewarded = (await byPrincipal(`ORGHOME#${orgId}`)).filter((g) => g.ownerId === userId);
  if (org?.ownerId && org.ownerId !== userId) {
    await forEachAsset(stewarded, (a) => (a.orgId === orgId && a.ownerId === userId ? withoutUser({ ...a, ownerId: org.ownerId }, org.ownerId) : a));
  }
}

/** A team was deleted: its grants go (they'd be inert anyway, but count toward limits). */
export async function onTeamDeleted(teamId) {
  await forEachAsset(await byPrincipal(`TEAM#${teamId}`), (a) => {
    if (!a.teamAccess?.[teamId]) return a;
    const teamAccess = { ...a.teamAccess };
    delete teamAccess[teamId];
    const next = { ...a, teamAccess };
    if (!Object.keys(teamAccess).length && !next.orgAccess) next.grantOrgId = next.orgId || null;
    return next;
  });
  for (const handler of lifecycleHandlersFor("onTeamDeleted")) {
    await handler(teamId, { byPrincipal, forEachAsset });
  }
}

/**
 * An org is about to be purged: its assets become their steward's personal
 * assets (nothing is lost), and grants to the org or its teams are removed.
 * Must run before the org's teams are deleted.
 */
export async function beforeOrgPurge(orgId) {
  const teams = await queryIndex(TableNames.Orgs, "OrgIdIndex", "orgId", orgId, "TEAM#");
  const teamIds = teams.map((t) => t.teamId);
  const grants = [
    ...(await byPrincipal(`ORGHOME#${orgId}`)),
    ...(await byPrincipal(`ORG#${orgId}`)),
    ...(await Promise.all(teamIds.map((t) => byPrincipal(`TEAM#${t}`)))).flat(),
  ];
  await forEachAsset(grants, (a) => {
    let next = a;
    if (next.orgId === orgId) next = { ...next, orgId: null, grantOrgId: next.grantOrgId === orgId ? orgId : next.grantOrgId };
    if (next.grantOrgId === orgId) next = { ...next, teamAccess: {}, orgAccess: null, grantOrgId: null };
    return next;
  });
  for (const handler of lifecycleHandlersFor("beforeOrgPurge")) {
    await handler(orgId, { byPrincipal, forEachAsset, teamIds });
  }
}

/** An account is being deleted: remove it from everything shared with it. */
export async function onUserDeleted(userId) {
  await forEachAsset(await directGrants(userId), (a) => withoutUser(a, userId));
}
