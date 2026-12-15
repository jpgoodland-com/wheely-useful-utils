/**
 * PATCH /api/auth/preferences over fakeDynamo with real sessions, plus the
 * themePreference that getSession() reports back.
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
const { getSession } = require("@/lib/session");
const { createSession, sessionCookieName } = require("@/lib/sessions/store");
const { seedUser, getUser, getPointer } = require("@/__tests__/helpers/users");
const { PATCH } = require("@/app/api/auth/preferences/route");

const patch = (body, { raw } = {}) =>
  PATCH(new Request("http://localhost/api/auth/preferences", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: raw ?? JSON.stringify(body),
  }));

async function signIn(userId = "u1") {
  const { token } = await createSession({ userId });
  jar = { [sessionCookieName()]: token };
}

beforeEach(() => {
  docClient.reset();
  jar = {};
  seedUser(docClient, { userId: "u1", username: "alice" });
});
afterEach(() => jest.restoreAllMocks());

describe("PATCH /api/auth/preferences", () => {
  it("rejects signed-out requests", async () => {
    const res = await patch({ themePreference: "light" });
    expect(res.status).toBe(401);
  });

  it.each(["system", "light", "dark"])("saves %s on the primary user item", async (theme) => {
    await signIn();
    const res = await patch({ themePreference: theme });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ themePreference: theme });
    expect(getUser(docClient, "u1").themePreference).toBe(theme);
    expect(getPointer(docClient, "alice").themePreference).toBeUndefined();
  });

  it("reports the saved theme through getSession()", async () => {
    await signIn();
    expect((await getSession()).themePreference).toBeNull();
    await patch({ themePreference: "light" });
    expect((await getSession()).themePreference).toBe("light");
  });

  it.each([
    ["an unknown theme", { themePreference: "sepia" }],
    ["a non-string theme", { themePreference: 1 }],
    ["a missing theme", {}],
    ["an unknown field", { themePreference: "dark", isAdmin: true }],
    ["an array body", ["dark"]],
  ])("rejects %s", async (_label, body) => {
    await signIn();
    const res = await patch(body);
    expect(res.status).toBe(400);
    expect(getUser(docClient, "u1").themePreference).toBeUndefined();
    expect(getUser(docClient, "u1").isAdmin).toBeUndefined();
  });

  it("rejects prototype keys", async () => {
    await signIn();
    const res = await patch(null, { raw: '{"__proto__":{"isAdmin":true},"themePreference":"dark"}' });
    expect(res.status).toBe(400);
  });

  it("rejects malformed and oversized bodies", async () => {
    await signIn();
    expect((await patch(null, { raw: "{" })).status).toBe(400);
    expect((await patch({ themePreference: "dark", pad: "x".repeat(2000) })).status).toBe(413);
  });

  it("ignores a stored theme that isn't a known value", async () => {
    await signIn();
    docClient.put("WheelApp_Users", { ...getUser(docClient, "u1"), themePreference: "neon" });
    expect((await getSession()).themePreference).toBeNull();
  });

  it("hides unexpected errors behind a 500", async () => {
    await signIn();
    const send = docClient.send.bind(docClient);
    jest.spyOn(docClient, "send").mockImplementation((cmd) =>
      cmd.constructor.name === "UpdateCommand" ? Promise.reject(new Error("boom")) : send(cmd)
    );
    jest.spyOn(console, "error").mockImplementation(() => {});
    const res = await patch({ themePreference: "dark" });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "Internal Error" });
  });
});
