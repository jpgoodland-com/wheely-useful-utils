import { cancelTransfer, startTransfer } from "@/lib/orgs/store";
import { OrgError } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** POST /api/orgs/:orgId/transfer { toUserId } (owner, recent re-auth): offer ownership to a member. */
export function POST(req, { params }) {
  return orgRoute(req, "Start transfer error", async ({ session, body }) => {
    const { orgId } = await params;
    if (typeof body.toUserId !== "string") throw new OrgError("Choose a member");
    const result = await startTransfer(orgId, session.userId, body.toUserId);
    await auditOrg(req, session, orgId, "org.transfer_started", { targetUserId: body.toUserId });
    return json(result, 201);
  }, { body: true, stepUp: true });
}

/** DELETE /api/orgs/:orgId/transfer: the owner withdraws, or the recipient declines. */
export function DELETE(req, { params }) {
  return orgRoute(req, "Cancel transfer error", async ({ session }) => {
    const { orgId } = await params;
    await cancelTransfer(orgId, session.userId);
    await auditOrg(req, session, orgId, "org.transfer_cancelled");
    return json({ success: true });
  });
}
