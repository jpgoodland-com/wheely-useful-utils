import { restoreOrg } from "@/lib/orgs/store";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** POST /api/orgs/:orgId/restore (owner): undo a deletion within 30 days. */
export function POST(req, { params }) {
  return orgRoute(req, "Restore org error", async ({ session }) => {
    const { orgId } = await params;
    await restoreOrg(orgId, session.userId);
    await auditOrg(req, session, orgId, "org.restored");
    return json({ success: true });
  }, { stepUp: true });
}
