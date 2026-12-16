import { createFakeDynamo } from "@/__tests__/helpers/fakeDynamo";
import { readMetricDays } from "@/lib/metricsRead";
import { addDays, dayRange } from "@/lib/metricsReport";

const TABLE = "WheelApp_Metrics";
const NOW = new Date("2026-12-28T12:00:00Z");
const live = Math.floor(NOW.getTime() / 1000) + 3600;

let db;
beforeEach(() => {
  db = createFakeDynamo();
});

it("returns every day in order, with stored counts where present", async () => {
  db.put(TABLE, { PK: "DAY#2026-12-27", "wheel.spun": 5, expiresAt: live });
  const days = await readMetricDays(db, TABLE, "2026-12-26", "2026-12-28", { now: NOW });
  expect(days).toEqual([
    { date: "2026-12-26", counts: {} },
    { date: "2026-12-27", counts: { "wheel.spun": 5 } },
    { date: "2026-12-28", counts: {} },
  ]);
});

it("asks only for DAY# keys, at most 100 per request", async () => {
  const send = jest.spyOn(db, "send");
  const from = addDays("2026-12-28", -249);
  const days = await readMetricDays(db, TABLE, from, "2026-12-28", { now: NOW });
  expect(days).toHaveLength(250);
  const batches = send.mock.calls.map(([command]) => command.input.RequestItems[TABLE].Keys);
  expect(batches.map((keys) => keys.length)).toEqual([100, 100, 50]);
  expect(batches.flat().every(({ PK }) => /^DAY#\d{4}-\d{2}-\d{2}$/.test(PK))).toBe(true);
  expect(batches.flat().map(({ PK }) => PK.slice(4))).toEqual(dayRange(from, "2026-12-28"));
});

it("never returns ACTIVE# markers or expired days", async () => {
  db.put(TABLE, { PK: "DAY#2026-12-27", "wheel.spun": 5, expiresAt: Math.floor(NOW.getTime() / 1000) - 1 });
  db.put(TABLE, { PK: "ACTIVE#2026-12-28#wheel#00", expiresAt: live });
  const days = await readMetricDays(db, TABLE, "2026-12-27", "2026-12-28", { now: NOW });
  expect(days.map((d) => d.counts)).toEqual([{}, {}]);
});

it("retries unprocessed keys with backoff", async () => {
  db.put(TABLE, { PK: "DAY#2026-12-28", "coin.flipped": 2, expiresAt: live });
  const send = db.send.bind(db);
  let calls = 0;
  jest.spyOn(db, "send").mockImplementation(async (command) => {
    calls++;
    const keys = command.input.RequestItems[TABLE].Keys;
    if (calls === 1) return { Responses: { [TABLE]: [] }, UnprocessedKeys: { [TABLE]: { Keys: keys } } };
    return send(command);
  });
  const days = await readMetricDays(db, TABLE, "2026-12-28", "2026-12-28", { now: NOW, retryDelayMs: 0 });
  expect(calls).toBe(2);
  expect(days[0].counts).toEqual({ "coin.flipped": 2 });
});

it("gives up after repeated throttling instead of returning partial data", async () => {
  jest.spyOn(db, "send").mockImplementation(async (command) => ({
    UnprocessedKeys: { [TABLE]: { Keys: command.input.RequestItems[TABLE].Keys } },
  }));
  await expect(readMetricDays(db, TABLE, "2026-12-28", "2026-12-28", { now: NOW, retryDelayMs: 0 })).rejects.toThrow("throttled");
  expect(db.send).toHaveBeenCalledTimes(5);
});

it("uses the current time by default", async () => {
  db.put(TABLE, { PK: "DAY#2026-12-28", "wheel.spun": 1, expiresAt: 1 });
  const [day] = await readMetricDays(db, TABLE, "2026-12-28", "2026-12-28");
  expect(day.counts).toEqual({});
});
