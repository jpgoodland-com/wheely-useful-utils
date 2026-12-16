/**
 * /api/auth/session, used by the session-timeout warning (WCAG 2.2.1):
 * GET reports the time left without counting as activity, POST extends.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users" } };
});
let jar = {};
jest.mock("next/headers", () => ({
  cookies: jest.fn(async () => ({ get: (name) => (name in jar ? { value: jar[name] } : undefined) })),
}));

const { docClient } = require("@/lib/dynamodb");
const { createSession, sessionCookieName, idleTimeoutMs } = require("@/lib/sessions/store");
const { seedUser, USERS_TABLE } = require("@/__tests__/helpers/users");
const { GET, POST } = require("@/app/api/auth/session/route");
const { GET: me } = require("@/app/api/auth/me/route");

const MIN = 60 * 1000;
let now;
let sid;

beforeEach(async () => {
  docClient.reset();
  jar = {};
  now = Date.parse("2026-11-24T10:00:00Z");
  jest.spyOn(Date, "now").mockImplementation(() => now);
  seedUser(docClient, { userId: "u1", username: "alice" });
  const created = await createSession({ userId: "u1" });
  sid = created.sid;
  jar = { [sessionCookieName()]: created.token };
});
afterEach(() => jest.restoreAllMocks());

const idleExpiresAt = () => docClient.get(USERS_TABLE, `SESSION#${sid}`).idleExpiresAt;

describe("GET /api/auth/session", () => {
  it("reports the time left without extending the session", async () => {
    const before = idleExpiresAt();
    now += 25 * MIN;
    const res = await GET();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ signedIn: true, expiresInMs: 5 * MIN, canExtend: true });
    expect(idleExpiresAt()).toBe(before);
  });

  it("reports signed out once the session has ended, and when there is no cookie", async () => {
    now += idleTimeoutMs();
    expect(await (await GET()).json()).toEqual({ signedIn: false });
    jar = {};
    expect(await (await GET()).json()).toEqual({ signedIn: false });
  });

  it("hides storage errors behind a 500", async () => {
    jest.spyOn(docClient, "send").mockRejectedValueOnce(new Error("boom"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET();
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Error" });
  });
});

describe("POST /api/auth/session", () => {
  it("extends the idle timeout", async () => {
    now += 29 * MIN;
    const res = await POST();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ signedIn: true, expiresInMs: idleTimeoutMs(), canExtend: true });
    expect(idleExpiresAt()).toBe(now + idleTimeoutMs());
  });

  it("answers 401 when the session has already ended", async () => {
    now += idleTimeoutMs();
    const res = await POST();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ signedIn: false });
  });

  it("hides storage errors behind a 500", async () => {
    jest.spyOn(docClient, "send").mockRejectedValueOnce(new Error("boom"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    expect((await POST()).status).toBe(500);
  });
});

it("/api/auth/me leaves the ever-changing time left out of the user", async () => {
  const { user } = await (await me()).json();
  expect(user.userId).toBe("u1");
  expect(user).not.toHaveProperty("expiresInMs");
  expect(user).not.toHaveProperty("canExtend");
});
