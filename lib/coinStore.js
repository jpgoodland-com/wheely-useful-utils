import { docClient, TableNames } from "@/lib/dynamodb";
import { GetCommand, PutCommand, DeleteCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { tossMany, HISTORY_LIMIT, HEADS } from "@/lib/coinFlip";
import {
  MAX_CUSTOM_CONFIGS,
  DEFAULT_ACTIVE_ID,
  isPresetId,
  isValidConfigId,
  normalizeConfig,
  ConfigError,
} from "@/lib/coinConfig";
import { registerAdapter } from "@/lib/access/adapters";
import { loadUserContext } from "@/lib/access/context";
import { grantDiff } from "@/lib/access/grants";
import { effectiveRole } from "@/lib/access/resolve";
import { roleAtLeast } from "@/lib/access/roles";
import { sharedWithMe } from "@/lib/access/sharing";
import { AccessForbiddenError, AccessNotFoundError, loadAsset, loadAssets, mutateAsset } from "@/lib/access/store";
import { failedAt, transact, txDelete, txPut } from "@/lib/dynamo/tx";

// Items in WheelApp_CoinFlip (GSI OwnerIdIndex on ownerId, COINCFG# only):
//   COINCFG#<configId>          one custom coin, a shareable access-layer asset ("coin")
//   COINPREFS#<userId>          { activeId }: the coin the user tosses with
//   COINFLIP#HISTORY#<userId>   the user's toss history
//   COINFLIP#CONFIG#<userId>    legacy: all of a user's coins in one item; split
//                               into COINCFG#/COINPREFS# the first time it's used
// Coins only change how a toss looks; the server picks every result.

export class ConflictError extends Error {}

const TABLE = () => TableNames.CoinFlip;
const coinKey = (configId) => ({ PK: `COINCFG#${configId}` });
const prefsKey = (userId) => ({ PK: `COINPREFS#${userId}` });
const legacyKey = (userId) => ({ PK: `COINFLIP#CONFIG#${userId}` });
const historyKey = (userId) => ({ PK: `COINFLIP#HISTORY#${userId}` });
const COIN_FIELDS = ["name", "style", "headsColor", "tailsColor", "rimColor", "heads", "tails"];

const toChar = (r) => (r === HEADS ? "H" : "T");
const fromChar = (c) => (c === "H" ? "heads" : "tails");

export const coinAdapter = registerAdapter({
  type: "coin",
  table: TABLE,
  key: coinKey,
  idOf: (c) => c.configId,
  idPattern: { test: isValidConfigId },
  name: (c) => c.name,
  limits: { users: 50, teams: 20 },
  // As for wheels: the owner (or an org admin, for org coins) shares.
  shareMinRole: "manage",
  canMove: true,
});

async function getItem(key) {
  const res = await docClient.send(new GetCommand({ TableName: TABLE(), Key: key, ConsistentRead: true }));
  return res.Item || null;
}

async function putVersioned(key, fields, prev) {
  const now = Date.now();
  try {
    await docClient.send(
      new PutCommand({
        TableName: TABLE(),
        Item: { ...key, ...fields, updatedAt: now },
        ...(prev
          ? {
              ConditionExpression: "updatedAt = :prev",
              ExpressionAttributeValues: { ":prev": prev.updatedAt },
            }
          : { ConditionExpression: "attribute_not_exists(PK)" }),
      })
    );
  } catch (e) {
    if (e?.name === "ConditionalCheckFailedException") throw new ConflictError("Concurrent update");
    throw e;
  }
}

function newCoinItem(userId, configId, fields, now = new Date().toISOString()) {
  return {
    ...coinKey(configId),
    configId,
    ownerId: userId,
    orgId: null,
    access: {},
    teamAccess: {},
    orgAccess: null,
    grantOrgId: null,
    ...Object.fromEntries(COIN_FIELDS.map((k) => [k, fields[k]])),
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
}

/** What the page gets: the coin with `id`, plus the caller's role and the owner. */
function coinView(coin, role) {
  return { id: coin.configId, ...Object.fromEntries(COIN_FIELDS.map((k) => [k, coin[k]])), ownerId: coin.ownerId, orgId: coin.orgId || null, role };
}

/**
 * Split a legacy per-user item into one item per coin plus preferences, in
 * one transaction conditional on the legacy item being unchanged. A lost
 * race means someone else converted it.
 */
async function migrateLegacy(userId) {
  const legacy = await getItem(legacyKey(userId));
  if (!legacy) return;
  const coins = (legacy.configs || []).filter((c) => isValidConfigId(c?.id));
  try {
    await transact([
      txDelete(TABLE(), legacyKey(userId), legacy.updatedAt === undefined
        ? { ConditionExpression: "attribute_not_exists(updatedAt)" }
        : { ConditionExpression: "updatedAt = :u", ExpressionAttributeValues: { ":u": legacy.updatedAt } }),
      txPut(TABLE(), { ...prefsKey(userId), activeId: legacy.activeId || DEFAULT_ACTIVE_ID, updatedAt: Date.now() }),
      ...coins.map((c) => txPut(TABLE(), newCoinItem(userId, c.id, c), { ConditionExpression: "attribute_not_exists(PK)" })),
    ]);
  } catch (e) {
    if (!failedAt(e, 0)) throw e;
  }
}

async function ownedCoins(userId) {
  const res = await docClient.send(new QueryCommand({
    TableName: TABLE(),
    IndexName: "OwnerIdIndex",
    KeyConditionExpression: "ownerId = :u",
    ExpressionAttributeValues: { ":u": userId },
  }));
  return (res.Items || []).filter((i) => i.PK.startsWith("COINCFG#"));
}

/** Coins the user owns, and those shared with them directly, by team or by org, with roles. */
async function visibleCoins(userId) {
  const ctx = await loadUserContext(userId);
  const [owned, shared] = await Promise.all([ownedCoins(userId), sharedWithMe(userId, "coin", ctx)]);
  const known = new Set(owned.map((c) => c.configId));
  const others = await loadAssets(coinAdapter, shared.map((s) => s.assetId).filter((id) => !known.has(id)));
  const out = [];
  for (const coin of [...owned, ...others]) {
    const role = effectiveRole(coin, userId, ctx);
    if (role) out.push(coinView(coin, role));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function historyView(item) {
  const chars = item?.results || "";
  return {
    results: chars.split("").map(fromChar),
    totals: { heads: item?.heads || 0, tails: item?.tails || 0 },
  };
}

/** The active id if it's a preset or a coin the user can still see; otherwise the default. */
function usableActiveId(activeId, configs) {
  if (isPresetId(activeId) || configs.some((c) => c.id === activeId)) return activeId;
  return DEFAULT_ACTIVE_ID;
}

export async function getCoinState(userId) {
  await migrateLegacy(userId);
  const [configs, prefs, hist] = await Promise.all([visibleCoins(userId), getItem(prefsKey(userId)), getItem(historyKey(userId))]);
  return {
    configs,
    ownedCount: configs.filter((c) => c.ownerId === userId).length,
    activeId: usableActiveId(prefs?.activeId || DEFAULT_ACTIVE_ID, configs),
    ...historyView(hist),
  };
}

/**
 * Create a coin (no `id`) or update one the user can edit (`id`). Images
 * already stored on coins the user can see are kept as they are; anything
 * else is re-encoded by normalizeConfig. Returns { config, configs }.
 */
export async function saveConfig(userId, input) {
  await migrateLegacy(userId);
  const visible = await visibleCoins(userId);
  const knownImages = new Set(visible.flatMap((c) => [c.heads, c.tails]).filter((f) => f?.type === "image").map((f) => f.value));
  const id = input && typeof input === "object" ? input.id : undefined;

  if (id === undefined || id === null) {
    const config = await normalizeConfig({ ...input, id: undefined }, { knownImages });
    if (visible.filter((c) => c.ownerId === userId).length >= MAX_CUSTOM_CONFIGS) {
      throw new ConfigError(`You can save up to ${MAX_CUSTOM_CONFIGS} custom coins`);
    }
    try {
      await transact([txPut(TABLE(), newCoinItem(userId, config.id, config), { ConditionExpression: "attribute_not_exists(PK)" })]);
    } catch (e) {
      if (failedAt(e, 0)) throw new ConflictError("Please retry");
      throw e;
    }
    return { config: coinView(newCoinItem(userId, config.id, config), "owner"), configs: await visibleCoins(userId) };
  }

  // An existing coin: the caller needs edit access; others get "not found" before validation.
  const existing = isValidConfigId(id) ? visible.find((c) => c.id === id) : null;
  if (!existing) throw new AccessNotFoundError("Not Found");
  if (!roleAtLeast(existing.role, "edit")) throw new AccessForbiddenError("You can't edit this coin");
  const config = await normalizeConfig(input, { knownImages });
  const ctx = await loadUserContext(userId);
  const saved = await mutateAsset(coinAdapter, id, (coin) => {
    const role = effectiveRole(coin, userId, ctx);
    if (!role) throw new AccessNotFoundError("Not Found");
    if (!roleAtLeast(role, "edit")) throw new AccessForbiddenError("You can't edit this coin");
    return { ...coin, ...Object.fromEntries(COIN_FIELDS.map((k) => [k, config[k]])) };
  });
  return { config: coinView(saved, effectiveRole(saved, userId, ctx)), configs: await visibleCoins(userId) };
}

async function deleteCoinItem(coin) {
  try {
    await transact([
      txDelete(TABLE(), coinKey(coin.configId), { ConditionExpression: "#v = :v", ExpressionAttributeNames: { "#v": "version" }, ExpressionAttributeValues: { ":v": coin.version } }),
      ...grantDiff("coin", coin.configId, coin, null),
    ]);
  } catch (e) {
    if (failedAt(e, 0)) throw new ConflictError("Please retry");
    throw e;
  }
}

/** The owner (or an org admin, for org coins) deletes a coin for everyone. Returns false if it isn't visible. */
export async function deleteConfig(userId, id) {
  await migrateLegacy(userId);
  const [coin, ctx] = await Promise.all([loadAsset(coinAdapter, id), loadUserContext(userId)]);
  const role = effectiveRole(coin, userId, ctx);
  if (!role) return false;
  if (!roleAtLeast(role, "manage")) throw new AccessForbiddenError("Only the owner can delete this coin");
  await deleteCoinItem(coin);
  return true;
}

/** Toss with a preset or any coin the user can see. Returns false if there's no such coin. */
export async function setActive(userId, id) {
  await migrateLegacy(userId);
  let ok = isPresetId(id);
  if (!ok && isValidConfigId(id)) {
    const [coin, ctx] = await Promise.all([loadAsset(coinAdapter, id), loadUserContext(userId)]);
    ok = Boolean(effectiveRole(coin, userId, ctx));
  }
  if (!ok) return false;
  await docClient.send(new PutCommand({ TableName: TABLE(), Item: { ...prefsKey(userId), activeId: id, updatedAt: Date.now() } }));
  return true;
}

/** Toss using the server-held history, persist, and return the new results. */
export async function tossAndStore(userId, count) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await getItem(historyKey(userId));
    const { results: prior } = historyView(cur);
    const results = tossMany(count, prior);
    const merged = (cur?.results || "") + results.map(toChar).join("");
    const heads = (cur?.heads || 0) + results.filter((r) => r === HEADS).length;
    const tails = (cur?.tails || 0) + results.length - results.filter((r) => r === HEADS).length;
    try {
      await putVersioned(
        historyKey(userId),
        { results: merged.slice(-HISTORY_LIMIT), heads, tails },
        cur
      );
      return { results, totals: { heads, tails } };
    } catch (e) {
      if (!(e instanceof ConflictError)) throw e;
    }
  }
  throw new ConflictError("Concurrent update");
}

export async function clearHistory(userId) {
  await docClient.send(new DeleteCommand({ TableName: TABLE(), Key: historyKey(userId) }));
}

/**
 * Account deletion: personal coins (with their index rows), preferences,
 * history and any legacy item. Org coins the user looks after pass to the
 * org's owner when they leave; shares to the user are removed by the access
 * layer's onUserDeleted().
 */
export async function deleteAllCoinData(userId) {
  for (const coin of await ownedCoins(userId)) {
    if (!coin.orgId) await deleteCoinItem(coin);
  }
  for (const key of [legacyKey(userId), prefsKey(userId)]) {
    await docClient.send(new DeleteCommand({ TableName: TABLE(), Key: key }));
  }
  await clearHistory(userId);
}
