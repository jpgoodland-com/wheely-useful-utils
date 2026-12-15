import {
  MAX_RANGE_DAYS, addDays, countsFromItem, csvCell, dayCount, dayRange, formatChange, isDay, metricLabel, parseRange, summarize, toCsv, toMarkdown,
} from "@/lib/metricsReport";
import { FEATURES, METRICS, REPORT_COLUMNS } from "@/lib/metricsCatalog";
import * as metrics from "@/lib/metrics";

describe("catalog", () => {
  it("lists every metric, then active users per feature", () => {
    expect(REPORT_COLUMNS).toEqual([...Object.keys(METRICS), ...FEATURES.map((f) => `active.${f}`)]);
  });

  it("is the same map lib/metrics.js records with", () => {
    expect(metrics.METRICS).toBe(METRICS);
    expect(metrics.FEATURES).toBe(FEATURES);
  });
});

describe("dates", () => {
  it.each([
    ["2026-12-01", true],
    ["2024-02-29", true],
    ["2026-02-29", false],
    ["2026-13-01", false],
    ["2026-00-10", false],
    ["2026-1-01", false],
    ["2026-01-01T00:00:00Z", false],
    [" 2026-01-01", false],
    [20260101, false],
    [null, false],
  ])("isDay(%p) is %p", (value, ok) => expect(isDay(value)).toBe(ok));

  it("adds days across months, years and leap days", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2024-03-01", -1)).toBe("2024-02-29");
    expect(dayCount("2026-01-01", "2026-01-01")).toBe(1);
    expect(dayRange("2026-02-27", "2026-03-02")).toEqual(["2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(dayRange("2026-03-02", "2026-03-01")).toEqual([]);
  });

  it("checks ranges: real dates, in order, at most 400 days", () => {
    expect(parseRange("2026-01-01", "2026-01-01")).toEqual({ from: "2026-01-01", to: "2026-01-01" });
    expect(parseRange("2026-01-01", addDays("2026-01-01", MAX_RANGE_DAYS - 1))).not.toHaveProperty("error");
    expect(parseRange("2026-01-01", addDays("2026-01-01", MAX_RANGE_DAYS)).error).toMatch(/400 days/);
    expect(parseRange("2026-01-02", "2026-01-01").error).toMatch(/after/);
    expect(parseRange(null, "2026-01-01").error).toMatch(/YYYY-MM-DD/);
  });
});

describe("countsFromItem", () => {
  const now = 1_000_000;

  it("keeps known non-negative integer counts from a live DAY# item", () => {
    const item = { PK: "DAY#2026-12-01", expiresAt: now + 1, "wheel.spun": 4, "active.wheel": 2, "coin.flipped": 1.5, "coin.created": -1, "org.created": "7", userId: "u1", email: "a@b.c" };
    expect(countsFromItem(item, now)).toEqual({ "wheel.spun": 4, "active.wheel": 2 });
  });

  it.each([
    ["missing", undefined],
    ["expired", { PK: "DAY#2026-12-01", expiresAt: now, "wheel.spun": 1 }],
    ["without expiresAt", { PK: "DAY#2026-12-01", "wheel.spun": 1 }],
    ["an ACTIVE# marker", { PK: "ACTIVE#2026-12-01#wheel#abc", expiresAt: now + 1, "wheel.spun": 1 }],
    ["without a PK", { expiresAt: now + 1, "wheel.spun": 1 }],
  ])("reads %s as an empty day", (_, item) => expect(countsFromItem(item, now)).toEqual({}));
});

describe("summarize", () => {
  const end = "2026-12-28";
  const days = dayRange(addDays(end, -55), end).map((date, i) => ({ date, counts: { "wheel.spun": i + 1, "active.wheel": 1 } }));

  it("totals the last 7 and 28 days against the period before", () => {
    const [week, month] = summarize(days, end);
    expect(week.current).toEqual({ from: "2026-12-22", to: end });
    expect(week.previous).toEqual({ from: "2026-12-15", to: "2026-12-21" });
    expect(month.current).toEqual({ from: "2026-12-01", to: end });
    expect(month.previous).toEqual({ from: "2026-11-03", to: "2026-11-30" });
    const spun = week.rows.find((r) => r.id === "wheel.spun");
    // Days 50..56 against days 43..49.
    expect(spun).toMatchObject({ current: 50 + 51 + 52 + 53 + 54 + 55 + 56, previous: 43 + 44 + 45 + 46 + 47 + 48 + 49 });
    expect(month.rows.find((r) => r.id === "active.wheel")).toMatchObject({ label: "Active users: wheel", current: 28, previous: 28 });
    expect(week.rows.map((r) => r.id)).toEqual(REPORT_COLUMNS);
  });

  it("counts missing days as zero", () => {
    const [week] = summarize([], end);
    expect(week.rows.every((r) => r.current === 0 && r.previous === 0)).toBe(true);
  });
});

it.each([
  [5, 5, "0"],
  [6, 4, "+2 (+50%)"],
  [3, 4, "−1 (−25%)"],
  [4, 0, "+4 (new)"],
  [0, 3, "−3 (−100%)"],
])("formatChange(%p, %p) is %p", (current, previous, text) => expect(formatChange(current, previous)).toBe(text));

it("labels metrics by id and active users by feature", () => {
  expect(metricLabel("wheel.spun")).toBe("wheel.spun");
  expect(metricLabel("active.coin")).toBe("Active users: coin");
});

describe("CSV", () => {
  it("writes a header and one row per day, with zeros for missing counts", () => {
    const csv = toCsv([{ date: "2026-12-01", counts: { "wheel.spun": 3 } }, { date: "2026-12-02", counts: {} }]);
    const [header, first, second, end] = csv.split("\r\n");
    expect(header.split(",")).toEqual(["date", ...REPORT_COLUMNS]);
    expect(first.split(",")[0]).toBe("2026-12-01");
    expect(first.split(",")[1 + REPORT_COLUMNS.indexOf("wheel.spun")]).toBe("3");
    expect(second.split(",").slice(1).every((c) => c === "0")).toBe(true);
    expect(end).toBe("");
  });

  it("empties anything outside the allowlist", () => {
    expect(csvCell("=1")).toBe("");
    expect(csvCell({})).toBe("");
    expect(toCsv([{ date: "x", counts: null }]).split("\r\n")[1].split(",")[0]).toBe("");
  });
});

it("renders the summary as Markdown tables", () => {
  const md = toMarkdown(summarize([{ date: "2026-12-28", counts: { "wheel.spun": 2 } }], "2026-12-28"));
  expect(md).toContain("### Last 7 days (2026-12-22 to 2026-12-28)");
  expect(md).toContain("### Last 28 days (2026-12-01 to 2026-12-28)");
  expect(md).toContain("| wheel.spun | 2 | 0 | +2 (new) |");
  expect(md).toContain("| Active users: wheel | 0 | 0 | 0 |");
  expect(md).toContain("Previous period: 2026-12-15 to 2026-12-21.");
});
