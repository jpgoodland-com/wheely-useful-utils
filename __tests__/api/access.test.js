/**
 * /api/access routes over the real access and org stores, with the
 * test-only "note" asset type.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access", Audit: "WheelApp_Audit" } };
});
let jar = {};
jest.mock("next/headers", () => ({
  cookies: jest.fn(async () => ({ get: (name) => (name in jar ? { value: jar[name] } : undefined) })),
}));

const { docClient } = require("@/lib/dynamodb");
const { createSession } = require("@/lib/sessions/store");
const { getNote, seedNote, seedOrgWorld } = require("@/__tests__/helpers/accessFixtures");
const one = require("@/app/api/access/[type]/[assetId]/route");
const principal = require("@/app/api/access/[type]/[assetId]/[principalKey]/route");
const move = require("@/app/api/access/[type]/[assetId]/move/route");
const shared = require("@/app/api/access/shared/route");

async function as(userId, { stale = false } = {}) {
  const { token, sid } = await createSession({ userId });
  jar = { session: token };
  if (stale) docClient.put("WheelApp_Users", { ...docClient.get("WheelApp_Users", `SESSION#${sid}`), authAt: Date.now() - 11 * 60 * 1000 });
}
const call = async (handler, method, params, body, url = "http://localhost:3000/x") => {
  const res = await handler[method](new Request(url, { method, headers: { "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), params ? { params: Promise.resolve(params) } : undefined);
  return { status: res.status, body: await res.json() };
};

let world;
beforeEach(async () => {
  docClient.reset();
  jar = {};
  jest.spyOn(console, "info").mockImplementation(() => {});
  world = await seedOrgWorld(docClient);
  seedNote(docClient, { title: "Plan" });
});
afterEach(() => jest.restoreAllMocks());

const p = { type: "note", assetId: "n-1" };

it("shares, lists, unshares and audits under the owner", async () => {
  await as("u-owner");
  const shared1 = await call(one, "PUT", p, { principal: { type: "user", identifier: "alice@corp.com" }, role: "edit" });
  expect(shared1.status).toBe(200);
  expect(shared1.body.users).toEqual([expect.objectContaining({ userId: "u-alice", role: "edit", email: "alice@corp.com" })]);
  const team = await call(one, "PUT", p, { principal: { type: "team", teamId: world.ops }, role: "view" });
  expect(team.body.teams).toEqual([{ teamId: world.ops, name: "Ops", role: "view" }]);
  expect((await call(principal, "DELETE", { ...p, principalKey: encodeURIComponent(`TEAM#${world.ops}`) })).body.teams).toEqual([]);
  const audit = docClient.items("WheelApp_Audit").filter((a) => a.action.startsWith("access."));
  expect(audit.map((a) => [a.action, a.scope])).toEqual([["access.shared", "user#u-owner"], ["access.shared", "user#u-owner"], ["access.unshared", "user#u-owner"]]);
});

it("hides emails from people who can't share, and lets them remove themselves", async () => {
  await as("u-owner");
  await call(one, "PUT", p, { principal: { type: "user", userId: "u-alice" }, role: "view" });
  await as("u-alice");
  const view = await call(one, "GET", p);
  expect(view.body).toMatchObject({ role: "view", canShare: false });
  expect(view.body.users[0].email).toBeUndefined();
  expect(view.body.owner.email).toBeUndefined();
  expect((await call(principal, "DELETE", { ...p, principalKey: "USER#u-alice" })).body).toEqual({ removed: true });
  expect((await call(one, "GET", p)).status).toBe(404);
});

it("is 404 for unknown types, bad ids and people without access", async () => {
  await as("u-bob");
  expect((await call(one, "GET", p)).status).toBe(404);
  expect((await call(one, "GET", { type: "rocket", assetId: "n-1" })).status).toBe(404);
  expect((await call(one, "GET", { type: "note", assetId: "../../etc" })).status).toBe(404);
  expect((await call(one, "PUT", p, { principal: { type: "user", userId: "u-bob" }, role: "edit" })).status).toBe(404);
  jar = {};
  expect((await call(one, "GET", p)).status).toBe(401);
});

it("moving needs a recent re-auth", async () => {
  await as("u-owner", { stale: true });
  expect((await call(move, "POST", p, { orgId: world.orgId })).body).toMatchObject({ reauthRequired: true });
  await as("u-owner");
  expect((await call(move, "POST", p, { orgId: 42 })).status).toBe(400);
  const moved = await call(move, "POST", p, { orgId: world.orgId });
  expect(moved.body.org).toMatchObject({ orgId: world.orgId, name: "Acme" });
  expect(docClient.items("WheelApp_Audit").find((a) => a.action === "access.moved").scope).toBe(`org#${world.orgId}`);
});

it("lists what's shared with me, by type", async () => {
  await as("u-owner");
  await call(one, "PUT", p, { principal: { type: "org", orgId: world.orgId }, role: "view" });
  await as("u-bob");
  expect((await call(shared, "GET", null, undefined, "http://localhost:3000/x?type=note")).body.items).toEqual([expect.objectContaining({ name: "Plan", role: "view" })]);
  expect((await call(shared, "GET", null, undefined, "http://localhost:3000/x?type=rocket")).body.items).toEqual([]);
  expect(getNote(docClient).orgAccess).toBe("view");
});

describe("errors", () => {
  it("maps conflicts, bad input and internal errors", async () => {
    await as("u-owner");
    expect((await call(one, "PUT", p, { principal: { type: "user", userId: "u-alice" }, role: "admin" })).status).toBe(400);
    expect((await call(one, "PUT", p, ["array"])).status).toBe(400);
    const other = await require("@/lib/orgs/store").createOrg("u-owner", { name: "Other", slug: "other" });
    await call(one, "PUT", p, { principal: { type: "team", teamId: world.core }, role: "view" });
    expect((await call(one, "PUT", p, { principal: { type: "org", orgId: other.orgId }, role: "view" })).status).toBe(409);
    jest.spyOn(console, "error").mockImplementation(() => {});
    docClient.beforeSend = () => { throw new Error("secret detail"); };
    expect(await call(one, "GET", p)).toEqual({ status: 500, body: { error: "Internal Error" } });
  });
});
