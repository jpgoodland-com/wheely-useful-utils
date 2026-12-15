import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { recordAudit } from "@/lib/audit";
import { docClient, TableNames } from "@/lib/dynamodb";
import { readMetricDays } from "@/lib/metricsRead";
import { parseRange } from "@/lib/metricsReport";
import { logError } from "@/lib/errorLog";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * GET /api/admin/metrics?from=YYYY-MM-DD&to=YYYY-MM-DD: daily usage counts,
 * for platform admins with an MFA session only. Dates are checked
 * after the admin check, so outsiders get 403 whatever they send.
 */
export async function GET(req) {
  const session = await getSession();
  if (session?.isAdmin !== true) return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE });

  const params = new URL(req.url).searchParams;
  const range = parseRange(params.get("from"), params.get("to"));
  if (range.error) return NextResponse.json({ error: range.error }, { status: 400, headers: NO_STORE });

  try {
    const days = await readMetricDays(docClient, TableNames.Metrics, range.from, range.to);
    await recordAudit(req, {
      action: "admin.metrics_viewed",
      actorUserId: session.userId,
      actorType: "admin",
      details: { from: range.from, to: range.to },
    });
    return NextResponse.json({ from: range.from, to: range.to, days }, { headers: NO_STORE });
  } catch (e) {
    // Name only, as before structured logging: keep table details out of the logs.
    logError("metrics_read_failed", { name: e?.name });
    return NextResponse.json({ error: "Internal Error" }, { status: 500, headers: NO_STORE });
  }
}
