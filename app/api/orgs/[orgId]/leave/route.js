import { leaveOrg } from "@/lib/orgs/store";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** POST /api/orgs/:orgId/leave: the owner must transfer ownership first (409 requiresTransfer). */
export function POST(req, { params }) {
  return orgRoute(req, "Leave org error", async ({ session }) => {
    const { orgId } = await params;
    await leaveOrg(orgId, session.userId);
    await auditOrg(req, session, orgId, "org.member_left");
    return json({ success: true });
  });
}
