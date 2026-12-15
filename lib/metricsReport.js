import { METRICS, REPORT_COLUMNS } from "./metricsCatalog.js";

/**
 * Pure, client-safe helpers for reading usage metrics: date ranges,
 * the expiry filter, 7/28-day totals, the CSV export and the Markdown report.
 * Used by `GET /api/admin/metrics`, the admin metrics page and
 * `scripts/usage-report.mjs`, so all three agree.
 *
 * Calendar days are UTC `YYYY-MM-DD` strings.
 */

export const MAX_RANGE_DAYS = 400;
export const PERIODS = Object.freeze([7, 28]);
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const COLUMN_SET = new Set(REPORT_COLUMNS);

/** True for a strict `YYYY-MM-DD` that is a real calendar date. */
export function isDay(value) {
  if (typeof value !== "string" || !DAY_PATTERN.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

/** The UTC day `n` days after `day` (negative n goes back). */
export function addDays(day, n) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/** Number of days from `from` to `to`, both included. */
export function dayCount(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1;
}

/** Every day from `from` to `to`, both included. */
export function dayRange(from, to) {
  return Array.from({ length: Math.max(0, dayCount(from, to)) }, (_, i) => addDays(from, i));
}

/**
 * Checks a requested range: both real dates, `from <= to`, at most 400 days.
 * Returns `{ from, to }` or `{ error }`.
 */
export function parseRange(from, to) {
  if (!isDay(from) || !isDay(to)) return { error: "from and to must be dates as YYYY-MM-DD." };
  if (from > to) return { error: "from must not be after to." };
  if (dayCount(from, to) > MAX_RANGE_DAYS) return { error: `The range can be at most ${MAX_RANGE_DAYS} days.` };
  return { from, to };
}

/**
 * The counts on a stored `DAY#` item, or `{}` when it is missing or past its
 * `expiresAt` (DynamoDB TTL deletes late, so reads must skip expired items).
 * Only known metric attributes holding non-negative integers are kept.
 */
export function countsFromItem(item, nowSeconds) {
  if (!item || typeof item.PK !== "string" || !item.PK.startsWith("DAY#")) return {};
  if (typeof item.expiresAt !== "number" || item.expiresAt <= nowSeconds) return {};
  const counts = {};
  for (const id of REPORT_COLUMNS) {
    const value = item[id];
    if (Number.isSafeInteger(value) && value >= 0) counts[id] = value;
  }
  return counts;
}

/** Readable name for a report column. */
export function metricLabel(id) {
  if (Object.hasOwn(METRICS, id)) return id;
  return `Active users: ${id.slice("active.".length)}`;
}

function totals(byDate, start, end) {
  const sums = Object.fromEntries(REPORT_COLUMNS.map((id) => [id, 0]));
  for (const day of dayRange(start, end)) {
    const counts = byDate.get(day) || {};
    for (const id of REPORT_COLUMNS) sums[id] += counts[id] || 0;
  }
  return sums;
}

/**
 * 7-day and 28-day totals ending on `end`, each with the period before it.
 * `days` is `[{ date, counts }]` and should cover the 56 days up to `end`;
 * missing days count as zero. Active users are summed per day, so a period's
 * figure is user-days, not distinct users.
 */
export function summarize(days, end) {
  const byDate = new Map(days.map((d) => [d.date, d.counts]));
  return PERIODS.map((length) => {
    const start = addDays(end, 1 - length);
    const prevEnd = addDays(start, -1);
    const prevStart = addDays(prevEnd, 1 - length);
    const current = totals(byDate, start, end);
    const previous = totals(byDate, prevStart, prevEnd);
    return {
      length,
      current: { from: start, to: end },
      previous: { from: prevStart, to: prevEnd },
      rows: REPORT_COLUMNS.map((id) => ({ id, label: metricLabel(id), current: current[id], previous: previous[id] })),
    };
  });
}

/** "+3 (+50%)", "−2 (−20%)", "+4 (new)" or "0". */
export function formatChange(current, previous) {
  const diff = current - previous;
  if (diff === 0) return "0";
  const sign = diff > 0 ? "+" : "−";
  const pct = previous === 0 ? "new" : `${sign}${Math.round((Math.abs(diff) / previous) * 100)}%`;
  return `${sign}${Math.abs(diff)} (${pct})`;
}

/**
 * One CSV cell, allowlisted: a known column id, `date`, a `YYYY-MM-DD` date
 * or a non-negative integer. Anything else becomes an empty cell, so no cell
 * can start a spreadsheet formula (`=`, `+`, `-`, `@`, tab, CR).
 */
export function csvCell(value) {
  if (Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && (value === "date" || COLUMN_SET.has(value) || isDay(value))) return value;
  return "";
}

/** CSV of the daily counts: a `date` column, then one column per metric. */
export function toCsv(days) {
  const lines = [["date", ...REPORT_COLUMNS]];
  for (const { date, counts } of days) lines.push([date, ...REPORT_COLUMNS.map((id) => counts?.[id] ?? 0)]);
  return `${lines.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

/** The 7/28-day summary as Markdown tables, for the weekly review. */
export function toMarkdown(summary) {
  const out = [];
  for (const { length, current, previous, rows } of summary) {
    out.push(`### Last ${length} days (${current.from} to ${current.to})`, "");
    out.push(`| Metric | ${length} days | Previous ${length} days | Change |`, "| --- | ---: | ---: | ---: |");
    for (const row of rows) out.push(`| ${row.label} | ${row.current} | ${row.previous} | ${formatChange(row.current, row.previous)} |`);
    out.push("", `Previous period: ${previous.from} to ${previous.to}. Active users are summed per day (user-days).`, "");
  }
  return out.join("\n");
}
