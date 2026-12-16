/**
 * Tenant isolation for organizations (security plan Part E: tenant
 * isolation, org privilege escalation).
 *
 * Every route under app/api/orgs/[orgId] is found on disk and called with
 * every method it exports by someone outside the org (including the owner
 * of a different org): each must answer 404 and change nothing.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Orgs: "WheelApp_Orgs", Audit: "WheelApp_Audit" } };
});
let jar = {};
jest.mock("next/headers", () => ({
  cookies: jest.fn(async () => ({ get: (name) => (name in jar ? { value: jar[name] } : undefined) })),
}));
jest.mock("@/lib/email", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));

const fs = require("fs");
const path = require("path");
const { docClient } = require("@/lib/dynamodb");
const { createSession } = require("@/lib/sessions/store");
const orgs = require("@/lib/orgs/store");
const { seedUser } = require("@/__tests__/helpers/users");

const ROOT = path.join(__dirname, "../../app/api/orgs/[orgId]");
const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];

function routes(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return routes(full);
    return e.name === "route.js" ? [full] : [];
  });
}

const endpoints = routes(ROOT).flatMap((file) => {
  const mod = require(file);
  const rel = path.relative(ROOT, path.dirname(file)) || ".";
  return METHODS.filter((m) => typeof mod[m] === "function").map((m) => [m, rel, mod[m]]);
});

let victimOrg;
let victimTeam;
let otherOrg;
const snapshot = () => JSON.stringify(docClient.items("WheelApp_Orgs").filter((i) => i.orgId === victimOrg));

beforeEach(async () => {
  docClient.reset();
  jest.spyOn(console, "info").mockImplementation(() => {});
  for (const name of ["victim", "member", "attacker"]) seedUser(docClient, { userId: `u-${name}`, username: name, email: `${name}@corp.com` });
  victimOrg = (await orgs.createOrg("u-victim", { name: "Victim", slug: "victim" })).orgId;
  const { token } = await orgs.createInvite(victimOrg, "u-victim", { kind: "link", role: "member", days: 7, maxUses: 5 });
  await orgs.acceptInvite(token, { userId: "u-member" });
  victimTeam = (await require("@/lib/orgs/teams").createTeam(victimOrg, "u-victim", { name: "Core" })).teamId;
  otherOrg = (await orgs.createOrg("u-attacker", { name: "Attacker", slug: "attacker" })).orgId;
});
afterEach(() => jest.restoreAllMocks());

it("covers every org route", () => {
  expect(endpoints.length).toBeGreaterThanOrEqual(22);
});

describe.each(endpoints)("%s /api/orgs/[orgId]/%s", (method, _rel, handler) => {
  const params = () => ({ params: Promise.resolve({ orgId: victimOrg, userId: "u-member", inviteId: "00000000-0000-4000-8000-000000000000", teamId: victimTeam }) });
  const body = () => JSON.stringify({ role: "admin", toUserId: "u-attacker", confirmName: "Victim", approve: true, name: "Pwned", email: "x@corp.com", userId: "u-attacker" });

  it("is 404 for someone outside the org (an owner elsewhere), and changes nothing", async () => {
    jar = { session: (await createSession({ userId: "u-attacker" }, { mfa: true })).token };
    const before = snapshot();
    const res = await handler(new Request("http://localhost:3000/x", { method, headers: { "content-type": "application/json" }, ...(method === "GET" ? {} : { body: body() }) }), params());
    expect(res.status).toBe(404);
    expect(snapshot()).toBe(before);
  });

  it("is 404 when another org's id is swapped in by its owner", async () => {
    jar = { session: (await createSession({ userId: "u-victim" })).token };
    const swapped = { params: Promise.resolve({ orgId: otherOrg, userId: "u-attacker", inviteId: "00000000-0000-4000-8000-000000000000", teamId: victimTeam }) };
    const res = await handler(new Request("http://localhost:3000/x", { method, headers: { "content-type": "application/json" }, ...(method === "GET" ? {} : { body: body() }) }), swapped);
    expect(res.status).toBe(404);
  });
});

describe("privilege escalation inside an org", () => {
  const call = async (file, method, params, body) => {
    const mod = require(`@/app/api/orgs/[orgId]/${file}/route`);
    return mod[method](new Request("http://localhost:3000/x", { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) }), { params: Promise.resolve({ orgId: victimOrg, ...params }) });
  };

  beforeEach(async () => {
    jar = { session: (await createSession({ userId: "u-member" })).token };
  });

  it("a member can't promote themselves, remove the owner, invite, or rename the org", async () => {
    expect((await call("members/[userId]", "PATCH", { userId: "u-member" }, { role: "admin" })).status).toBe(403);
    expect((await call("members/[userId]", "DELETE", { userId: "u-victim" })).status).toBe(403);
    expect((await call("invites", "POST", {}, { role: "member" })).status).toBe(403);
    const mod = require("@/app/api/orgs/[orgId]/route");
    expect((await mod.PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify({ name: "Pwned" }) }), { params: Promise.resolve({ orgId: victimOrg }) })).status).toBe(403);
    expect((await orgs.requireMember(victimOrg, "u-member")).member.role).toBe("member");
  });

  it("a member can't start, or accept a transfer meant for someone else", async () => {
    expect((await call("transfer", "POST", {}, { toUserId: "u-member" })).status).toBe(403);
    expect((await call("transfer/accept", "POST")).status).toBe(404);
    expect((await orgs.getOrgView(victimOrg, "u-victim")).org.ownerId).toBe("u-victim");
  });

  it("an invite can't be used to make yourself owner", async () => {
    const { normalizeInvite } = require("@/lib/orgs/validate");
    expect(() => normalizeInvite({ role: "owner" })).toThrow();
  });

  it("?include=details never leaks admin lists or emails to a plain member or outsider", async () => {
    // Seed every admin-only collection so the "plain member sees nothing"
    // assertions below can't pass just because the data doesn't exist.
    for (const name of ["requester", "third"]) seedUser(docClient, { userId: `u-${name}`, username: name, email: `${name}@corp.com` });
    const { token } = await orgs.createInvite(victimOrg, "u-victim", { kind: "link", role: "member", days: 7, maxUses: 5 });
    await orgs.acceptInvite(token, { userId: "u-third" });
    await orgs.updateOrgSettings(victimOrg, "u-victim", { joinPolicy: "request" });
    await orgs.requestToJoin("victim", "u-requester", "let me in");
    await orgs.startTransfer(victimOrg, "u-victim", "u-third");
    await require("@/lib/audit").recordAudit(null, { action: "org.updated", actorUserId: "u-victim", scope: `org#${victimOrg}` });

    const mod = require("@/app/api/orgs/[orgId]/route");
    const params = { params: Promise.resolve({ orgId: victimOrg }) };
    const details = async () => mod.GET(new Request("http://localhost:3000/x?include=details"), params);

    // The owner sees all of it, so the seeding is real.
    jar = { session: (await createSession({ userId: "u-victim" })).token };
    const ownerRes = await details();
    expect(ownerRes.status).toBe(200);
    const owner = await ownerRes.json();
    expect(owner.invites.length).toBeGreaterThan(0);
    expect(owner.requests.map((r) => r.userId)).toEqual(["u-requester"]);
    expect(owner.requests[0].email).toBe("requester@corp.com");
    expect(owner.audit.length).toBeGreaterThan(0);
    expect(owner.transfer).toMatchObject({ toUserId: "u-third" });
    expect(owner.members.every((m) => typeof m.email === "string")).toBe(true);

    // A plain member gets none of it.
    jar = { session: (await createSession({ userId: "u-member" })).token };
    const memberRes = await details();
    expect(memberRes.status).toBe(200);
    const body = await memberRes.json();
    expect(body.invites).toEqual([]);
    expect(body.requests).toEqual([]);
    expect(body.audit).toEqual([]);
    expect(body.transfer).toBeNull();
    expect(body.members.length).toBe(3);
    for (const m of body.members) expect(m.email).toBeUndefined();
    expect(JSON.stringify(body)).not.toMatch(/@corp\.com|let me in/);

    jar = { session: (await createSession({ userId: "u-attacker" }, { mfa: true })).token };
    const outsiderRes = await mod.GET(new Request("http://localhost:3000/x?include=details"), params);
    expect(outsiderRes.status).toBe(404);
  });
});
