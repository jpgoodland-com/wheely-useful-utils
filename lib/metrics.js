import crypto from "crypto";
import { GenerateMacCommand, KMSClient } from "@aws-sdk/client-kms";
import { PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TableNames } from "./dynamodb";
import { logSecurityEvent } from "./securityLog";
import { METRICS, activeMetric } from "./metricsCatalog.js";

/**
 * First-party usage metrics (README → Usage metrics).
 *
 * `recordMetric(metricId, { userId })` adds one to today's count and, when a
 * userId is given, marks the user active for the metric's feature today.
 * Counts live on one `DAY#<YYYY-MM-DD>` item per UTC day (a number per
 * metric, `active.<feature>` for distinct users). Distinct users are found
 * with `ACTIVE#<day>#<feature>#<marker>` items, where the marker is
 * HMAC(dailyKey, "<day>:<feature>:<userId>") truncated to 128 bits. The daily
 * key is derived with KMS GenerateMac("metrics:<day>") from a non-exportable
 * HMAC key (`METRICS_HMAC_KEY_ID`) and kept only in memory, so nothing in the
 * table or its backups can link a marker to an account on its own.
 *
 * It never fails or slows the caller: everything runs under a 300 ms deadline
 * and every error is caught and logged as `metrics_write_failed` with the
 * metric id only (never the userId, key or marker). Call it without `await`.
 * In production without `METRICS_HMAC_KEY_ID` it records nothing (fails
 * closed). Jest switches it off (`METRICS_RECORDING=off` in jestEnv.js).
 */

export { METRICS, FEATURES, activeMetric } from "./metricsCatalog.js";

export const TIMEOUT_MS = 300;
// The daily key derivation is shared by every caller, so it can't use one
// caller's 300 ms signal; it gets its own, longer deadline instead.
export const KEY_TIMEOUT_MS = 3000;
export const DEDUP_CAP = 10_000;
const DAY_SECONDS = 24 * 60 * 60;
export const COUNT_TTL_DAYS = 400;
export const MARKER_TTL_DAYS = 2;

const DEV_KEY = crypto.createHash("sha256").update("wheel-app local metrics key").digest();

let kms;
const kmsClient = () => (kms ||= new KMSClient({ region: process.env.AWS_REGION || "us-east-1" }));

/** UTC calendar day, YYYY-MM-DD. */
export function utcDay(now = new Date()) {
  return now.toISOString().slice(0, 10);
}

/** Epoch seconds `days` after the start of a UTC day. */
function expiryFor(day, days) {
  return Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000) + days * DAY_SECONDS;
}

// The current day's key, as a promise so concurrent calls share one KMS call.
let keyCache = { day: null, key: null };
// Markers this task has already written today, so repeat actions skip the put.
let seen = { day: null, set: new Set() };

function dailyKey(day) {
  if (keyCache.day !== day) {
    const key = deriveKey(day);
    keyCache = { day, key };
    // A failed derivation must not poison the rest of the day.
    key.catch(() => {
      if (keyCache.key === key) keyCache = { day: null, key: null };
    });
  }
  return keyCache.key;
}

async function deriveKey(day) {
  const message = Buffer.from(`metrics:${day}`, "utf8");
  if (process.env.METRICS_HMAC_KEY_ID) {
    // A stalled KMS call would otherwise hold keyCache (and time out every
    // caller) until the SDK gave up. Failing fast clears the cache for a retry.
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error("metrics key deadline"), { name: "MetricsKeyTimeout" }));
      }, KEY_TIMEOUT_MS);
      timer.unref?.();
    });
    const request = kmsClient().send(new GenerateMacCommand({
      KeyId: process.env.METRICS_HMAC_KEY_ID,
      MacAlgorithm: "HMAC_SHA_256",
      Message: message,
    }), { abortSignal: controller.signal });
    request.catch(() => {}); // a late failure after the deadline isn't unhandled
    try {
      const { Mac } = await Promise.race([request, deadline]);
      return Buffer.from(Mac);
    } finally {
      clearTimeout(timer);
    }
  }
  return crypto.createHmac("sha256", DEV_KEY).update(message).digest();
}

/** HMAC(dailyKey, "<day>:<feature>:<userId>"), first 16 bytes, hex. */
export function markerFor(key, day, feature, userId) {
  return crypto.createHmac("sha256", key).update(`${day}:${feature}:${userId}`, "utf8").digest().subarray(0, 16).toString("hex");
}

function seenToday(day) {
  if (seen.day !== day) seen = { day, set: new Set() };
  return seen.set;
}

function remember(set, entry) {
  if (set.size < DEDUP_CAP) set.add(entry);
}

function addToDay(day, attribute, opts) {
  return docClient.send(new UpdateCommand({
    TableName: TableNames.Metrics,
    Key: { PK: `DAY#${day}` },
    UpdateExpression: "ADD #m :one SET #e = :e",
    ExpressionAttributeNames: { "#m": attribute, "#e": "expiresAt" },
    ExpressionAttributeValues: { ":one": 1, ":e": expiryFor(day, COUNT_TTL_DAYS) },
  }), opts);
}

async function markActive(day, feature, userId, opts) {
  const marker = markerFor(await dailyKey(day), day, feature, userId);
  const set = seenToday(day);
  const entry = `${feature}:${marker}`;
  if (set.has(entry)) return;
  try {
    await docClient.send(new PutCommand({
      TableName: TableNames.Metrics,
      Item: { PK: `ACTIVE#${day}#${feature}#${marker}`, expiresAt: expiryFor(day, MARKER_TTL_DAYS) },
      ConditionExpression: "attribute_not_exists(PK)",
    }), opts);
  } catch (err) {
    // Already active today (another request or the other task): a normal no-op.
    if (err?.name === "ConditionalCheckFailedException") {
      remember(set, entry);
      return;
    }
    throw err;
  }
  remember(set, entry);
  await addToDay(day, activeMetric(feature), opts);
}

async function write(metricId, feature, userId, signal) {
  const day = utcDay();
  const opts = { abortSignal: signal };
  await Promise.all([
    addToDay(day, metricId, opts),
    userId ? markActive(day, feature, userId, opts) : null,
  ]);
}

function failed(metric, reason) {
  logSecurityEvent("metrics_write_failed", { metric, reason });
}

async function run(metricId, feature, userId) {
  if (process.env.NODE_ENV === "production" && !process.env.METRICS_HMAC_KEY_ID) {
    failed(metricId, "no_key");
    return;
  }
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error("metrics deadline"), { name: "MetricsTimeout" }));
    }, TIMEOUT_MS);
    timer.unref?.();
  });
  const work = write(metricId, feature, userId, controller.signal);
  // A write that fails after the deadline must not become an unhandled rejection.
  work.catch(() => {});
  try {
    await Promise.race([work, deadline]);
  } catch (err) {
    failed(metricId, err?.name === "MetricsTimeout" ? "timeout" : "error");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Counts one use of `metricId` and, with a userId, marks that user active for
 * the metric's feature today. Resolves (never rejects) once done or after
 * 300 ms. Throws only in tests, for an unknown metric id.
 */
export function recordMetric(metricId, opts) {
  if (!Object.hasOwn(METRICS, metricId)) {
    if (process.env.NODE_ENV === "test") throw new Error(`recordMetric: unknown metric "${metricId}"`);
    return Promise.resolve();
  }
  if (process.env.METRICS_RECORDING === "off") return Promise.resolve();
  // opts may be missing or null; reading it must never throw.
  const userId = opts?.userId;
  const id = typeof userId === "string" && userId ? userId : null;
  return run(metricId, METRICS[metricId], id).catch(() => {});
}

/** Clears the in-memory key and dedup caches (tests only). */
export function resetMetricsState() {
  keyCache = { day: null, key: null };
  seen = { day: null, set: new Set() };
  kms = undefined;
}
