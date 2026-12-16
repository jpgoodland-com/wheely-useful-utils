import { BatchGetCommand, DeleteCommand, GetCommand, QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { docClient } from "@/lib/dynamodb";

/**
 * Transaction and query helpers shared by stores that keep a versioned
 * "source of truth" item plus side items (the pattern lib/capacity/store.js
 * introduced). Every helper takes the table name explicitly.
 */

export class TxCancelled extends Error {
  constructor(reasons) {
    super("Transaction cancelled");
    this.reasons = reasons;
  }
}

/** True when transaction item `i` failed its condition. */
export const failedAt = (e, i) => e instanceof TxCancelled && e.reasons[i]?.Code === "ConditionalCheckFailed";

export async function transact(items) {
  try {
    await docClient.send(new TransactWriteCommand({ TransactItems: items }));
  } catch (e) {
    if (e?.name === "TransactionCanceledException") throw new TxCancelled(e.CancellationReasons || []);
    throw e;
  }
}

export const txPut = (TableName, Item, extra = {}) => ({ Put: { TableName, Item, ...extra } });
export const txDelete = (TableName, Key, extra = {}) => ({ Delete: { TableName, Key, ...extra } });
export const txUpdate = (TableName, Key, update) => ({ Update: { TableName, Key, ...update } });
export const txCheck = (TableName, Key, condition) => ({ ConditionCheck: { TableName, Key, ...condition } });

export async function getItem(TableName, Key) {
  const res = await docClient.send(new GetCommand({ TableName, Key, ConsistentRead: true }));
  return res.Item || null;
}

/** BatchGet in chunks of 100, retrying unprocessed keys. Order is not kept. */
export async function batchGet(TableName, keys) {
  const items = [];
  for (let i = 0; i < keys.length; i += 100) {
    let pending = keys.slice(i, i + 100);
    for (let attempt = 0; pending.length && attempt < 5; attempt++) {
      const res = await docClient.send(new BatchGetCommand({ RequestItems: { [TableName]: { Keys: pending, ConsistentRead: true } } }));
      items.push(...(res.Responses?.[TableName] || []));
      pending = res.UnprocessedKeys?.[TableName]?.Keys || [];
    }
  }
  return items;
}

export async function deleteKeys(TableName, keys) {
  for (let i = 0; i < keys.length; i += 10) {
    await Promise.all(keys.slice(i, i + 10).map((Key) => docClient.send(new DeleteCommand({ TableName, Key }))));
  }
}

/** All items for `hash` on a GSI whose range key is PK, optionally limited to a PK prefix. */
export async function queryIndex(TableName, IndexName, hashName, hashValue, pkPrefix) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(new QueryCommand({
      TableName,
      IndexName,
      KeyConditionExpression: pkPrefix ? "#h = :h AND begins_with(PK, :p)" : "#h = :h",
      ExpressionAttributeNames: { "#h": hashName },
      ExpressionAttributeValues: { ":h": hashValue, ...(pkPrefix ? { ":p": pkPrefix } : {}) },
      ExclusiveStartKey,
    }));
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}
