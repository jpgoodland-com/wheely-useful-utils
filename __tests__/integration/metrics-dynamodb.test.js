/**
 * Usage metrics (lib/metrics.js) against DynamoDB Local: the real update and
 * condition expressions (metric names contain dots, so they go through
 * attribute-name placeholders), the conditional ACTIVE# marker, and the
 * DAY# item's numbers and expiry.
 *
 *   docker compose up -d dynamodb-local && node scripts/init-db.mjs
 *   DYNAMODB_INTEGRATION=1 npx jest __tests__/integration
 */
const enabled = process.env.DYNAMODB_INTEGRATION === "1";
const run = enabled ? describe : describe.skip;

if (enabled) {
  process.env.DYNAMODB_ENDPOINT ||= "http://localhost:8000";
  process.env.AWS_ACCESS_KEY_ID ||= "fakeMyKeyId";
  process.env.AWS_SECRET_ACCESS_KEY ||= "fakeSecretAccessKey";
  process.env.AWS_REGION ||= "us-west-2";
}

const crypto = require("crypto");

run("usage metrics on DynamoDB Local", () => {
  let docClient, TableNames, GetCommand, DeleteCommand, ScanCommand, metrics;
  // A random far-future day, so the test only touches items it creates.
  const day = `2199-${String(1 + crypto.randomInt(12)).padStart(2, "0")}-${String(1 + crypto.randomInt(28)).padStart(2, "0")}`;
  const userId = `it-metrics-${crypto.randomBytes(4).toString("hex")}`;
  const previousDay = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);

  beforeAll(() => {
    // Only Date is faked; the SDK's timers and sockets stay real.
    jest.useFakeTimers({ now: new Date(`${day}T12:00:00Z`), doNotFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "nextTick", "queueMicrotask", "hrtime", "performance"] });
    process.env.METRICS_RECORDING = "on";
    ({ docClient, TableNames } = require("@/lib/dynamodb"));
    ({ GetCommand, DeleteCommand, ScanCommand } = require("@aws-sdk/lib-dynamodb"));
    metrics = require("@/lib/metrics");
  });

  afterAll(async () => {
    const { Items = [] } = await docClient.send(new ScanCommand({
      TableName: TableNames.Metrics,
      FilterExpression: "begins_with(PK, :a) OR PK = :d OR PK = :p",
      ExpressionAttributeValues: { ":a": `ACTIVE#${day}#`, ":d": `DAY#${day}`, ":p": `DAY#${previousDay}` },
    }));
    for (const { PK } of Items) await docClient.send(new DeleteCommand({ TableName: TableNames.Metrics, Key: { PK } }));
    jest.useRealTimers();
  });

  it("counts actions and distinct users on one DAY# item", async () => {
    const log = jest.spyOn(console, "warn").mockImplementation(() => {});
    await metrics.recordMetric("wheel.spun", { userId });
    await metrics.recordMetric("wheel.spun", { userId });
    metrics.resetMetricsState(); // as the other task: the conditional put must refuse a second marker
    await metrics.recordMetric("wheel.created", { userId });
    await metrics.recordMetric("coin.flipped", { userId: `${userId}-b` });
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();

    const { Item } = await docClient.send(new GetCommand({ TableName: TableNames.Metrics, Key: { PK: `DAY#${day}` } }));
    expect(Item).toEqual({
      PK: `DAY#${day}`,
      "wheel.spun": 2,
      "wheel.created": 1,
      "coin.flipped": 1,
      "active.wheel": 1,
      "active.coin": 1,
      expiresAt: Date.parse(`${day}T00:00:00Z`) / 1000 + 400 * 86400,
    });

    const { Items } = await docClient.send(new ScanCommand({
      TableName: TableNames.Metrics,
      FilterExpression: "begins_with(PK, :a)",
      ExpressionAttributeValues: { ":a": `ACTIVE#${day}#` },
    }));
    expect(Items).toHaveLength(2);
    expect(JSON.stringify(Items)).not.toContain(userId);
    // A marker holds only its key and a 2-day expiry: nothing else to link.
    for (const item of Items) {
      expect(Object.keys(item).sort()).toEqual(["PK", "expiresAt"]);
      expect(item.PK).toMatch(new RegExp(`^ACTIVE#${day}#(wheel|coin)#[0-9a-f]{32}$`));
      expect(item.expiresAt).toBe(Date.parse(`${day}T00:00:00Z`) / 1000 + 2 * 86400);
    }
  });

  // Runs after the test above, which leaves wheel.spun = 2 on DAY#<day>.
  it("reads DAY# items back with BatchGetItem, skipping expired ones and markers", async () => {
    const { PutCommand } = require("@aws-sdk/lib-dynamodb");
    const { readMetricDays } = require("@/lib/metricsRead");
    // Past its expiresAt but not yet deleted by TTL.
    await docClient.send(new PutCommand({ TableName: TableNames.Metrics, Item: { PK: `DAY#${previousDay}`, "wheel.spun": 50, expiresAt: 1 } }));
    const days = await readMetricDays(docClient, TableNames.Metrics, previousDay, day);
    expect(days).toEqual([
      { date: previousDay, counts: {} },
      { date: day, counts: { "wheel.spun": 2, "wheel.created": 1, "coin.flipped": 1, "active.wheel": 1, "active.coin": 1 } },
    ]);
  });

  it("scripts/usage-report.mjs prints the same numbers as Markdown", () => {
    const { execFileSync } = require("child_process");
    const path = require("path");
    const script = path.join(__dirname, "../../scripts/usage-report.mjs");
    const out = execFileSync("node", ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", script, "--end", day], { env: { ...process.env } }).toString();
    expect(out).toContain(`## Usage metrics to ${day} (UTC)`);
    // 2, not 52: the expired DAY# item from the test above is skipped.
    expect(out).toContain("| wheel.spun | 2 | 0 | +2 (new) |");
    expect(out).toContain("| Active users: coin | 1 | 0 | +1 (new) |");
    expect(out).not.toContain(userId);
  });
});
