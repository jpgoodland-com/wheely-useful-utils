// Prints the usage-metrics summary as Markdown for the weekly
// product review: 7-day and 28-day totals per metric, each against the period
// before, ending on a UTC day (today by default).
//
//   npm run usage-report                          # ends today (UTC)
//   npm run usage-report -- --end 2026-11-30      # ends on that day
//
// A platform admin runs it with their own AWS credentials (it needs
// dynamodb:BatchGetItem on WheelApp_Metrics) and shares the output.
// It reads only DAY# items and skips any past their expiresAt, exactly like
// GET /api/admin/metrics (both use lib/metricsRead.js and lib/metricsReport.js).
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { readMetricDays } from "../lib/metricsRead.js";
import { addDays, isDay, toMarkdown, summarize } from "../lib/metricsReport.js";

const TABLE = "WheelApp_Metrics";

function endDay(argv) {
  const i = argv.indexOf("--end");
  if (i === -1) return new Date().toISOString().slice(0, 10);
  const day = argv[i + 1];
  if (!isDay(day)) throw new Error("--end must be a date as YYYY-MM-DD.");
  return day;
}

async function main() {
  const end = endDay(process.argv.slice(2));
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({
    region: process.env.AWS_REGION || "us-east-1",
    ...(process.env.DYNAMODB_ENDPOINT ? {
      endpoint: process.env.DYNAMODB_ENDPOINT,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || "fakeMyKeyId",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "fakeSecretAccessKey",
      },
    } : {}),
  }));
  const days = await readMetricDays(client, TABLE, addDays(end, -55), end);
  process.stdout.write(`## Usage metrics to ${end} (UTC)\n\n${toMarkdown(summarize(days, end))}`);
}

main().catch((e) => {
  console.error(`usage-report: ${e.message}`);
  process.exit(1);
});
