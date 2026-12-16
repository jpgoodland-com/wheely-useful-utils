/**
 * The coin store against DynamoDB Local: a legacy per-user item is split
 * into COINCFG#/COINPREFS# items in one transaction, coins are listed
 * through the CoinFlip OwnerIdIndex, and deletion removes everything.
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

run("coin store on DynamoDB Local", () => {
  let docClient, TableNames, PutCommand, GetCommand, store;
  const userId = `it-coin-${crypto.randomBytes(4).toString("hex")}`;
  const coinId = crypto.randomUUID();
  const coin = { id: coinId, name: "Legacy", style: "classic", headsColor: "#112233", tailsColor: "#445566", rimColor: "#778899", heads: { type: "text", value: "Y" }, tails: { type: "text", value: "N" } };

  beforeAll(async () => {
    ({ docClient, TableNames } = require("@/lib/dynamodb"));
    ({ PutCommand, GetCommand } = require("@aws-sdk/lib-dynamodb"));
    store = require("@/lib/coinStore");
    await docClient.send(new PutCommand({ TableName: TableNames.CoinFlip, Item: { PK: `COINFLIP#CONFIG#${userId}`, configs: [coin], activeId: coinId, updatedAt: 1 } }));
  });

  afterAll(async () => {
    await store.deleteAllCoinData(userId);
  });

  const get = async (PK) => (await docClient.send(new GetCommand({ TableName: TableNames.CoinFlip, Key: { PK } }))).Item;

  it("splits the legacy item and lists the coin through OwnerIdIndex", async () => {
    const state = await store.getCoinState(userId);
    expect(state.configs).toEqual([expect.objectContaining({ id: coinId, name: "Legacy", role: "owner" })]);
    expect(state.activeId).toBe(coinId);
    expect(await get(`COINFLIP#CONFIG#${userId}`)).toBeUndefined();
    expect(await get(`COINCFG#${coinId}`)).toMatchObject({ ownerId: userId, version: 1 });
  });

  it("removes coins, preferences and history on account deletion", async () => {
    await store.tossAndStore(userId, 1);
    await store.deleteAllCoinData(userId);
    for (const pk of [`COINCFG#${coinId}`, `COINPREFS#${userId}`, `COINFLIP#HISTORY#${userId}`]) expect(await get(pk)).toBeUndefined();
  });
});
