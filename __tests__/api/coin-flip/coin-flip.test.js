/**
 * Coin flip routes over the real coin and access stores: one item per coin
 * (COINCFG#), per-user preferences and history, legacy per-user items
 * converted on first use, and coins shared with people, teams and orgs.
 */
import { GET as getCoinFlip } from "@/app/api/coin-flip/route";
import { POST as postToss } from "@/app/api/coin-flip/toss/route";
import { PUT as putConfig } from "@/app/api/coin-flip/config/route";
import { DELETE as deleteConfigRoute } from "@/app/api/coin-flip/config/[id]/route";
import { PUT as putActive } from "@/app/api/coin-flip/active/route";
import { DELETE as deleteHistoryRoute } from "@/app/api/coin-flip/history/route";

jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: "WheelApp_Users", CoinFlip: "WheelApp_CoinFlip", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access", Audit: "WheelApp_Audit" },
  };
});
jest.mock("@/lib/session", () => ({ ...jest.requireActual("@/lib/session"), getSession: jest.fn() }));

const { docClient } = require("@/lib/dynamodb");
const { getSession } = require("@/lib/session");
const { deleteAllCoinData } = require("@/lib/coinStore");
const { seedOrgWorld } = require("@/__tests__/helpers/accessFixtures");
const sharing = require("@/app/api/access/[type]/[assetId]/route");
const move = require("@/app/api/access/[type]/[assetId]/move/route");

const T = "WheelApp_CoinFlip";
const ACCESS = "WheelApp_Access";
const ID1 = "00000000-0000-4000-8000-000000000001";
const ID2 = "00000000-0000-4000-8000-000000000002";

const coin = (fields = {}) => ({
  name: "My Coin",
  style: "classic",
  headsColor: "#112233",
  tailsColor: "#445566",
  rimColor: "#778899",
  heads: { type: "text", value: "YES" },
  tails: { type: "text", value: "NO" },
  ...fields,
});

const as = (userId) => getSession.mockResolvedValue(userId ? { userId, username: userId, authAt: Date.now() } : null);
const req = (method, body) => new Request("http://localhost/x", { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const state = async (userId) => {
  as(userId);
  return (await getCoinFlip(req("GET"))).json();
};
const create = async (userId, fields) => {
  as(userId);
  const res = await putConfig(req("PUT", coin(fields)));
  return { status: res.status, body: await res.json() };
};
const remove = (id) => deleteConfigRoute(req("DELETE"), { params: Promise.resolve({ id }) });

beforeEach(() => {
  docClient.reset();
  docClient.beforeSend = null;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("GET /api/coin-flip", () => {
  it("returns 401 signed out", async () => {
    as(null);
    expect((await getCoinFlip(req("GET"))).status).toBe(401);
  });

  it("returns presets, coins, the active coin and history", async () => {
    docClient.put(T, { PK: "COINFLIP#HISTORY#u1", results: "HTH", heads: 2, tails: 1, updatedAt: 1 });
    const data = await state("u1");
    expect(data.presets.length).toBeGreaterThan(0);
    expect(data).toMatchObject({ configs: [], ownedCount: 0, activeId: "preset:quarter", results: ["heads", "tails", "heads"], totals: { heads: 2, tails: 1 }, maxCustomConfigs: 5 });
  });

  it("splits a legacy per-user item into one item per coin, once", async () => {
    docClient.put(T, { PK: "COINFLIP#CONFIG#u1", configs: [{ id: ID1, ...coin({ name: "Old" }) }, { id: "junk", ...coin() }], activeId: ID1, updatedAt: 5 });
    const data = await state("u1");
    expect(data.configs).toEqual([expect.objectContaining({ id: ID1, name: "Old", role: "owner", ownerId: "u1" })]);
    expect(data.activeId).toBe(ID1);
    expect(docClient.get(T, "COINFLIP#CONFIG#u1")).toBeUndefined();
    expect(docClient.get(T, `COINCFG#${ID1}`)).toMatchObject({ configId: ID1, ownerId: "u1", version: 1, access: {} });
    expect(docClient.get(T, "COINPREFS#u1")).toMatchObject({ activeId: ID1 });
    expect((await state("u1")).configs).toHaveLength(1);
  });

  it("converts a legacy item without updatedAt, and loses a race gracefully", async () => {
    docClient.put(T, { PK: "COINFLIP#CONFIG#u1", configs: [{ id: ID1, ...coin() }] });
    expect((await state("u1")).configs).toHaveLength(1);

    docClient.put(T, { PK: "COINFLIP#CONFIG#u2", configs: [{ id: ID2, ...coin() }], updatedAt: 1 });
    let raced = false;
    docClient.beforeSend = (name, input, db) => {
      if (name === "TransactWriteCommand" && !raced) {
        raced = true;
        db.put(T, { ...db.get(T, "COINFLIP#CONFIG#u2"), updatedAt: 2 });
      }
    };
    expect((await state("u2")).configs).toEqual([]);
    expect(docClient.get(T, "COINFLIP#CONFIG#u2")).toBeDefined();
  });

  it("falls back to the default coin when the active one is gone", async () => {
    docClient.put(T, { PK: "COINPREFS#u1", activeId: ID1 });
    expect((await state("u1")).activeId).toBe("preset:quarter");
  });
});

describe("POST /api/coin-flip/toss and DELETE history", () => {
  it("returns 401 signed out and 400 for a bad count", async () => {
    as(null);
    expect((await postToss(req("POST", { count: 1 }))).status).toBe(401);
    as("u1");
    expect((await postToss(req("POST", { count: 500 }))).status).toBe(400);
  });

  it("tosses with the stored history and clears it", async () => {
    docClient.put(T, { PK: "COINFLIP#HISTORY#u1", results: "H", heads: 1, tails: 0, updatedAt: 100 });
    as("u1");
    const data = await (await postToss(req("POST", { count: 2 }))).json();
    expect(data.results).toHaveLength(2);
    expect(data.totals.heads + data.totals.tails).toBe(3);
    expect((await deleteHistoryRoute()).status).toBe(200);
    expect(docClient.get(T, "COINFLIP#HISTORY#u1")).toBeUndefined();
  });
});

describe("PUT /api/coin-flip/config", () => {
  it("returns 401 signed out and 400 for invalid or prototype-key configs", async () => {
    as(null);
    expect((await putConfig(req("PUT", coin()))).status).toBe(401);
    expect((await create("u1", { headsColor: "not-color" })).status).toBe(400);
    as("u1");
    expect((await putConfig(new Request("http://localhost/x", { method: "PUT", body: '{"__proto__":{"a":1},"name":"x"}' }))).status).toBe(400);
  });

  it("creates coins with server ids, up to 5 owned", async () => {
    const first = await create("u1", { id: undefined });
    expect(first.status).toBe(200);
    expect(first.body.config).toMatchObject({ name: "My Coin", role: "owner" });
    expect(docClient.get(T, `COINCFG#${first.body.config.id}`)).toMatchObject({ ownerId: "u1", version: 1 });
    for (let i = 0; i < 4; i++) await create("u1");
    const sixth = await create("u1");
    expect(sixth.status).toBe(400);
    expect(sixth.body.error).toContain("up to 5");
  });

  it("updates an owned coin under its version", async () => {
    const { config } = (await create("u1")).body;
    const res = await create("u1", { id: config.id, name: "Renamed" });
    expect(res.status).toBe(200);
    expect(res.body.configs.map((c) => c.name)).toEqual(["Renamed"]);
    expect(docClient.get(T, `COINCFG#${config.id}`).version).toBe(2);
  });

  it("won't create a coin under a client-chosen id or edit someone else's (404)", async () => {
    expect((await create("u1", { id: ID1 })).status).toBe(404);
    const { config } = (await create("u1")).body;
    const res = await create("u2", { id: config.id, name: "Mine now" });
    expect(res.status).toBe(404);
    expect(docClient.get(T, `COINCFG#${config.id}`).name).toBe("My Coin");
  });

  it("returns 409 when a create races with another write of the same id", async () => {
    docClient.beforeSend = (name, input, db) => {
      if (name === "TransactWriteCommand") db.put(T, { PK: input.TransactItems[0].Put.Item.PK });
    };
    expect((await create("u1")).status).toBe(409);
  });
});

describe("DELETE /api/coin-flip/config/[id] and PUT active", () => {
  it("rejects malformed ids (400) and unknown coins (404)", async () => {
    as("u1");
    expect((await remove("nope")).status).toBe(400);
    expect((await remove(ID1)).status).toBe(404);
  });

  it("deletes an owned coin with its index rows, and active falls back", async () => {
    const { config } = (await create("u1")).body;
    as("u1");
    expect((await putActive(req("PUT", { id: config.id }))).status).toBe(200);
    expect((await remove(config.id)).status).toBe(200);
    expect(docClient.get(T, `COINCFG#${config.id}`)).toBeUndefined();
    expect((await state("u1")).activeId).toBe("preset:quarter");
  });

  it("sets presets or visible coins active, and nothing else", async () => {
    as("u1");
    expect((await putActive(req("PUT", { id: "preset:euro" }))).status).toBe(200);
    expect((await putActive(req("PUT", { id: ID1 }))).status).toBe(404);
    expect((await putActive(req("PUT", { id: 5 }))).status).toBe(400);
    expect((await state("u1")).activeId).toBe("preset:euro");
  });
});

describe("sharing", () => {
  let world;
  let coinId;
  beforeEach(async () => {
    world = await seedOrgWorld(docClient);
    coinId = (await create("u-owner")).body.config.id;
  });
  const shareWith = (principal, role) => {
    as("u-owner");
    return sharing.PUT(req("PUT", { principal, role }), { params: Promise.resolve({ type: "coin", assetId: coinId }) });
  };

  it("lets a team use and edit a shared coin, without counting it toward their limit", async () => {
    expect((await shareWith({ type: "team", teamId: world.core }, "edit")).status).toBe(200);
    const alice = await state("u-alice");
    expect(alice.configs).toEqual([expect.objectContaining({ id: coinId, role: "edit", ownerId: "u-owner" })]);
    expect(alice.ownedCount).toBe(0);
    as("u-alice");
    expect((await putActive(req("PUT", { id: coinId }))).status).toBe(200);
    expect((await create("u-alice", { id: coinId, name: "Team coin" })).status).toBe(200);
    as("u-alice");
    expect((await remove(coinId)).status).toBe(403);
    expect((await state("u-bob")).configs).toEqual([]);
  });

  it("lets viewers toss with it but not edit it, and stops when they leave the org", async () => {
    await shareWith({ type: "org", orgId: world.orgId }, "view");
    as("u-bob");
    expect((await putActive(req("PUT", { id: coinId }))).status).toBe(200);
    expect((await create("u-bob", { id: coinId, name: "x" })).status).toBe(403);
    const orgs = require("@/lib/orgs/store");
    await orgs.leaveOrg(world.orgId, "u-bob");
    const bob = await state("u-bob");
    expect(bob.configs).toEqual([]);
    expect(bob.activeId).toBe("preset:quarter");
  });

  it("passes an org coin to the org owner when its steward leaves", async () => {
    as("u-owner");
    expect((await move.POST(req("POST", { orgId: world.orgId }), { params: Promise.resolve({ type: "coin", assetId: coinId }) })).status).toBe(200);
    expect((await state("u-admin")).configs).toEqual([expect.objectContaining({ id: coinId, role: "manage" })]);
    await require("@/lib/orgs/store").leaveOrg(world.orgId, "u-owner");
    expect((await state("u-boss")).configs).toEqual([expect.objectContaining({ id: coinId, role: "owner" })]);
  });

  it("deletes personal coins on account deletion, leaving org coins for the org", async () => {
    await shareWith({ type: "team", teamId: world.core }, "view");
    const orgCoin = (await create("u-owner", { name: "Org" })).body.config.id;
    as("u-owner");
    await move.POST(req("POST", { orgId: world.orgId }), { params: Promise.resolve({ type: "coin", assetId: orgCoin }) });
    docClient.put(T, { PK: "COINPREFS#u-owner", activeId: coinId });
    docClient.put(T, { PK: "COINFLIP#CONFIG#u-owner", configs: [] });

    await deleteAllCoinData("u-owner");
    expect(docClient.get(T, `COINCFG#${coinId}`)).toBeUndefined();
    expect(docClient.get(T, `COINCFG#${orgCoin}`)).toBeDefined();
    expect(docClient.get(T, "COINPREFS#u-owner")).toBeUndefined();
    expect(docClient.get(T, "COINFLIP#CONFIG#u-owner")).toBeUndefined();
    expect(docClient.items(ACCESS).map((g) => g.assetId)).toEqual([orgCoin]);
  });
});
