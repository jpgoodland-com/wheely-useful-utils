import crypto from "crypto";
import { QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TableNames } from "@/lib/dynamodb";
import { registerAdapter, registerLifecycleHandler } from "@/lib/access/adapters";
import { loadUserContext } from "@/lib/access/context";
import { grantDiff, grantPk } from "@/lib/access/grants";
import { effectiveRole } from "@/lib/access/resolve";
import { roleAtLeast } from "@/lib/access/roles";
import { assetForUser, sharedWithMe } from "@/lib/access/sharing";
import { AccessConflictError, AccessForbiddenError, AccessNotFoundError, loadAssets, mutateAsset } from "@/lib/access/store";
import { failedAt, transact, txDelete, txPut } from "@/lib/dynamo/tx";
import { secureRandomFloat } from "@/lib/secureRandom";
import { MAX_OWNED_WHEELS, MAX_WHEEL_SHARES, normalizeCategoryUpdate, normalizeName, normalizeNewCategories, sanitizeCategories, WheelError } from "./validate";

// Item: WHEEL#<wheelId> in WheelApp_Wheels (GSI OwnerIdIndex on ownerId), with
// the access-layer fields (ownerId, orgId, access, teamAccess, orgAccess,
// grantOrgId, version) plus name and categories. The server picks spin
// winners; clients only animate to them.
//
// Wheels written before the access layer have `collaborators` (edit) and
// `viewers` (view) arrays and no version. normalizeWheel() reads them as an
// access map; the next change writes the new shape and its index rows, and
// scripts/migrate-sharing.mjs converts the rest.

const TABLE = () => TableNames.Wheels;
const wheelKey = (wheelId) => ({ PK: `WHEEL#${wheelId}` });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function normalizeWheel(item) {
  if (!item || (!Array.isArray(item.collaborators) && !Array.isArray(item.viewers))) return item;
  const { collaborators = [], viewers = [], ...rest } = item;
  const access = { ...(rest.access || {}) };
  // Collaborators first: someone on both lists keeps edit.
  for (const [list, role] of [[collaborators, "edit"], [viewers, "view"]]) {
    for (const userId of list) {
      if (typeof userId === "string" && userId !== rest.ownerId && !access[userId]) access[userId] = role;
    }
  }
  return { orgId: null, teamAccess: {}, orgAccess: null, grantOrgId: null, ...rest, access };
}

const sourceTeamId = (w) => (w?.source?.type === "team" && typeof w.source.teamId === "string" && w.source.teamId ? w.source.teamId : null);

export const teamSourcePk = (wheelId, teamId) => grantPk("wheel", wheelId, `TEAMSOURCE#${teamId}`);

/**
 * System-managed TEAMSOURCE#<teamId> index item in WheelApp_Access. Kept in
 * step on every mutateAsset, create and delete; unshare() cannot remove it, so
 * lifecycle hooks still find team wheels even if the TEAM# grant is removed.
 */
export function wheelSideItems(before, after) {
  const prev = before?.version === undefined ? null : sourceTeamId(before);
  const next = sourceTeamId(after);
  const wheelId = after?.wheelId || before?.wheelId;
  if (!wheelId) return [];
  const items = [];
  if (prev && prev !== next) {
    items.push(txDelete(TableNames.Access, { PK: teamSourcePk(wheelId, prev) }));
  }
  if (next && (prev !== next || before?.ownerId !== after?.ownerId)) {
    items.push(txPut(TableNames.Access, {
      PK: teamSourcePk(wheelId, next),
      assetType: "wheel",
      assetId: wheelId,
      assetKey: `wheel#${wheelId}`,
      principalKey: `TEAMSOURCE#${next}`,
      role: "source",
      ownerId: after.ownerId,
      updatedAt: new Date().toISOString(),
    }));
  }
  return items;
}

/** Strips team linkage (`source` and category `memberId`s), turning a team wheel into an ordinary wheel. */
export function detachTeamWheel(wheel) {
  if (!wheel) return wheel;
  const hasSource = wheel.source !== undefined;
  const hasMemberId = Array.isArray(wheel.categories) && wheel.categories.some((c) => c && c.memberId !== undefined);
  if (!hasSource && !hasMemberId) return wheel;
  const { source: _removed, ...rest } = wheel;
  return {
    ...rest,
    categories: sanitizeCategories(wheel.categories, { includeMemberId: false }),
  };
}

export const wheelAdapter = registerAdapter({
  type: "wheel",
  table: TABLE,
  key: wheelKey,
  idOf: (w) => w.wheelId,
  idPattern: UUID_RE,
  name: (w) => w.name,
  limits: { users: MAX_WHEEL_SHARES, teams: 20 },
  // Only the owner (or an org admin, for org wheels) changes sharing, as before.
  shareMinRole: "manage",
  canMove: true,
  normalize: normalizeWheel,
  sideItems: wheelSideItems,
  onMoveOut: detachTeamWheel,
});

registerLifecycleHandler("onTeamDeleted", "wheel", async (teamId, { byPrincipal, forEachAsset }) => {
  await forEachAsset(await byPrincipal(`TEAMSOURCE#${teamId}`), (a) =>
    a.source?.type === "team" && a.source.teamId === teamId ? detachTeamWheel(a) : a
  );
});

registerLifecycleHandler("beforeOrgPurge", "wheel", async (orgId, { byPrincipal, forEachAsset, teamIds }) => {
  const sourced = (await Promise.all(teamIds.map((t) => byPrincipal(`TEAMSOURCE#${t}`)))).flat();
  await forEachAsset(sourced, (a) =>
    a.source?.type === "team" && a.source.orgId === orgId ? detachTeamWheel(a) : a
  );
});

function canSeeMemberIds(wheel, ctx) {
  const source = wheel?.source;
  if (source?.type !== "team" || !ctx) return false;
  const orgRole = ctx.orgRole?.(source.orgId);
  if (orgRole === "owner" || orgRole === "admin") return true;
  return Boolean(orgRole) && ctx.teamRole?.(source.teamId) === "lead";
}

/**
 * What the API returns: the wheel (with categories passed through the single
 * sanitiser), the caller's role, and the old `collaborators`/`viewers` lists
 * (direct grants) that the page still reads. `memberId` is included only for
 * the source team's lead or an org admin/owner.
 */
export function wheelView(wheel, role, ctx = null) {
  const ids = (r) => Object.entries(wheel.access || {}).filter(([, v]) => v === r).map(([id]) => id);
  const categories = sanitizeCategories(wheel.categories, { includeMemberId: canSeeMemberIds(wheel, ctx) });
  return { ...wheel, categories, role, collaborators: ids("edit"), viewers: ids("view") };
}

async function ownedWheels(userId, select) {
  const res = await docClient.send(new QueryCommand({
    TableName: TABLE(),
    IndexName: "OwnerIdIndex",
    KeyConditionExpression: "ownerId = :uid",
    ExpressionAttributeValues: { ":uid": userId },
    ...(select ? { Select: select } : {}),
  }));
  return res;
}

/** Wheels the user owns, plus those shared with them directly, through a team or an org. */
export async function listWheels(userId) {
  const ctx = await loadUserContext(userId);
  const [owned, shared] = await Promise.all([ownedWheels(userId), sharedWithMe(userId, "wheel", ctx)]);
  const ownedItems = (owned.Items || []).filter((w) => w.PK?.startsWith("WHEEL#")).map(normalizeWheel);
  const known = new Set(ownedItems.map((w) => w.wheelId));
  const others = await loadAssets(wheelAdapter, shared.map((s) => s.assetId).filter((id) => !known.has(id)));
  const out = [];
  for (const w of [...ownedItems, ...others]) {
    const role = effectiveRole(w, userId, ctx);
    if (role) out.push(wheelView(w, role, ctx));
  }
  return out;
}

/** The wheel, the caller's role, and their live org/team context; "not found" without at least view access. */
export async function getWheel(wheelId, userId) {
  const { asset, role, ctx } = await assetForUser("wheel", wheelId, userId);
  return { wheel: asset, role, ctx };
}

export async function createWheel(userId, input) {
  const name = normalizeName(input?.name);
  const categories = normalizeNewCategories(input?.categories, () => crypto.randomUUID());
  const owned = await ownedWheels(userId, "COUNT");
  if ((owned.Count ?? owned.Items?.length ?? 0) >= MAX_OWNED_WHEELS) {
    throw new AccessForbiddenError(`Maximum of ${MAX_OWNED_WHEELS} wheels reached`);
  }
  const wheelId = crypto.randomUUID();
  const now = new Date().toISOString();
  const wheel = {
    ...wheelKey(wheelId),
    wheelId,
    name,
    ownerId: userId,
    orgId: null,
    access: {},
    teamAccess: {},
    orgAccess: null,
    grantOrgId: null,
    categories,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  await transact([txPut(TABLE(), wheel, { ConditionExpression: "attribute_not_exists(PK)" })]);
  return wheel;
}

/** mutateAsset with the caller's live role checked against `minRole` inside the retry loop. */
async function mutateAs(wheelId, userId, minRole, change) {
  const ctx = await loadUserContext(userId);
  return mutateAsset(wheelAdapter, wheelId, (w) => {
    const role = effectiveRole(w, userId, ctx);
    if (!role) throw new AccessNotFoundError("Not found");
    if (!roleAtLeast(role, minRole)) throw new AccessForbiddenError("You don't have permission to do that");
    return change(w);
  });
}

/** Validated after the role check, so people without access always get "not found". */
export async function updateCategories(wheelId, userId, categories) {
  return mutateAs(wheelId, userId, "edit", (w) => ({
    ...w,
    categories: normalizeCategoryUpdate(categories, () => crypto.randomUUID(), w.source?.type === "team" ? w.categories : []),
  }));
}

/**
 * Spin `count` times (1–100). Each winner's weight drops by weight/N and
 * the drop is shared among the others, so the total is conserved.
 */
export function pickWinners(categories, count, random = secureRandomFloat) {
  const winners = [];
  let current = [...categories];
  for (let c = 0; c < count; c++) {
    const total = current.reduce((sum, cat) => sum + cat.weight, 0);
    let rand = random() * total;
    let winnerIdx = current.length - 1;
    for (let i = 0; i < current.length; i++) {
      if (rand < current[i].weight) {
        winnerIdx = i;
        break;
      }
      rand -= current[i].weight;
    }
    const n = current.length;
    const winner = current[winnerIdx];
    winners.push(winner);
    const drop = winner.weight / n;
    const share = drop / (n - 1);
    current = current.map((cat, i) =>
      i === winnerIdx
        ? { ...cat, weight: Math.max(0, cat.weight - drop), selectedCount: (cat.selectedCount || 0) + 1 }
        : { ...cat, weight: cat.weight + share }
    );
  }
  return { winners, categories: current };
}

/** Anyone who can view a wheel can spin it; the new weights are saved under the wheel's version. */
export async function spinWheel(wheelId, userId, requestedCount) {
  const count = Math.min(Math.max(Number.isInteger(requestedCount) ? requestedCount : 1, 1), 100);
  const { wheel } = await getWheel(wheelId, userId);
  const categories = wheel.categories || [];
  if (categories.length === 0) throw new WheelError("No categories to spin");
  if (categories.length === 1) {
    const safe = sanitizeCategories(categories, { includeMemberId: false });
    return { winners: [safe[0]], newCategories: safe };
  }

  let result;
  await mutateAs(wheelId, userId, "view", (w) => {
    if ((w.categories || []).length < 2) throw new AccessConflictError("The wheel changed; please try again");
    result = pickWinners(w.categories, count);
    return { ...w, categories: result.categories };
  });
  return {
    winners: sanitizeCategories(result.winners, { includeMemberId: false }),
    newCategories: sanitizeCategories(result.categories, { includeMemberId: false }),
  };
}

async function deleteItem(wheel) {
  const condition = wheel.version === undefined
    ? { ConditionExpression: "attribute_not_exists(#v)", ExpressionAttributeNames: { "#v": "version" } }
    : { ConditionExpression: "#v = :v", ExpressionAttributeNames: { "#v": "version" }, ExpressionAttributeValues: { ":v": wheel.version } };
  try {
    await transact([
      txDelete(TABLE(), wheelKey(wheel.wheelId), condition),
      ...grantDiff("wheel", wheel.wheelId, wheel.version === undefined ? null : wheel, null),
      ...wheelSideItems(wheel, null),
    ]);
  } catch (e) {
    if (failedAt(e, 0)) throw new AccessConflictError("The wheel was changed by someone else; please try again");
    throw e;
  }
}

/** The owner, or an org admin for an org wheel, can delete it. */
export async function deleteWheel(wheelId, userId) {
  const { wheel, role } = await getWheel(wheelId, userId);
  if (!roleAtLeast(role, "manage")) throw new AccessForbiddenError("Only the owner can delete this wheel");
  await deleteItem(wheel);
}

/**
 * Account deletion: personal wheels are deleted; org wheels the user looks
 * after are handed over when they leave the org. Direct grants are removed
 * by the access layer's onUserDeleted(); this also clears legacy
 * collaborator/viewer arrays, which have no index rows.
 */
export async function deleteAllWheelData(userId) {
  const owned = ((await ownedWheels(userId)).Items || []).filter((w) => w.PK?.startsWith("WHEEL#")).map(normalizeWheel);
  let deleted = 0;
  for (const wheel of owned) {
    if (wheel.orgId) continue;
    await deleteItem(wheel);
    deleted++;
  }

  const legacy = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(new ScanCommand({ TableName: TABLE(), ExclusiveStartKey }));
    legacy.push(...(res.Items || []).filter((w) => w.PK?.startsWith("WHEEL#") && (w.collaborators?.includes(userId) || w.viewers?.includes(userId))));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  for (const w of legacy) {
    try {
      await mutateAsset(wheelAdapter, w.wheelId, (a) => {
        const access = { ...a.access };
        delete access[userId];
        return { ...a, access };
      }, { system: true });
    } catch (e) {
      if (!(e instanceof AccessNotFoundError)) throw e;
    }
  }
  return { wheelsDeleted: deleted };
}
