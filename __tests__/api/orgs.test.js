/**
 * Organization routes, end to end over the real stores and sessions
 * (fakeDynamo); only the cookie jar and email sending are simulated.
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

const { docClient } = require("@/lib/dynamodb");
const { sendEmail } = require("@/lib/email");
const { createSession } = require("@/lib/sessions/store");
const { seedUser } = require("@/__tests__/helpers/users");

const R = {
  orgs: require("@/app/api/orgs/route"),
  org: require("@/app/api/orgs/[orgId]/route"),
  restore: require("@/app/api/orgs/[orgId]/restore/route"),
  members: require("@/app/api/orgs/[orgId]/members/route"),
  member: require("@/app/api/orgs/[orgId]/members/[userId]/route"),
  leave: require("@/app/api/orgs/[orgId]/leave/route"),
  invites: require("@/app/api/orgs/[orgId]/invites/route"),
  invite: require("@/app/api/orgs/[orgId]/invites/[inviteId]/route"),
  accept: require("@/app/api/orgs/invites/accept/route"),
  joinRequests: require("@/app/api/orgs/join-requests/route"),
  orgJoinRequests: require("@/app/api/orgs/[orgId]/join-requests/route"),
  decide: require("@/app/api/orgs/[orgId]/join-requests/[userId]/route"),
  transfer: require("@/app/api/orgs/[orgId]/transfer/route"),
  acceptTransfer: require("@/app/api/orgs/[orgId]/transfer/accept/route"),
  audit: require("@/app/api/orgs/[orgId]/audit/route"),
  review: require("@/app/api/orgs/deletion-review/route"),
};

const USERS = { alice: "user-alice", bob: "user-bob", carol: "user-carol", mallory: "user-mallory" };

async function as(name, { stale = false } = {}) {
  const { token } = await createSession({ userId: USERS[name] });
  jar = { session: token };
  if (stale) {
    const sid = require("@/lib/tokens").hashToken(token);
    docClient.put("WheelApp_Users", { ...docClient.get("WheelApp_Users", `SESSION#${sid}`), authAt: Date.now() - 11 * 60 * 1000 });
  }
}

const req = (method, body, url = "http://localhost:3000/x") =>
  new Request(url, { method, headers: { "content-type": "application/json", host: "localhost:3000" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
const p = (params) => ({ params: Promise.resolve(params) });
const call = async (handler, method, params, body, url) => {
  const res = await handler[method](req(method, body, url), params ? p(params) : undefined);
  return { status: res.status, body: await res.json() };
};

async function createAcme() {
  await as("alice");
  const { body } = await call(R.orgs, "POST", null, { name: "Acme" });
  return body.orgId;
}

async function joinWithLink(orgId, name, role = "member") {
  await as("alice");
  const { body } = await call(R.invites, "POST", { orgId }, { role, maxUses: 5 });
  const token = new URL(body.link).searchParams.get("token");
  await as(name);
  return call(R.accept, "POST", null, { token });
}

beforeEach(() => {
  docClient.reset();
  jar = {};
  jest.clearAllMocks();
  jest.spyOn(console, "info").mockImplementation(() => {});
  for (const [name, userId] of Object.entries(USERS)) seedUser(docClient, { userId, username: name, email: `${name}@corp.com`, firstName: name });
});
afterEach(() => jest.restoreAllMocks());

describe("create and read", () => {
  it("creates an org, lists it and records the audit event", async () => {
    await as("alice");
    const created = await call(R.orgs, "POST", null, { name: "Acme Corp" });
    expect(created).toMatchObject({ status: 201, body: { slug: "acme-corp" } });
    expect((await call(R.orgs, "GET")).body.orgs).toEqual([expect.objectContaining({ name: "Acme Corp", role: "owner" })]);
    expect(docClient.items("WheelApp_Audit").map((a) => [a.action, a.scope])).toContainEqual(["org.created", `org#${created.body.orgId}`]);
  });

  it("validates input and requires a session", async () => {
    await as("alice");
    expect((await call(R.orgs, "POST", null, { name: "<b>" })).status).toBe(400);
    expect((await call(R.orgs, "POST", null, ["array"])).status).toBe(400);
    jar = {};
    expect((await call(R.orgs, "GET")).status).toBe(401);
  });

  it("returns 404 to non-members and hides internal errors", async () => {
    const orgId = await createAcme();
    await as("mallory");
    expect((await call(R.org, "GET", { orgId })).status).toBe(404);
    await as("alice");
    docClient.beforeSend = () => { throw new Error("secret detail"); };
    jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await call(R.org, "GET", { orgId });
    expect(res).toEqual({ status: 500, body: { error: "Internal Error" } });
  });
});

describe("invites", () => {
  it("emails a single-use invite and lets the right account accept it", async () => {
    const orgId = await createAcme();
    const created = await call(R.invites, "POST", { orgId }, { email: "bob@corp.com", role: "member" });
    expect(created.status).toBe(201);
    expect(created.body.link).toBeUndefined();
    const email = sendEmail.mock.calls[0][0];
    expect(email).toMatchObject({ to: "bob@corp.com", subject: "You're invited to join Acme" });
    const token = email.text.match(/token=([0-9a-f]{64})/)[1];

    await as("mallory");
    expect((await call(R.accept, "POST", null, { token })).status).toBe(403);
    await as("bob");
    expect((await call(R.accept, "GET", null, undefined, `http://localhost:3000/x?token=${token}`)).body).toMatchObject({ orgName: "Acme", role: "member" });
    expect((await call(R.accept, "POST", null, { token })).body).toMatchObject({ orgId, role: "member" });
    expect((await call(R.members, "GET", { orgId })).body.members.map((m) => m.username)).toEqual(["alice", "bob"]);
  });

  it("escapes the org name in invite emails", async () => {
    await as("alice");
    const { body } = await call(R.orgs, "POST", null, { name: "Tom & Jerry's", slug: "tom-jerry" });
    await call(R.invites, "POST", { orgId: body.orgId }, { email: "bob@corp.com" });
    expect(sendEmail.mock.calls[0][0].html).toContain("Tom &amp; Jerry&#39;s");
  });

  it("join links work for anyone with the link, and admins can list and revoke invites", async () => {
    const orgId = await createAcme();
    expect((await joinWithLink(orgId, "bob")).status).toBe(200);
    await as("alice");
    const [invite] = (await call(R.invites, "GET", { orgId })).body.invites;
    expect(invite).toMatchObject({ kind: "link", uses: 1, maxUses: 5 });
    expect((await call(R.invite, "DELETE", { orgId, inviteId: invite.inviteId })).status).toBe(200);
    expect((await call(R.invites, "GET", { orgId })).body.invites).toEqual([]);
    await as("bob");
    expect((await call(R.invites, "GET", { orgId })).status).toBe(403);
  });
});

describe("roles, removal and leaving", () => {
  it("promoting to admin needs a recent re-auth", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice", { stale: true });
    const res = await call(R.member, "PATCH", { orgId, userId: USERS.bob }, { role: "admin" });
    expect(res).toMatchObject({ status: 401, body: { reauthRequired: true } });
    await as("alice");
    expect((await call(R.member, "PATCH", { orgId, userId: USERS.bob }, { role: "admin" })).body).toEqual({ userId: USERS.bob, role: "admin" });
  });

  it("removal is audited and takes effect immediately", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    expect((await call(R.member, "DELETE", { orgId, userId: USERS.bob })).status).toBe(200);
    await as("bob");
    expect((await call(R.org, "GET", { orgId })).status).toBe(404);
    expect(docClient.items("WheelApp_Audit").find((a) => a.action === "org.member_removed")).toMatchObject({ targetUserId: USERS.bob });
  });

  it("the owner gets 409 requiresTransfer when trying to leave", async () => {
    const orgId = await createAcme();
    expect(await call(R.leave, "POST", { orgId })).toMatchObject({ status: 409, body: { requiresTransfer: true } });
  });
});

describe("join requests", () => {
  it("requests are approved by admins", async () => {
    const orgId = await createAcme();
    await call(R.org, "PATCH", { orgId }, { joinPolicy: "request" });
    await as("carol");
    expect((await call(R.joinRequests, "POST", null, { slug: "acme", message: "hi" })).status).toBe(201);
    await as("alice");
    expect((await call(R.orgJoinRequests, "GET", { orgId })).body.requests).toEqual([expect.objectContaining({ userId: USERS.carol, message: "hi" })]);
    expect((await call(R.decide, "POST", { orgId, userId: USERS.carol }, { approve: "yes" })).status).toBe(400);
    expect((await call(R.decide, "POST", { orgId, userId: USERS.carol }, { approve: true })).body).toEqual({ approved: true });
  });
});

describe("ownership transfer", () => {
  it("needs re-auth from both sides and the recipient's acceptance", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice", { stale: true });
    expect((await call(R.transfer, "POST", { orgId }, { toUserId: USERS.bob })).status).toBe(401);
    await as("alice");
    expect((await call(R.transfer, "POST", { orgId }, { toUserId: USERS.bob })).status).toBe(201);
    await as("bob");
    expect((await call(R.org, "GET", { orgId })).body.transfer).toMatchObject({ toUserId: USERS.bob });
    await as("bob", { stale: true });
    expect((await call(R.acceptTransfer, "POST", { orgId })).status).toBe(401);
    await as("bob");
    expect((await call(R.acceptTransfer, "POST", { orgId })).status).toBe(200);
    expect((await call(R.org, "GET", { orgId })).body.role).toBe("owner");
  });
});

describe("delete and restore", () => {
  it("needs re-auth and the exact name, then the owner can restore", async () => {
    const orgId = await createAcme();
    await as("alice", { stale: true });
    expect((await call(R.org, "DELETE", { orgId }, { confirmName: "Acme" })).status).toBe(401);
    await as("alice");
    expect((await call(R.org, "DELETE", { orgId }, { confirmName: "acme" })).status).toBe(400);
    expect((await call(R.org, "DELETE", { orgId }, { confirmName: "Acme" })).body.purgeAfter).toBeDefined();
    expect((await call(R.orgs, "GET")).body.orgs[0].deletedAt).toBeDefined();
    expect((await call(R.restore, "POST", { orgId })).status).toBe(200);
  });
});

describe("audit log and deletion review", () => {
  it("org admins read the org's audit log; members can't", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    const { body } = await call(R.audit, "GET", { orgId });
    expect(body.records.map((r) => r.action)).toEqual(expect.arrayContaining(["org.created", "org.invite_created", "org.member_joined"]));
    expect(body.records[0].scope).toBeUndefined();
    await as("bob");
    expect((await call(R.audit, "GET", { orgId })).status).toBe(403);
  });

  it("reports which owned orgs need a decision", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    expect((await call(R.review, "GET")).body.needsDecision).toEqual([expect.objectContaining({ orgId, name: "Acme" })]);
  });
});

describe("purging deleted organizations (platform admins)", () => {
  const purge = require("@/app/api/admin/orgs/purge/route");

  it("purges only orgs past their restore window, and needs an MFA admin", async () => {
    const orgId = await createAcme();
    await call(R.org, "DELETE", { orgId }, { confirmName: "Acme" });
    expect((await call(purge, "POST")).status).toBe(403);

    docClient.put("WheelApp_Users", { ...docClient.get("WheelApp_Users", `USER#${USERS.carol}`), isAdmin: true });
    jar = { session: (await createSession({ userId: USERS.carol }, { mfa: true })).token };
    expect((await call(purge, "POST")).body).toEqual({ purged: 0 });

    const org = docClient.get("WheelApp_Orgs", `ORG#${orgId}`);
    docClient.put("WheelApp_Orgs", { ...org, purgeAfter: new Date(Date.now() - 1000).toISOString() });
    expect((await call(purge, "POST")).body).toEqual({ purged: 1 });
    expect(docClient.items("WheelApp_Orgs").filter((i) => i.orgId === orgId)).toEqual([]);
    expect(docClient.items("WheelApp_Audit").filter((a) => a.action === "admin.orgs_purged").map((a) => a.details.count).sort()).toEqual([0, 1]);
  });
});

describe("teams", () => {
  const T = {
    teams: require("@/app/api/orgs/[orgId]/teams/route"),
    team: require("@/app/api/orgs/[orgId]/teams/[teamId]/route"),
    members: require("@/app/api/orgs/[orgId]/teams/[teamId]/members/route"),
    member: require("@/app/api/orgs/[orgId]/teams/[teamId]/members/[userId]/route"),
  };

  it("admins create teams and add members; members see them; everything is audited", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    const created = await call(T.teams, "POST", { orgId }, { name: "Core" });
    expect(created.status).toBe(201);
    const teamId = created.body.team.teamId;
    expect((await call(T.members, "POST", { orgId, teamId }, { userId: USERS.bob, role: "lead" })).status).toBe(201);
    expect((await call(T.members, "POST", { orgId, teamId }, { userId: USERS.carol })).status).toBe(404);

    await as("bob");
    expect((await call(T.teams, "GET", { orgId })).body.teams).toEqual([expect.objectContaining({ name: "Core", myRole: "lead", memberCount: 1 })]);
    expect((await call(T.team, "GET", { orgId, teamId })).body).toMatchObject({ canManage: true, canEdit: false });
    expect((await call(T.team, "PATCH", { orgId, teamId }, { name: "Mine" })).status).toBe(403);

    await as("alice");
    expect((await call(T.member, "PATCH", { orgId, teamId, userId: USERS.bob }, { role: "member" })).body).toEqual({ userId: USERS.bob, role: "member" });
    expect((await call(T.member, "DELETE", { orgId, teamId, userId: USERS.bob })).status).toBe(200);
    expect((await call(T.team, "DELETE", { orgId, teamId })).status).toBe(200);
    const actions = docClient.items("WheelApp_Audit").map((a) => a.action);
    for (const a of ["org.team_created", "org.team_member_added", "org.team_role_changed", "org.team_member_removed", "org.team_deleted"]) expect(actions).toContain(a);
  });

  it("rejects bad input after checking access", async () => {
    const orgId = await createAcme();
    const { body } = await call(T.teams, "POST", { orgId }, { name: "Core" });
    expect((await call(T.teams, "POST", { orgId }, { name: "<b>" })).status).toBe(400);
    expect((await call(T.members, "POST", { orgId, teamId: body.team.teamId }, { userId: USERS.alice, role: "owner" })).status).toBe(400);
    expect((await call(T.members, "POST", { orgId, teamId: body.team.teamId }, { userId: 42 })).status).toBe(400);
  });
});

describe("directory", () => {
  const dir = require("@/app/api/orgs/[orgId]/directory/route");

  it("searches people and teams inside the caller's org only", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    await call(require("@/app/api/orgs/[orgId]/teams/route"), "POST", { orgId }, { name: "Bobsled" });
    const found = await call(dir, "GET", { orgId }, undefined, "http://localhost:3000/x?q=bob");
    expect(found.body.people).toEqual([expect.objectContaining({ username: "bob", email: "bob@corp.com" })]);
    expect(found.body.teams).toEqual([expect.objectContaining({ name: "Bobsled" })]);

    await as("bob");
    const asMember = await call(dir, "GET", { orgId }, undefined, "http://localhost:3000/x?q=ali");
    expect(asMember.body.people).toEqual([{ userId: USERS.alice, fullName: expect.any(String), username: "alice" }]);

    await as("carol");
    expect((await call(dir, "GET", { orgId }, undefined, "http://localhost:3000/x?q=a")).status).toBe(404);
  });
});

describe("bundled org details (?include=details)", () => {
  it("returns the full org view and lists to admins in one call, filtering expired items", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    await call(R.org, "PATCH", { orgId }, { joinPolicy: "request" });
    await call(require("@/app/api/orgs/[orgId]/teams/route"), "POST", { orgId }, { name: "Core" });
    await call(R.invites, "POST", { orgId }, { role: "member", maxUses: 5 });
    await call(R.transfer, "POST", { orgId }, { toUserId: USERS.bob });

    await as("carol");
    await call(R.joinRequests, "POST", null, { slug: "acme", message: "Let me in" });

    // Seed an expired invite and an expired join request to verify filtering.
    docClient.put("WheelApp_Orgs", {
      PK: "ORGINVITE#expired", orgId, inviteId: "exp-1", kind: "link", role: "member",
      uses: 0, maxUses: 5, createdBy: USERS.alice, createdAt: new Date(0).toISOString(), expiresAtMs: Date.now() - 1000,
    });
    docClient.put("WheelApp_Orgs", {
      PK: `ORGJOINREQ#${orgId}#expired-user`, orgId, userId: "expired-user", message: "old",
      createdAt: new Date(0).toISOString(), expiresAtMs: Date.now() - 1000,
    });

    await as("alice");
    const details = await call(R.org, "GET", { orgId }, undefined, "http://localhost:3000/x?include=details");
    expect(details.status).toBe(200);
    expect(details.body.org.name).toBe("Acme");
    expect(details.body.role).toBe("owner");
    expect(details.body.transfer).toMatchObject({ toUserId: USERS.bob, fromUserId: USERS.alice });
    expect(details.body.members).toHaveLength(2);
    expect(details.body.members.find((m) => m.userId === USERS.bob).email).toBe("bob@corp.com");
    expect(details.body.teams).toEqual([expect.objectContaining({ name: "Core" })]);
    expect(details.body.invites.every((i) => i.inviteId !== "exp-1")).toBe(true);
    expect(details.body.invites.length).toBeGreaterThanOrEqual(1);
    expect(details.body.requests).toEqual([expect.objectContaining({ userId: USERS.carol, message: "Let me in" })]);
    expect(details.body.audit.length).toBeGreaterThanOrEqual(1);
    expect(details.body.audit[0].scope).toBeUndefined();
  });

  it("hides admin-only lists and member emails from plain members, and rejects outsiders", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    await call(R.org, "PATCH", { orgId }, { joinPolicy: "request" });
    await call(R.invites, "POST", { orgId }, { role: "member", maxUses: 5 });
    await as("carol");
    await call(R.joinRequests, "POST", null, { slug: "acme", message: "hi" });

    await as("bob");
    const asMember = await call(R.org, "GET", { orgId }, undefined, "http://localhost:3000/x?include=details");
    expect(asMember.status).toBe(200);
    expect(asMember.body.role).toBe("member");
    expect(asMember.body.members).toHaveLength(2);
    for (const m of asMember.body.members) expect(m.email).toBeUndefined();
    expect(asMember.body.invites).toEqual([]);
    expect(asMember.body.requests).toEqual([]);
    expect(asMember.body.audit).toEqual([]);

    await as("mallory");
    expect((await call(R.org, "GET", { orgId }, undefined, "http://localhost:3000/x?include=details")).status).toBe(404);
  });

  it("returns empty lists for a soft-deleted org to its owner and 404 to other members", async () => {
    const orgId = await createAcme();
    await joinWithLink(orgId, "bob");
    await as("alice");
    await call(R.org, "DELETE", { orgId }, { confirmName: "Acme" });

    const ownerView = await call(R.org, "GET", { orgId }, undefined, "http://localhost:3000/x?include=details");
    expect(ownerView.status).toBe(200);
    expect(ownerView.body.org.deletedAt).toBeTruthy();
    expect(ownerView.body).toMatchObject({ transfer: null, members: [], teams: [], invites: [], requests: [], audit: [] });

    await as("bob");
    expect((await call(R.org, "GET", { orgId }, undefined, "http://localhost:3000/x?include=details")).status).toBe(404);
  });
});
