import { acceptTransfer } from "@/lib/orgs/store";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { logSecurityEvent } from "@/lib/securityLog";

/** POST /api/orgs/:orgId/transfer/accept (recipient, recent re-auth): become the owner. */
export function POST(req, { params }) {
  return orgRoute(req, "Accept transfer error", async ({ session }) => {
    const { orgId } = await params;
    const result = await acceptTransfer(orgId, session.userId);
    await auditOrg(req, session, orgId, "org.transfer_accepted", { targetUserId: result.previousOwnerId });
    logSecurityEvent("org_ownership_transferred", { orgId });
    return json({ success: true });
  }, { stepUp: true });
}
