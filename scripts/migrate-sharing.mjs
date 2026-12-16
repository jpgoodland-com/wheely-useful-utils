// Converts wheels written before the shared access layer.
//
// Old wheels keep sharing in `collaborators` (edit) and `viewers` (view)
// arrays and have no version. The app already reads them as an access map
// and converts each one the next time it changes; this converts the rest,
// so "shared with me" lists them (it reads WheelApp_Access) and the arrays
// can be dropped from the code.
//
//   node scripts/migrate-sharing.mjs            # dry run (default)
//   node scripts/migrate-sharing.mjs --apply    # write changes
//
// Each wheel is written with version 1 and its USER# grant rows in one
// transaction, conditional on it still having no version, so a wheel the
// app converted meanwhile is skipped. A second run finds nothing to do.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, ScanCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";

const WHEELS = "WheelApp_Wheels";
const ACCESS = "WheelApp_Access";
const apply = process.argv.includes("--apply");

const client = DynamoDBDocumentClient.from(new DynamoDBClient({
  region: process.env.AWS_REGION || "us-east-1",
  ...(process.env.DYNAMODB_ENDPOINT ? {
    endpoint: process.env.DYNAMODB_ENDPOINT,
    credentials: {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID || "fakeMyKeyId",
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "fakeSecretAccessKey",
    },
  } : {}),
}));

/** The wheel in the access-layer shape (mirrors normalizeWheel in lib/wheels/store.js). */
export function convertWheel(item, now = new Date().toISOString()) {
  const { collaborators = [], viewers = [], ...rest } = item;
  const access = { ...(rest.access || {}) };
  for (const [list, role] of [[collaborators, "edit"], [viewers, "view"]]) {
    for (const userId of list) if (typeof userId === "string" && userId !== rest.ownerId && !access[userId]) access[userId] = role;
  }
  return { orgId: null, teamAccess: {}, orgAccess: null, grantOrgId: null, ...rest, access, version: 1, updatedAt: now };
}

/** Index rows for a converted personal wheel (same shape as lib/access/grants.js writes). */
export function grantRows(wheel, now = new Date().toISOString()) {
  return Object.entries(wheel.access).map(([userId, role]) => ({
    PK: `GRANT#wheel#${wheel.wheelId}#USER#${userId}`,
    assetType: "wheel",
    assetId: wheel.wheelId,
    assetKey: `wheel#${wheel.wheelId}`,
    principalKey: `USER#${userId}`,
    role,
    ownerId: wheel.ownerId,
    updatedAt: now,
  }));
}

export const isLegacyWheel = (item) => item.PK?.startsWith("WHEEL#") && item.version === undefined;

async function scanAll(TableName) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const res = await client.send(new ScanCommand({ TableName, ExclusiveStartKey }));
    items.push(...(res.Items || []));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}

async function convert(item) {
  const wheel = convertWheel(item);
  const rows = grantRows(wheel);
  // A transaction holds 100 items: the wheel plus up to 99 rows. Rows are
  // plain puts, so any beyond that are written afterwards.
  try {
    await client.send(new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: WHEELS, Item: wheel, ConditionExpression: "attribute_not_exists(#v)", ExpressionAttributeNames: { "#v": "version" } } },
        ...rows.slice(0, 99).map((Item) => ({ Put: { TableName: ACCESS, Item } })),
      ],
    }));
  } catch (e) {
    if (e?.name === "TransactionCanceledException" && e.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed") return false;
    throw e;
  }
  for (const Item of rows.slice(99)) await client.send(new PutCommand({ TableName: ACCESS, Item }));
  return true;
}

async function main() {
  const legacy = (await scanAll(WHEELS)).filter(isLegacyWheel);
  const report = [];
  for (const item of legacy) {
    const shares = Object.keys(convertWheel(item).access).length;
    const converted = apply ? await convert(item) : null;
    report.push({ wheelId: item.wheelId, shares, ...(apply ? { converted } : {}) });
  }
  console.log(JSON.stringify({ mode: apply ? "apply" : "dry-run", wheels: report.length, report }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
