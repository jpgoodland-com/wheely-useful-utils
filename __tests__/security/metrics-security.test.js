/**
 * Usage metrics read path.
 *
 * GET /api/admin/metrics is for platform admins with an MFA session only,
 * checks dates only after that, is never cached, writes an audit record, and
 * never returns expired counts or ACTIVE# markers. CSV cells are allowlisted.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: "WheelApp_Users", Audit: "WheelApp_Audit", Metrics: "WheelApp_Metrics" },
  };
});
let jar = {};
jest.mock("next/headers", () => ({
  cookies: jest.fn(async () => ({ get: (name) => (name in jar ? { value: jar[name] } : undefined) })),
}));

const { docClient } = require("@/lib/dynamodb");
const { createSession } = require("@/lib/sessions/store");
const { seedUser } = require("@/__tests__/helpers/users");
const { GET } = require("@/app/api/admin/metrics/route");
const { csvCell, toCsv } = require("@/lib/metricsReport");
const { REPORT_COLUMNS } = require("@/lib/metricsCatalog");

const METRICS_TABLE = "WheelApp_Metrics";
const nowSeconds = () => Math.floor(Date.now() / 1000);
const get = (query) => GET(new Request(`http://localhost/api/admin/metrics${query}`));
const today = () => new Date().toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function as(userId, opts) {
  jar = { session: (await createSession({ userId }, opts)).token };
}

beforeEach(() => {
  docClient.reset();
  jar = {};
  jest.spyOn(console, "info").mockImplementation(() => {});
  seedUser(docClient, { userId: "u1", username: "alice" });
  seedUser(docClient, { userId: "admin", username: "root", isAdmin: true });
});
afterEach(() => jest.restoreAllMocks());

describe("who can read metrics", () => {
  it.each([
    ["signed-out visitors", null],
    ["non-admins", ["u1", { mfa: true }]],
    ["admins without MFA", ["admin", { mfa: false }]],
  ])("refuses %s with 403 and no-store", async (_, who) => {
    if (who) await as(...who);
    const res = await get(`?from=${daysAgo(6)}&to=${today()}`);
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(docClient.items("WheelApp_Audit")).toEqual([]);
  });

  it("answers an admin with MFA: 200, no-store, and an admin.metrics_viewed audit record", async () => {
    await as("admin", { mfa: true });
    const res = await get(`?from=${daysAgo(6)}&to=${today()}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.days).toHaveLength(7);
    const [record] = docClient.items("WheelApp_Audit");
    expect(record).toMatchObject({
      action: "admin.metrics_viewed",
      actorUserId: "admin",
      actorType: "admin",
      scope: "platform",
      details: { from: daysAgo(6), to: today() },
    });
  });
});

describe("date validation happens after the admin check", () => {
  it.each(["", "?from=junk&to=junk", "?from=2026-01-01&to=2028-01-01", "?from=2026-02-30&to=2026-03-01"])(
    "an outsider sending %p still gets 403, not 400",
    async (query) => {
      await as("u1");
      expect((await get(query)).status).toBe(403);
    }
  );

  it.each([
    ["missing dates", ""],
    ["a non-date", "?from=yesterday&to=today"],
    ["a loose format", "?from=2026-1-1&to=2026-01-02"],
    ["a date with a time", "?from=2026-01-01T00:00:00Z&to=2026-01-02"],
    ["an impossible date", "?from=2026-02-30&to=2026-03-01"],
    ["from after to", "?from=2026-03-02&to=2026-03-01"],
    ["more than 400 days", "?from=2025-01-01&to=2026-02-05"],
    ["prototype-looking input", "?from=__proto__&to=constructor"],
  ])("rejects %s with 400", async (_, query) => {
    await as("admin", { mfa: true });
    const res = await get(query);
    expect(res.status).toBe(400);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts exactly 400 days", async () => {
    await as("admin", { mfa: true });
    const res = await get("?from=2025-01-01&to=2026-02-04");
    expect(res.status).toBe(200);
    expect((await res.json()).days).toHaveLength(400);
  });
});

describe("what a response can contain", () => {
  it("leaves out expired DAY# items, ACTIVE# markers and unknown attributes", async () => {
    const day = today();
    const old = daysAgo(1);
    docClient.put(METRICS_TABLE, { PK: `DAY#${day}`, "wheel.spun": 3, "active.wheel": 2, expiresAt: nowSeconds() + 3600, note: "x", "coin.flipped": -1 });
    // TTL deletes late: an item past expiresAt can still be read back.
    docClient.put(METRICS_TABLE, { PK: `DAY#${old}`, "wheel.spun": 99, expiresAt: nowSeconds() - 1 });
    docClient.put(METRICS_TABLE, { PK: `ACTIVE#${day}#wheel#${"ab".repeat(16)}`, expiresAt: nowSeconds() + 3600 });

    await as("admin", { mfa: true });
    const body = await (await get(`?from=${old}&to=${day}`)).json();
    expect(body.days).toEqual([
      { date: old, counts: {} },
      { date: day, counts: { "wheel.spun": 3, "active.wheel": 2 } },
    ]);
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("ACTIVE#");
    expect(raw).not.toContain("ab".repeat(16));
    expect(raw).not.toContain("expiresAt");
  });

  it("hides read failures behind a 500", async () => {
    await as("admin", { mfa: true });
    jest.spyOn(console, "error").mockImplementation(() => {});
    const send = docClient.send.bind(docClient);
    jest.spyOn(docClient, "send").mockImplementation(async (command) => {
      if (command.constructor.name === "BatchGetCommand") throw Object.assign(new Error("boom"), { name: "InternalServerError" });
      return send(command);
    });
    const res = await get(`?from=${today()}&to=${today()}`);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Error" });
  });
});

describe("CSV export", () => {
  it.each(["=HYPERLINK(\"http://evil\")", "+1+1", "-1", "@SUM(A1)", "\t=1", "\r=1", "wheel.spun,=1", "1.5", "__proto__"])(
    "turns %p into an empty cell",
    (value) => expect(csvCell(value)).toBe("")
  );

  it("keeps only dates, known column ids and non-negative integers", () => {
    expect(csvCell("2026-12-01")).toBe("2026-12-01");
    expect(csvCell("wheel.spun")).toBe("wheel.spun");
    expect(csvCell("date")).toBe("date");
    expect(csvCell(42)).toBe("42");
    expect(csvCell(-3)).toBe("");
    expect(csvCell(Number.NaN)).toBe("");
  });

  it("never writes a cell that a spreadsheet would treat as a formula", () => {
    const csv = toCsv([{ date: "2026-12-01", counts: { "wheel.spun": "=1+1", "coin.flipped": 2 } }, { date: "=cmd", counts: {} }]);
    const cells = csv.trim().split("\r\n").flatMap((line) => line.split(","));
    for (const cell of cells) expect(cell).not.toMatch(/^[=+\-@\t\r]/);
    expect(csv.split("\r\n")[0]).toBe(["date", ...REPORT_COLUMNS].join(","));
  });
});
