import { NextResponse } from "next/server";
import { getSession, requireRecentAuth } from "@/lib/session";
import { listOrgsDueForPurge, purgeOrg } from "@/lib/orgs/store";
import { recordAudit } from "@/lib/audit";
import { logError } from "@/lib/errorLog";

/**
 * POST /api/admin/orgs/purge (platform admins, recent re-auth): permanently
 * removes organizations whose 30-day restore window has ended.
 */
export async function POST(req) {
  const session = await getSession();
  if (!session?.isAdmin) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const stepUp = requireRecentAuth(session);
  if (stepUp) return stepUp;
  try {
    const due = await listOrgsDueForPurge();
    let purged = 0;
    for (const orgId of due) if (await purgeOrg(orgId)) purged++;
    await recordAudit(req, { action: "admin.orgs_purged", actorUserId: session.userId, actorType: "admin", details: { count: purged } });
    return NextResponse.json({ purged });
  } catch (e) {
    logError("org_purge_failed", e);
    return NextResponse.json({ error: "Internal Error" }, { status: 500 });
  }
}
