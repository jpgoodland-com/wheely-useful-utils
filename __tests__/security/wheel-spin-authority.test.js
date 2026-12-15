/**
 * The server alone picks spin winners (AGENTS.md: "Never let visuals
 * decide the result"). Whatever a caller sends — a winner, weights,
 * categories — the result comes from the stored wheel and the CSPRNG, and
 * only the server-computed weights are saved. Holds for every role that
 * can spin; nobody else can spin at all.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Wheels: "WheelApp_Wheels", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access" } };
});
jest.mock("@/lib/session", () => ({ getSession: jest.fn() }));
jest.mock("@/lib/secureRandom", () => ({ secureRandomFloat: jest.fn(() => 0) }));

const { docClient } = require("@/lib/dynamodb");
const { getSession } = require("@/lib/session");
const { POST } = require("@/app/api/wheels/[id]/spin/route");

const WID = "00000000-0000-4000-8000-0000000000c3";
const categories = [{ id: "a", name: "A", weight: 10 }, { id: "b", name: "B", weight: 10 }];
const spin = (body) => POST(new Request("http://localhost/x", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: WID }) });

beforeEach(() => {
  docClient.reset();
  docClient.put("WheelApp_Wheels", { PK: `WHEEL#${WID}`, wheelId: WID, name: "W", ownerId: "owner", orgId: null, access: { ed: "edit", vi: "view" }, teamAccess: {}, orgAccess: null, grantOrgId: null, categories, version: 1 });
});

it.each(["owner", "ed", "vi"])("ignores a client-chosen winner and weights for %s", async (userId) => {
  getSession.mockResolvedValue({ userId });
  const res = await spin({ winner: "b", winners: [{ id: "b" }], categories: [{ id: "b", weight: 1e9 }], newCategories: [{ id: "b", weight: 1e9 }] });
  const body = await res.json();
  expect(res.status).toBe(200);
  // secureRandomFloat() returns 0, so the stored wheel's first category wins.
  expect(body.winners.map((w) => w.id)).toEqual(["a"]);
  const saved = docClient.get("WheelApp_Wheels", `WHEEL#${WID}`).categories;
  expect(saved.map((c) => c.id)).toEqual(["a", "b"]);
  expect(saved.reduce((s, c) => s + c.weight, 0)).toBeCloseTo(20, 10);
});

it("refuses to spin for anyone without access, and leaves the wheel unchanged", async () => {
  getSession.mockResolvedValue({ userId: "stranger" });
  expect((await spin({})).status).toBe(404);
  expect(docClient.get("WheelApp_Wheels", `WHEEL#${WID}`).version).toBe(1);
});
