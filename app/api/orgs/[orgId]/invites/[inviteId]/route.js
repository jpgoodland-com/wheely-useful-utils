import { revokeInvite } from "@/lib/orgs/store";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** DELETE /api/orgs/:orgId/invites/:inviteId (admins). */
export function DELETE(req, { params }) {
  return orgRoute(req, "Revoke invite error", async ({ session }) => {
    const { orgId, inviteId } = await params;
    const invite = await revokeInvite(orgId, session.userId, inviteId);
    await auditOrg(req, session, orgId, "org.invite_revoked", { details: { kind: invite.kind } });
    return json({ success: true });
  });
}
