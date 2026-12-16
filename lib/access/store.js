import { TableNames } from "@/lib/dynamodb";
import { batchGet, failedAt, getItem, transact, txPut } from "@/lib/dynamo/tx";
import { grantDiff } from "./grants";

export class AccessError extends Error {}
export class AccessNotFoundError extends Error {}
export class AccessForbiddenError extends Error {}
export class AccessConflictError extends Error {}

/** An adapter's optional `normalize(item)` turns items stored in an older shape into the current one. */
const normalized = (adapter, item) => (item && adapter.normalize ? adapter.normalize(item) : item);

export async function loadAsset(adapter, assetId) {
  if (typeof assetId !== "string" || !adapter.idPattern.test(assetId)) return null;
  return normalized(adapter, await getItem(adapter.table(), adapter.key(assetId)));
}

export async function loadAssets(adapter, assetIds) {
  const ids = [...new Set(assetIds)].filter((id) => adapter.idPattern.test(id));
  return ids.length ? (await batchGet(adapter.table(), ids.map((id) => adapter.key(id)))).map((i) => normalized(adapter, i)) : [];
}

/**
 * Read-modify-write an asset under its version, with its grant index
 * updated in the same transaction. `mutate(asset)` returns the new asset
 * or throws. Items written before versions existed are claimed with
 * attribute_not_exists(version); they have no index rows yet, so all of
 * their grants are written.
 *
 * An adapter's `sideItems(before, after, { system })` adds its own index
 * items to the transaction; one with a `failMessage` turns its condition
 * failing into a conflict with that message. `system` is set for
 * lifecycle clean-ups, which must not be refused by user-facing limits.
 */
export async function mutateAsset(adapter, assetId, mutate, { extraItems = [], system = false } = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await loadAsset(adapter, assetId);
    if (!current) throw new AccessNotFoundError("Not found");
    const updated = mutate(structuredClone(current));
    const next = { ...updated, version: (current.version || 0) + 1, updatedAt: new Date().toISOString() };
    const condition = current.version === undefined
      ? { ConditionExpression: "attribute_not_exists(#v)", ExpressionAttributeNames: { "#v": "version" } }
      : { ConditionExpression: "#v = :v", ExpressionAttributeNames: { "#v": "version" }, ExpressionAttributeValues: { ":v": current.version } };
    const grants = grantDiff(adapter.type, assetId, current.version === undefined ? null : current, next);
    const side = adapter.sideItems ? adapter.sideItems(current, next, { system }) : [];
    try {
      await transact([
        txPut(adapter.table(), next, condition),
        ...grants,
        ...side.map(({ failMessage, ...item }) => item),
        ...extraItems,
      ]);
      return next;
    } catch (e) {
      const failed = side.find((s, i) => s.failMessage && failedAt(e, 1 + grants.length + i));
      if (failed) throw new AccessConflictError(failed.failMessage);
      if (!failedAt(e, 0)) throw e;
    }
  }
  throw new AccessConflictError("It changed at the same time; please try again");
}

export const accessTable = () => TableNames.Access;
