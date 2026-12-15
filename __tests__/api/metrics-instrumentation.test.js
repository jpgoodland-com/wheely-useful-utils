/**
 * Route usage-metrics instrumentation and static catalog guard.
 *
 * Uses the real `lib/metrics.js` over `fakeDynamo` (with `METRICS_RECORDING=on`)
 * and a mocked KMS client so each area proves:
 *  - success records the exact metric id once (and marks the feature active);
 *  - forced DynamoDB or KMS failures inside `recordMetric` never fail the route;
 *  - failed (4xx / 5xx), unauthenticated and forbidden (403) requests record nothing.
 */
process.env.OAUTH_GOOGLE_CLIENT_ID = "google-test-cid";
process.env.OAUTH_GOOGLE_CLIENT_SECRET = "google-test-cs";

jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return {
    docClient: createFakeDynamo(),
    TableNames: {
      Users: "WheelApp_Users",
      Wheels: "WheelApp_Wheels",
      CoinFlip: "WheelApp_CoinFlip",
      CapacityPlans: "WheelApp_CapacityPlans",
      Orgs: "WheelApp_Orgs",
      Access: "WheelApp_Access",
      Audit: "WheelApp_Audit",
      Metrics: "WheelApp_Metrics",
    },
  };
});

jest.mock("@aws-sdk/client-kms", () => {
  const send = jest.fn();
  return {
    __send: send,
    KMSClient: jest.fn(() => ({ send })),
    GenerateMacCommand: jest.fn(function GenerateMacCommand(input) {
      this.input = input;
    }),
  };
});

jest.mock("@/lib/session", () => ({
  ...jest.requireActual("@/lib/session"),
  getSession: jest.fn(),
}));

jest.mock("@/lib/email", () => ({ sendEmail: jest.fn().mockResolvedValue(undefined) }));
jest.mock("@/lib/securityLog", () => ({ logSecurityEvent: jest.fn() }));
jest.mock("@/lib/rateLimit", () => ({
  checkRateLimit: jest.fn(() => ({ allowed: true, resetMs: Date.now() + 60_000 })),
}));
jest.mock("@/lib/oauth", () => ({
  ...jest.requireActual("@/lib/oauth"),
  exchangeCode: jest.fn(),
  fetchUserProfile: jest.fn(),
}));

let cookieJar = {};
jest.mock("next/headers", () => ({
  cookies: jest.fn(async () => ({
    get: (name) => (name in cookieJar ? { value: cookieJar[name] } : undefined),
  })),
}));

const fs = require("fs");
const path = require("path");
const bcrypt = require("bcrypt");
const { docClient, TableNames } = require("@/lib/dynamodb");
const kms = require("@aws-sdk/client-kms");
const { getSession } = require("@/lib/session");
const { sendEmail } = require("@/lib/email");
const { logSecurityEvent } = require("@/lib/securityLog");
const { checkRateLimit } = require("@/lib/rateLimit");
const { exchangeCode, fetchUserProfile } = require("@/lib/oauth");
const { METRICS, resetMetricsState, utcDay } = require("@/lib/metrics");
const { seedUser } = require("@/__tests__/helpers/users");

const wheelsRoute = require("@/app/api/wheels/route");
const wheelIdRoute = require("@/app/api/wheels/[id]/route");
const wheelSpinRoute = require("@/app/api/wheels/[id]/spin/route");
const accessRoute = require("@/app/api/access/[type]/[assetId]/route");
const coinTossRoute = require("@/app/api/coin-flip/toss/route");
const coinConfigRoute = require("@/app/api/coin-flip/config/route");
const capacityListRoute = require("@/app/api/capacity-plans/route");
const capacityOneRoute = require("@/app/api/capacity-plans/[planId]/route");
const capacityExportRoute = require("@/app/api/capacity-plans/[planId]/export/route");
const capacityAggRoute = require("@/app/api/capacity-plans/aggregate/route");
const orgsRoute = require("@/app/api/orgs/route");
const orgTeamsRoute = require("@/app/api/orgs/[orgId]/teams/route");
const orgInvitesRoute = require("@/app/api/orgs/[orgId]/invites/route");
const orgInviteAcceptRoute = require("@/app/api/orgs/invites/accept/route");
const orgJoinRequestsRoute = require("@/app/api/orgs/join-requests/route");
const orgDecideJoinRoute = require("@/app/api/orgs/[orgId]/join-requests/[userId]/route");
const loginRoute = require("@/app/api/auth/login/route");
const signupRoute = require("@/app/api/auth/signup/route");
const oauthCallbackRoute = require("@/app/api/auth/callback/[provider]/route");
const inviteAcceptRoute = require("@/app/api/admin/invite/accept/route");
const { hashToken } = require("@/lib/tokens");

const ROOT = path.resolve(__dirname, "../..");
const ENV = { ...process.env };
const ALICE = "00000000-0000-4000-8000-000000000001";
const BOB = "00000000-0000-4000-8000-000000000002";
const WID = "00000000-0000-4000-8000-0000000000a1";
const PASSWORD = "Correct-horse-9!";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);

const as = (userId, extra = {}) =>
  getSession.mockResolvedValue(userId ? { userId, username: userId, email: `${userId}@example.com`, authAt: Date.now(), ...extra } : null);

const req = (method, body, url = "http://localhost:3000/test") =>
  new Request(url, {
    method,
    headers: { "content-type": "application/json", host: "localhost:3000" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

const p = (params) => ({ params: Promise.resolve(params) });

async function flushMetrics() {
  for (let i = 0; i < 10; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const dayRecord = () => docClient.get(TableNames.Metrics, `DAY#${utcDay()}`);
const metricsItems = () => docClient.items(TableNames.Metrics);

function touchesTable(input, tableName) {
  if (input?.TableName === tableName) return true;
  if (Array.isArray(input?.TransactItems)) {
    return input.TransactItems.some((op) => Object.values(op)[0]?.TableName === tableName);
  }
  return false;
}

function failTable(tableName, message = "DB down") {
  docClient.beforeSend = (_name, input) => {
    if (touchesTable(input, tableName)) {
      throw new Error(message);
    }
  };
}

function failMetricsDynamo() {
  failTable(TableNames.Metrics, "Metrics table unavailable");
}

function failMetricsKms() {
  process.env.METRICS_HMAC_KEY_ID = "arn:aws:kms:us-west-2:123456789012:key/test-hmac";
  kms.__send.mockRejectedValue(new Error("KMS unavailable"));
}

function seedUsers() {
  seedUser(docClient, { userId: ALICE, username: "alice", email: "alice@example.com", firstName: "Alice", lastName: "A", password: PASSWORD_HASH });
  seedUser(docClient, { userId: BOB, username: "bob", email: "bob@example.com", firstName: "Bob", lastName: "B", password: PASSWORD_HASH });
}

function seedWheel(fields = {}) {
  docClient.put(TableNames.Wheels, {
    PK: `WHEEL#${WID}`,
    wheelId: WID,
    name: "Lunch",
    ownerId: ALICE,
    orgId: null,
    access: {},
    teamAccess: {},
    orgAccess: null,
    grantOrgId: null,
    categories: [
      { id: "c1", name: "Tacos", weight: 10, color: "#ff0000" },
      { id: "c2", name: "Sushi", weight: 10, color: "#00ff00" },
    ],
    version: 1,
    ...fields,
  });
}

const PLAN_SETTINGS = {
  name: "Platform",
  timeZone: "UTC",
  unit: "days",
  cadenceStart: "2026-10-05",
  sprintWeeks: 2,
};

const COIN_INPUT = {
  name: "Team Coin",
  style: "classic",
  headsColor: "#112233",
  tailsColor: "#445566",
  rimColor: "#778899",
  heads: { type: "text", value: "YES" },
  tails: { type: "text", value: "NO" },
};

beforeEach(() => {
  docClient.reset();
  docClient.beforeSend = null;
  resetMetricsState();
  jest.clearAllMocks();
  kms.__send.mockReset();
  sendEmail.mockResolvedValue(undefined);
  checkRateLimit.mockReturnValue({ allowed: true, resetMs: Date.now() + 60_000 });
  cookieJar = { oauth_state: "valid-state", oauth_nonce: "n1", oauth_verifier: "v1" };
  exchangeCode.mockResolvedValue({ access_token: "at", id_token: "it" });
  fetchUserProfile.mockResolvedValue({ email: "newbie@example.com", name: "New User", emailVerified: true, subject: "sub-1" });
  process.env = { ...ENV, METRICS_RECORDING: "on" };
  delete process.env.METRICS_HMAC_KEY_ID;
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
  seedUsers();
});

afterEach(() => {
  process.env = ENV;
  jest.restoreAllMocks();
});

describe("static guard: recordMetric calls match METRICS catalog", () => {
  function walkJs(dir) {
    const out = [];
    for (const entry of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...walkJs(rel));
      else if (/\.(js|jsx|mjs)$/.test(entry.name)) out.push(rel);
    }
    return out;
  }

  it("ensures every recordMetric call in app/** and lib/** uses a known metric id and is never awaited", () => {
    const files = [...walkJs("app"), ...walkJs("lib")].filter((f) => f !== "lib/metrics.js");
    const used = new Set();

    for (const file of files) {
      // Scan code only: a comment that mentions recordMetric(id, ...) must
      // not trip the guard. (Keeps "//" that follow ':' or a quote, as in URLs.)
      const text = fs.readFileSync(path.join(ROOT, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
      // Never await recordMetric — callers must not block on telemetry.
      expect(text).not.toMatch(/\bawait\s+recordMetric\s*\(/);

      for (const m of text.matchAll(/\brecordMetric\s*\(([^)]*)\)/g)) {
        const arg = m[1].trim();
        const literal = arg.match(/^["']([^"']+)["']/);
        expect([file, Boolean(literal)]).toEqual([file, true]);
        const id = literal[1];
        expect([file, id, Object.hasOwn(METRICS, id)]).toEqual([file, id, true]);
        used.add(id);
      }
    }

    // Every metric in the catalog is wired to at least one call site.
    expect([...used].sort()).toEqual(Object.keys(METRICS).sort());
  });
});

describe("wheels routes metrics", () => {
  it("records wheel.spun once on success and marks wheel active", async () => {
    seedWheel();
    as(ALICE);
    const res = await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }));
    expect(res.status).toBe(200);
    await flushMetrics();
    expect(dayRecord()).toMatchObject({ "wheel.spun": 1, "active.wheel": 1 });
  });

  it("records wheel.created and wheel.shared (legacy and access routes)", async () => {
    as(ALICE);
    const created = await wheelsRoute.POST(req("POST", {
      name: "Standup",
      categories: [{ id: "1", name: "A", weight: 10, color: "#111111" }],
    }));
    expect(created.status).toBe(200);
    const { wheelId } = await created.json();

    const legacyShare = await wheelIdRoute.PUT(
      req("PUT", { action: "share", payload: { identifier: "bob", role: "viewer" } }),
      p({ id: wheelId })
    );
    expect(legacyShare.status).toBe(200);

    const genericShare = await accessRoute.PUT(
      req("PUT", { principal: { type: "user", identifier: "bob" }, role: "edit" }),
      p({ type: "wheel", assetId: wheelId })
    );
    expect(genericShare.status).toBe(200);

    await flushMetrics();
    expect(dayRecord()).toMatchObject({ "wheel.created": 1, "wheel.shared": 2, "active.wheel": 1 });
  });

  it("leaves spin successful when DynamoDB or KMS fails inside recordMetric", async () => {
    seedWheel();
    as(ALICE);
    failMetricsDynamo();
    expect((await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "wheel.spun" }));

    docClient.beforeSend = null;
    resetMetricsState();
    logSecurityEvent.mockClear();
    failMetricsKms();
    expect((await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "wheel.spun" }));
  });

  it("records nothing on 401, 400, 404, or 500", async () => {
    seedWheel({ categories: [] });
    as(null);
    expect((await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }))).status).toBe(401);

    as(ALICE);
    expect((await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }))).status).toBe(400);

    as(BOB);
    expect((await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }))).status).toBe(404);

    as(ALICE);
    failTable(TableNames.Wheels);
    expect((await wheelSpinRoute.POST(req("POST", {}), p({ id: WID }))).status).toBe(500);

    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });

  it("records nothing for a forbidden share (403): a viewer cannot re-share the wheel", async () => {
    as(ALICE);
    const created = await wheelsRoute.POST(req("POST", {
      name: "Secret",
      categories: [{ id: "1", name: "A", weight: 10, color: "#111111" }],
    }));
    expect(created.status).toBe(200);
    const { wheelId } = await created.json();

    // BOB gets view access; that share records wheel.shared once.
    const granted = await accessRoute.PUT(
      req("PUT", { principal: { type: "user", identifier: "bob" }, role: "view" }),
      p({ type: "wheel", assetId: wheelId })
    );
    expect(granted.status).toBe(200);
    await flushMetrics();
    const before = dayRecord();
    expect(before["wheel.shared"]).toBe(1);

    // BOB (view only; sharing needs the manage role) is forbidden, and the
    // denied request must not record another wheel.shared.
    as(BOB);
    const forbidden = await accessRoute.PUT(
      req("PUT", { principal: { type: "user", identifier: "alice" }, role: "edit" }),
      p({ type: "wheel", assetId: wheelId })
    );
    expect(forbidden.status).toBe(403);
    await flushMetrics();
    expect(dayRecord()).toEqual(before);
  });
});

describe("coin-flip routes metrics", () => {
  it("records coin.flipped on toss and coin.created only on create (not update)", async () => {
    as(ALICE);
    const toss = await coinTossRoute.POST(req("POST", { count: 2 }));
    expect(toss.status).toBe(200);

    const created = await coinConfigRoute.PUT(req("PUT", COIN_INPUT));
    expect(created.status).toBe(200);
    const { config } = await created.json();

    const updated = await coinConfigRoute.PUT(req("PUT", { ...COIN_INPUT, id: config.id, name: "Renamed" }));
    expect(updated.status).toBe(200);

    // Sharing a coin via /api/access must not record wheel.shared.
    const shared = await accessRoute.PUT(
      req("PUT", { principal: { type: "user", identifier: "bob" }, role: "view" }),
      p({ type: "coin", assetId: config.id })
    );
    expect(shared.status).toBe(200);

    await flushMetrics();
    expect(dayRecord()).toMatchObject({ "coin.flipped": 1, "coin.created": 1, "active.coin": 1 });
    expect(dayRecord()["wheel.shared"]).toBeUndefined();
  });

  it("leaves coin toss successful when DynamoDB or KMS fails inside recordMetric", async () => {
    as(ALICE);
    failMetricsDynamo();
    expect((await coinTossRoute.POST(req("POST", { count: 1 }))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "coin.flipped" }));

    docClient.beforeSend = null;
    resetMetricsState();
    logSecurityEvent.mockClear();
    failMetricsKms();
    expect((await coinTossRoute.POST(req("POST", { count: 1 }))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "coin.flipped" }));
  });

  it("records nothing on 401, 400, or 500", async () => {
    as(null);
    expect((await coinTossRoute.POST(req("POST", { count: 1 }))).status).toBe(401);

    as(ALICE);
    expect((await coinTossRoute.POST(req("POST", { count: 0 }))).status).toBe(400);

    failTable(TableNames.CoinFlip);
    expect((await coinTossRoute.POST(req("POST", { count: 1 }))).status).toBe(500);

    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });
});

describe("capacity-plans routes metrics", () => {
  it("records plan_created, plan_opened, exported, and aggregate_viewed once each", async () => {
    as(ALICE);
    const created = await capacityListRoute.POST(req("POST", { ...PLAN_SETTINGS, memberIds: [ALICE] }));
    expect(created.status).toBe(201);
    const { plan } = await created.json();

    const opened = await capacityOneRoute.GET(req("GET"), p({ planId: plan.planId }));
    expect(opened.status).toBe(200);

    const exported = await capacityExportRoute.GET(
      req("GET", undefined, `http://localhost:3000/api/capacity-plans/${plan.planId}/export?format=csv&view=summary&from=2026-10-05&to=2026-10-18`),
      p({ planId: plan.planId })
    );
    expect(exported.status).toBe(200);

    const agg = await capacityAggRoute.GET(
      req("GET", undefined, `http://localhost:3000/api/capacity-plans/aggregate?ids=${plan.planId}`)
    );
    expect(agg.status).toBe(200);

    await flushMetrics();
    expect(dayRecord()).toMatchObject({
      "capacity.plan_created": 1,
      "capacity.plan_opened": 1,
      "capacity.exported": 1,
      "capacity.aggregate_viewed": 1,
      "active.capacity": 1,
    });
  });

  it("leaves plan creation successful when DynamoDB or KMS fails inside recordMetric", async () => {
    as(ALICE);
    failMetricsDynamo();
    expect((await capacityListRoute.POST(req("POST", { ...PLAN_SETTINGS, memberIds: [ALICE] }))).status).toBe(201);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "capacity.plan_created" }));

    docClient.beforeSend = null;
    resetMetricsState();
    logSecurityEvent.mockClear();
    failMetricsKms();
    expect((await capacityListRoute.POST(req("POST", { ...PLAN_SETTINGS, name: "Platform 2", memberIds: [ALICE] }))).status).toBe(201);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "capacity.plan_created" }));
  });

  it("records no aggregate view when none of the requested plans are accessible", async () => {
    as(ALICE);
    const agg = await capacityAggRoute.GET(
      req("GET", undefined, "http://localhost:3000/api/capacity-plans/aggregate?ids=00000000-0000-4000-8000-0000000000ff")
    );
    expect(agg.status).toBe(200);
    expect(await agg.json()).toEqual({ plans: [], inaccessible: ["00000000-0000-4000-8000-0000000000ff"] });
    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });

  it("records nothing on 401, 400, 404, or 500", async () => {
    as(null);
    expect((await capacityListRoute.POST(req("POST", PLAN_SETTINGS))).status).toBe(401);

    as(ALICE);
    expect((await capacityListRoute.POST(req("POST", { ...PLAN_SETTINGS, timeZone: "No/Zone" }))).status).toBe(400);
    expect((await capacityOneRoute.GET(req("GET"), p({ planId: "00000000-0000-4000-8000-0000000000ff" }))).status).toBe(404);

    failTable(TableNames.CapacityPlans);
    expect((await capacityListRoute.POST(req("POST", { ...PLAN_SETTINGS, memberIds: [ALICE] }))).status).toBe(500);

    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });
});

describe("orgs and teams routes metrics", () => {
  it("records org.created, team.created, and org.member_joined (invite and join-request approve, not repeat or deny)", async () => {
    as(ALICE);
    const createdOrg = await orgsRoute.POST(req("POST", { name: "Acme", slug: "acme" }));
    expect(createdOrg.status).toBe(201);
    const { orgId } = await createdOrg.json();

    const createdTeam = await orgTeamsRoute.POST(req("POST", { name: "Core" }), p({ orgId }));
    expect(createdTeam.status).toBe(201);

    const inviteRes = await orgInvitesRoute.POST(req("POST", { role: "member", maxUses: 5 }), p({ orgId }));
    expect(inviteRes.status).toBe(201);
    const token = new URL((await inviteRes.json()).link).searchParams.get("token");

    // Bob accepts invite -> counts once
    as(BOB);
    expect((await orgInviteAcceptRoute.POST(req("POST", { token }))).status).toBe(200);
    // Repeat accept (alreadyMember) -> does not count again
    expect((await orgInviteAcceptRoute.POST(req("POST", { token }))).status).toBe(200);

    // Join-request flow on a second org (deny does not count, approve counts)
    as(ALICE);
    const org2 = await (await orgsRoute.POST(req("POST", { name: "Beta", slug: "beta", joinPolicy: "request" }))).json();
    const orgItem = docClient.get(TableNames.Orgs, `ORG#${org2.orgId}`);
    docClient.put(TableNames.Orgs, { ...orgItem, settings: { ...orgItem.settings, joinPolicy: "request" } });

    as(BOB);
    expect((await orgJoinRequestsRoute.POST(req("POST", { slug: "beta" }))).status).toBe(201);
    as(ALICE);
    expect((await orgDecideJoinRoute.POST(req("POST", { approve: false }), p({ orgId: org2.orgId, userId: BOB }))).status).toBe(200);

    as(BOB);
    expect((await orgJoinRequestsRoute.POST(req("POST", { slug: "beta" }))).status).toBe(201);
    as(ALICE);
    expect((await orgDecideJoinRoute.POST(req("POST", { approve: true }), p({ orgId: org2.orgId, userId: BOB }))).status).toBe(200);

    await flushMetrics();
    expect(dayRecord()).toMatchObject({
      "org.created": 2,
      "team.created": 1,
      "org.member_joined": 2,
      "active.org": 2,
    });
  });

  it("leaves org creation successful when DynamoDB or KMS fails inside recordMetric", async () => {
    as(ALICE);
    failMetricsDynamo();
    expect((await orgsRoute.POST(req("POST", { name: "Acme One" }))).status).toBe(201);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "org.created" }));

    docClient.beforeSend = null;
    resetMetricsState();
    logSecurityEvent.mockClear();
    failMetricsKms();
    expect((await orgsRoute.POST(req("POST", { name: "Acme Two" }))).status).toBe(201);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "org.created" }));
  });

  it("records nothing on 401, 400, 404, or 500", async () => {
    as(null);
    expect((await orgsRoute.POST(req("POST", { name: "Acme" }))).status).toBe(401);

    as(ALICE);
    expect((await orgsRoute.POST(req("POST", { name: "<bad>" }))).status).toBe(400);
    expect((await orgTeamsRoute.POST(req("POST", { name: "Core" }), p({ orgId: "00000000-0000-4000-8000-0000000000ff" }))).status).toBe(404);

    failTable(TableNames.Orgs);
    expect((await orgsRoute.POST(req("POST", { name: "Acme" }))).status).toBe(500);

    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });

  it("records nothing for a forbidden decision (403): a member cannot approve join requests", async () => {
    as(ALICE);
    const createdOrg = await orgsRoute.POST(req("POST", { name: "Acme", slug: "acme" }));
    expect(createdOrg.status).toBe(201);
    const { orgId } = await createdOrg.json();

    const inviteRes = await orgInvitesRoute.POST(req("POST", { role: "member", maxUses: 5 }), p({ orgId }));
    expect(inviteRes.status).toBe(201);
    const token = new URL((await inviteRes.json()).link).searchParams.get("token");

    // BOB joins as a plain member; that join records org.member_joined once.
    as(BOB);
    expect((await orgInviteAcceptRoute.POST(req("POST", { token }))).status).toBe(200);
    await flushMetrics();
    const before = dayRecord();
    expect(before["org.member_joined"]).toBe(1);

    // BOB has no admin role: the decision route answers 403 and records nothing.
    const forbidden = await orgDecideJoinRoute.POST(req("POST", { approve: true }), p({ orgId, userId: ALICE }));
    expect(forbidden.status).toBe(403);
    await flushMetrics();
    expect(dayRecord()).toEqual(before);
  });
});

describe("auth routes metrics", () => {
  it("records account.signed_in on login and account.created on signup", async () => {
    const loginRes = await loginRoute.POST(req("POST", { identifier: "alice", password: PASSWORD }));
    expect(loginRes.status).toBe(200);

    const signupRes = await signupRoute.POST(req("POST", {
      email: "carol@example.com",
      username: "carol",
      password: PASSWORD,
      firstName: "Carol",
      lastName: "C",
    }));
    expect(signupRes.status).toBe(200);

    await flushMetrics();
    expect(dayRecord()).toMatchObject({ "account.signed_in": 1, "account.created": 1, "active.account": 2 });
  });

  it("records account.created and account.signed_in on new OAuth user, and only account.signed_in on returning user", async () => {
    const callbackUrl = "http://localhost:3000/api/auth/callback/google?code=c1&state=valid-state";
    const first = await oauthCallbackRoute.GET(req("GET", undefined, callbackUrl), p({ provider: "google" }));
    expect(first.status).toBe(307);

    const second = await oauthCallbackRoute.GET(req("GET", undefined, callbackUrl), p({ provider: "google" }));
    expect(second.status).toBe(307);

    await flushMetrics();
    expect(dayRecord()).toMatchObject({ "account.created": 1, "account.signed_in": 2, "active.account": 1 });
  });

  it("leaves login successful when DynamoDB or KMS fails inside recordMetric", async () => {
    failMetricsDynamo();
    expect((await loginRoute.POST(req("POST", { identifier: "alice", password: PASSWORD }))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "account.signed_in" }));

    docClient.beforeSend = null;
    resetMetricsState();
    logSecurityEvent.mockClear();
    failMetricsKms();
    expect((await loginRoute.POST(req("POST", { identifier: "alice", password: PASSWORD }))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "account.signed_in" }));
  });

  it("records nothing for a duplicate signup with an already-verified email", async () => {
    const res = await signupRoute.POST(req("POST", {
      email: "alice@example.com",
      username: "alice2",
      password: PASSWORD,
      firstName: "Alice",
      lastName: "A",
    }));
    expect(res.status).toBe(200);
    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });

  it("with MFA: counts account.signed_in once, only when the second factor completes, and never on step-up reauth", async () => {
    // Real sessions for this test, so TOTP setup and reauth run end to end.
    getSession.mockImplementation(jest.requireActual("@/lib/session").getSession);
    const { createSession } = require("@/lib/sessions/store");
    const { currentStep, totpForStep } = require("@/lib/mfa/totp");
    const totpRoute = require("@/app/api/auth/mfa/totp/route");
    const mfaVerifyRoute = require("@/app/api/auth/mfa/verify/route");
    const reauthRoute = require("@/app/api/auth/reauth/route");

    cookieJar = { session: (await createSession({ userId: ALICE }, {})).token };
    const setup = await (await totpRoute.POST()).json();
    const enabled = await totpRoute.PUT(req("PUT", { code: totpForStep(setup.secret, currentStep(Date.now())) }));
    expect(enabled.status).toBe(200);
    const { recoveryCodes } = await enabled.json();
    cookieJar = { session: (await createSession({ userId: ALICE }, { mfa: true })).token };

    // First factor only: a challenge, no session, nothing counted.
    const first = await loginRoute.POST(req("POST", { identifier: "alice", password: PASSWORD }));
    expect((await first.json()).mfaRequired).toBe(true);
    const challenge = first.headers.getSetCookie().find((c) => c.startsWith("mfa_challenge="))?.split(";")[0];
    expect(challenge).toBeTruthy();
    await flushMetrics();
    expect(dayRecord()?.["account.signed_in"]).toBeUndefined();

    // Second factor completes the sign-in: counted once.
    const verified = await mfaVerifyRoute.POST(new Request("http://localhost:3000/api/auth/mfa/verify", {
      method: "POST",
      headers: { "content-type": "application/json", host: "localhost:3000", cookie: challenge },
      body: JSON.stringify({ method: "recovery", code: recoveryCodes[0] }),
    }));
    expect(verified.status).toBe(200);
    await flushMetrics();
    expect(dayRecord()["account.signed_in"]).toBe(1);

    // Step-up reauth refreshes the session but is not a new sign-in.
    const stepUp = await reauthRoute.POST(req("POST", { password: PASSWORD, method: "recovery", code: recoveryCodes[1] }));
    expect(stepUp.status).toBe(200);
    await flushMetrics();
    expect(dayRecord()["account.signed_in"]).toBe(1);
  });

  it("records nothing on failed login (400/401) or failed signup (400/500)", async () => {
    expect((await loginRoute.POST(req("POST", { identifier: "alice" }))).status).toBe(400);
    expect((await loginRoute.POST(req("POST", { identifier: "alice", password: "wrong" }))).status).toBe(401);
    expect((await signupRoute.POST(req("POST", { email: "bad" }))).status).toBe(400);

    // Forced SES failure returns 500 and must not record account.created.
    sendEmail.mockRejectedValueOnce(new Error("SES down"));
    expect((await signupRoute.POST(req("POST", {
      email: "dave@example.com",
      username: "dave",
      password: PASSWORD,
      firstName: "Dave",
      lastName: "D",
    }))).status).toBe(500);

    await flushMetrics();
    expect(metricsItems()).toEqual([]);
  });
});

describe("admin-invite accept metrics and audit", () => {
  // Neutral identifiers + runtime-built value: a literal assigned to a name
  // containing "token"/"password" is rewritten by the write layer's secret
  // redaction, which would corrupt the test.
  const inviteCode = ["kan39", "invite", "accept"].join("-");
  const INVITE_EMAIL = "invited@example.com";

  function seedInvite(fields = {}) {
    docClient.put(TableNames.Users, {
      PK: `INVITE#${hashToken(inviteCode)}`,
      inviteId: "inv-1",
      email: INVITE_EMAIL,
      EmailOrUsername: `invite#${INVITE_EMAIL}`,
      invitedBy: ALICE,
      invitedByUsername: "alice",
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      ...fields,
    });
  }

  const acceptBody = { token: inviteCode, username: "invited", password: PASSWORD };
  const auditItems = () => docClient.items(TableNames.Audit);

  it("records account.created once on success, with exactly one audit record and no secrets in it", async () => {
    seedInvite();
    const res = await inviteAcceptRoute.POST(req("POST", acceptBody));
    expect(res.status).toBe(200);
    await flushMetrics();

    expect(dayRecord()).toMatchObject({ "account.created": 1, "active.account": 1 });

    const records = auditItems();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      action: "account.created",
      actorType: "user",
      result: "success",
      details: { method: "invite" },
    });
    // The trail must never carry the invite token, the password or the email.
    const dump = JSON.stringify(records);
    expect(dump).not.toContain(inviteCode);
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain(INVITE_EMAIL);
  });

  it("records nothing on every failed accept (400, 404, 409, 410, 429, 500)", async () => {
    // 400: missing fields, bad username, weak password.
    expect((await inviteAcceptRoute.POST(req("POST", { token: inviteCode }))).status).toBe(400);
    expect((await inviteAcceptRoute.POST(req("POST", { ...acceptBody, username: "bad@user" }))).status).toBe(400);
    expect((await inviteAcceptRoute.POST(req("POST", { ...acceptBody, password: "short" }))).status).toBe(400);

    // 404: unknown token (nothing seeded yet).
    expect((await inviteAcceptRoute.POST(req("POST", { ...acceptBody, token: "nope" }))).status).toBe(404);

    // 410: expired invite.
    seedInvite({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(410);

    // 409: the invited email already has an account.
    seedInvite({ email: "alice@example.com" });
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(409);

    // 409: the chosen username is taken.
    seedInvite();
    expect((await inviteAcceptRoute.POST(req("POST", { ...acceptBody, username: "alice" }))).status).toBe(409);

    // 429: rate limited.
    checkRateLimit.mockReturnValue({ allowed: false, resetMs: Date.now() + 60_000 });
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(429);
    checkRateLimit.mockReturnValue({ allowed: true, resetMs: Date.now() + 60_000 });

    // 500: unexpected storage failure.
    failTable(TableNames.Users);
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(500);
    docClient.beforeSend = null;

    await flushMetrics();
    expect(metricsItems()).toEqual([]);
    expect(auditItems()).toEqual([]);
  });

  it("records nothing more when a used invite token is replayed", async () => {
    seedInvite();
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(200);
    await flushMetrics();
    expect(dayRecord()["account.created"]).toBe(1);

    // The token is single-use: the replay 404s and adds nothing.
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(404);
    await flushMetrics();
    expect(dayRecord()["account.created"]).toBe(1);
    expect(auditItems()).toHaveLength(1);
  });

  it("leaves invite acceptance successful when DynamoDB fails inside recordMetric", async () => {
    seedInvite();
    failMetricsDynamo();
    expect((await inviteAcceptRoute.POST(req("POST", acceptBody))).status).toBe(200);
    await flushMetrics();
    expect(logSecurityEvent).toHaveBeenCalledWith("metrics_write_failed", expect.objectContaining({ metric: "account.created" }));
  });
});
