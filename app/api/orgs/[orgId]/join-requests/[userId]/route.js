import { decideJoinRequest } from "@/lib/orgs/store";
import { OrgError } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { recordMetric } from "@/lib/metrics";

/** POST /api/orgs/:orgId/join-requests/:userId { approve: boolean } (admins). */
export function POST(req, { params }) {
  return orgRoute(req, "Decide join request error", async ({ session, body }) => {
    const { orgId, userId } = await params;
    if (typeof body.approve !== "boolean") throw new OrgError("approve must be true or false");
    const result = await decideJoinRequest(orgId, session.userId, userId, body.approve);
    await auditOrg(req, session, orgId, result.approved ? "org.join_approved" : "org.join_denied", { targetUserId: userId });
    // The approver is the one active; the new member is counted as a join.
    if (result.approved) void recordMetric("org.member_joined", { userId: session.userId });
    return json(result);
  }, { body: true });
}
