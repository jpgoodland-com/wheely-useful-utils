import { changeRole, removeMember } from "@/lib/orgs/store";
import { normalizeRole } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { requireRecentAuth } from "@/lib/session";
import { logSecurityEvent } from "@/lib/securityLog";

/** PATCH /api/orgs/:orgId/members/:userId { role } (owner). Promotion to admin needs a recent re-auth. */
export function PATCH(req, { params }) {
  return orgRoute(req, "Change role error", async ({ session, body }) => {
    const { orgId, userId } = await params;
    const role = normalizeRole(body.role);
    if (role === "admin") {
      const needed = requireRecentAuth(session);
      if (needed) return needed;
    }
    const result = await changeRole(orgId, session.userId, userId, role);
    if (result.previousRole) {
      await auditOrg(req, session, orgId, "org.role_changed", { targetUserId: userId, details: { from: result.previousRole, to: role } });
    }
    return json({ userId, role });
  }, { body: true });
}

/** DELETE /api/orgs/:orgId/members/:userId (admins; only the owner removes admins). */
export function DELETE(req, { params }) {
  return orgRoute(req, "Remove member error", async ({ session }) => {
    const { orgId, userId } = await params;
    const removed = await removeMember(orgId, session.userId, userId);
    await auditOrg(req, session, orgId, "org.member_removed", { targetUserId: userId, details: { role: removed.role } });
    logSecurityEvent("org_member_removed", { orgId });
    return json({ success: true });
  });
}
