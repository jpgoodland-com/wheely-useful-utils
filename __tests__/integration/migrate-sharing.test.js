/**
 * scripts/migrate-sharing.mjs against DynamoDB Local: dry run changes
 * nothing, --apply converts legacy wheels with their index rows, a second
 * run is a no-op, and the app then lists the wheel as shared.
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
const path = require("path");
const { execFileSync } = require("child_process");

run("migrate-sharing on DynamoDB Local", () => {
  let docClient, TableNames, PutCommand, DeleteCommand, GetCommand;
  const wheelId = crypto.randomUUID();
  const suffix = crypto.randomBytes(4).toString("hex");
  const owner = `it-mo-${suffix}`;
  const collab = `it-mc-${suffix}`;
  const viewer = `it-mv-${suffix}`;
  const script = path.join(__dirname, "../../scripts/migrate-sharing.mjs");
  const runScript = (...args) => JSON.parse(execFileSync("node", [script, ...args], { env: { ...process.env } }).toString());
  const grantKey = (userId) => ({ PK: `GRANT#wheel#${wheelId}#USER#${userId}` });

  beforeAll(async () => {
    ({ docClient, TableNames } = require("@/lib/dynamodb"));
    ({ PutCommand, DeleteCommand, GetCommand } = require("@aws-sdk/lib-dynamodb"));
    await docClient.send(new PutCommand({
      TableName: TableNames.Wheels,
      Item: { PK: `WHEEL#${wheelId}`, wheelId, name: "Legacy", ownerId: owner, collaborators: [collab], viewers: [viewer], categories: [], createdAt: "2026-01-01T00:00:00.000Z" },
    }));
  });

  afterAll(async () => {
    await docClient.send(new DeleteCommand({ TableName: TableNames.Wheels, Key: { PK: `WHEEL#${wheelId}` } }));
    for (const userId of [collab, viewer]) await docClient.send(new DeleteCommand({ TableName: TableNames.Access, Key: grantKey(userId) }));
  });

  const wheel = async () => (await docClient.send(new GetCommand({ TableName: TableNames.Wheels, Key: { PK: `WHEEL#${wheelId}` } }))).Item;

  it("reports without writing on a dry run", async () => {
    const dry = runScript();
    expect(dry.mode).toBe("dry-run");
    expect(dry.report).toContainEqual({ wheelId, shares: 2 });
    expect((await wheel()).version).toBeUndefined();
  });

  it("converts with --apply, then does nothing the second time", async () => {
    expect(runScript("--apply").report).toContainEqual({ wheelId, shares: 2, converted: true });
    const converted = await wheel();
    expect(converted).toMatchObject({ version: 1, access: { [collab]: "edit", [viewer]: "view" }, orgId: null });
    expect(converted.collaborators).toBeUndefined();
    const row = (await docClient.send(new GetCommand({ TableName: TableNames.Access, Key: grantKey(collab) }))).Item;
    expect(row).toMatchObject({ assetKey: `wheel#${wheelId}`, principalKey: `USER#${collab}`, role: "edit", ownerId: owner });

    expect(runScript("--apply").report.find((r) => r.wheelId === wheelId)).toBeUndefined();
  });

  it("lets the app list the converted wheel for the people it was shared with", async () => {
    const { listWheels } = require("@/lib/wheels/store");
    expect((await listWheels(viewer)).map((w) => [w.wheelId, w.role])).toEqual([[wheelId, "view"]]);
  });
});
