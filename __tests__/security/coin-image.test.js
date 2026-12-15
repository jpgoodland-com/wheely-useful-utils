/**
 * L2: coin images are raster only and always re-encoded on the server.
 * Through PUT /api/coin-flip/config: SVG (plain or disguised as PNG),
 * polyglots, oversized and mislabelled images are refused, and whatever is
 * stored is a fresh 128x128 WebP the server produced. An image is only kept
 * as-is when it's already stored on a coin the caller can see, so a shared
 * coin can't be used to launder an arbitrary payload.
 */
jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return {
    docClient: createFakeDynamo(),
    TableNames: { Users: "WheelApp_Users", CoinFlip: "WheelApp_CoinFlip", Orgs: "WheelApp_Orgs", Access: "WheelApp_Access" },
  };
});
jest.mock("@/lib/session", () => ({ getSession: jest.fn() }));

const sharp = require("sharp");
const { docClient } = require("@/lib/dynamodb");
const { getSession } = require("@/lib/session");
const { PUT } = require("@/app/api/coin-flip/config/route");

const base = { name: "Pic", style: "classic", headsColor: "#112233", tailsColor: "#445566", rimColor: "#778899", tails: { type: "text", value: "NO" } };
const save = async (heads, userId = "u1") => {
  getSession.mockResolvedValue({ userId });
  const res = await PUT(new Request("http://localhost/x", { method: "PUT", body: JSON.stringify({ ...base, heads }) }));
  return { status: res.status, body: await res.json() };
};
const image = (mime, buf) => ({ type: "image", value: `data:${mime};base64,${buf.toString("base64")}` });
const png = (size = 64) => sharp({ create: { width: size, height: size, channels: 3, background: "#f00" } }).png().toBuffer();
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(1)</script></svg>');

beforeEach(() => docClient.reset());

it.each([
  ["an SVG", () => image("image/svg+xml", SVG)],
  ["an SVG labelled as PNG", () => image("image/png", SVG)],
  ["HTML behind a PNG signature", () => image("image/png", Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16), Buffer.from("<script>alert(1)</script>")]))],
  ["a GIF", () => image("image/gif", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;"))],
  ["a PNG labelled as WebP", async () => image("image/webp", await png())],
  ["a PNG too large to accept", async () => image("image/png", await png(1024))],
  ["a non-data URL", () => ({ type: "image", value: "https://evil.example/x.png" })],
  ["a javascript: URL", () => ({ type: "image", value: "javascript:alert(1)" })],
])("refuses %s", async (_, make) => {
  const res = await save(await make());
  expect(res.status).toBe(400);
  expect(docClient.items("WheelApp_CoinFlip")).toEqual([]);
});

it("stores a re-encoded 128x128 WebP, never the uploaded bytes", async () => {
  const upload = image("image/png", await png());
  const { status, body } = await save(upload);
  expect(status).toBe(200);
  const stored = body.config.heads.value;
  expect(stored).toMatch(/^data:image\/webp;base64,/);
  expect(stored).not.toBe(upload.value);
  const meta = await sharp(Buffer.from(stored.split(",")[1], "base64")).metadata();
  expect(meta).toMatchObject({ format: "webp", width: 128, height: 128 });
  expect(meta.exif).toBeUndefined();
});

it("re-encodes a WebP that merely looks stored unless it's on a coin the caller can see", async () => {
  const theirs = (await save(image("image/png", await png()), "u2")).body.config.heads.value;
  // A real stored image from someone else's (unshared) coin is re-encoded, not trusted.
  const mine = (await save({ type: "image", value: theirs }, "u1")).body.config.heads.value;
  expect(mine).toMatch(/^data:image\/webp;base64,/);
  // Junk in the stored-image shape doesn't decode, so it's refused.
  expect((await save({ type: "image", value: `data:image/webp;base64,${Buffer.from("<script>").toString("base64")}` }, "u1")).status).toBe(400);
});
