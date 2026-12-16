import { BatchGetCommand } from "@aws-sdk/lib-dynamodb";
import { countsFromItem, dayRange } from "./metricsReport.js";

/**
 * Reads usage metrics for `GET /api/admin/metrics` and
 * `scripts/usage-report.mjs`. It takes the DynamoDB document client and table
 * name as arguments because the script builds its own client.
 *
 * Only `DAY#<day>` items are requested (`BatchGetItem`, the only read the
 * task's `task_metrics` policy allows), so `ACTIVE#` markers can never be
 * returned. Items past `expiresAt` read as empty days.
 */

const BATCH_SIZE = 100; // BatchGetItem's limit per request
const MAX_ATTEMPTS = 5;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `[{ date, counts }]` for every day from `from` to `to` (both included, in
 * order). Days with no stored or unexpired item have `counts: {}`. Callers
 * validate the range first (`parseRange`).
 */
export async function readMetricDays(client, tableName, from, to, { now = new Date(), retryDelayMs = 50 } = {}) {
  const days = dayRange(from, to);
  const items = new Map();
  for (let i = 0; i < days.length; i += BATCH_SIZE) {
    let keys = days.slice(i, i + BATCH_SIZE).map((day) => ({ PK: `DAY#${day}` }));
    for (let attempt = 1; keys.length; attempt++) {
      const res = await client.send(new BatchGetCommand({ RequestItems: { [tableName]: { Keys: keys } } }));
      for (const item of res.Responses?.[tableName] || []) items.set(item.PK, item);
      keys = res.UnprocessedKeys?.[tableName]?.Keys || [];
      if (!keys.length) break;
      if (attempt >= MAX_ATTEMPTS) throw new Error("Metrics read throttled");
      await wait(retryDelayMs * 2 ** (attempt - 1));
    }
  }
  const nowSeconds = Math.floor(now.getTime() / 1000);
  return days.map((date) => ({ date, counts: countsFromItem(items.get(`DAY#${date}`), nowSeconds) }));
}
