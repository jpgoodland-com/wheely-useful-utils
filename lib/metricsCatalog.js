/**
 * The fixed set of usage metrics. Client-safe: the admin metrics
 * page, `scripts/usage-report.mjs` and `lib/metrics.js` all read it. Imports
 * between these modules use explicit `.js` paths so the script can load them
 * with plain Node.
 */

// metricId -> feature. Add new metrics here; unknown ids throw in tests.
export const METRICS = Object.freeze({
  "wheel.created": "wheel",
  "wheel.spun": "wheel",
  "wheel.shared": "wheel",
  "coin.flipped": "coin",
  "coin.created": "coin",
  "capacity.plan_created": "capacity",
  "capacity.plan_opened": "capacity",
  "capacity.exported": "capacity",
  "capacity.aggregate_viewed": "capacity",
  "org.created": "org",
  "org.member_joined": "org",
  "team.created": "org",
  "account.created": "account",
  "account.signed_in": "account",
});

export const FEATURES = Object.freeze([...new Set(Object.values(METRICS))]);

/** Attribute name on the DAY# item for a feature's distinct users. */
export const activeMetric = (feature) => `active.${feature}`;

/** Every number a DAY# item may hold, in report order: action counts, then active users per feature. */
export const REPORT_COLUMNS = Object.freeze([...Object.keys(METRICS), ...FEATURES.map(activeMetric)]);
