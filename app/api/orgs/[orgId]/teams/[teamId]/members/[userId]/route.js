import { removeTeamMember, setTeamRole } from "@/lib/orgs/teams";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** PATCH /api/orgs/:orgId/teams/:teamId/members/:userId { role } (org admins). */
export function PATCH(req, { params }) {
  return orgRoute(req, "Team role error", async ({ session, body }) => {
    const { orgId, teamId, userId } = await params;
    const result = await setTeamRole(orgId, teamId, session.userId, userId, body.role);
    await auditOrg(req, session, orgId, "org.team_role_changed", { targetUserId: userId, details: { teamId, from: result.previousRole, to: result.role } });
    return json({ userId, role: result.role });
  }, { body: true });
}

/** DELETE /api/orgs/:orgId/teams/:teamId/members/:userId (admins, the team's leads, or yourself). */
export function DELETE(req, { params }) {
  return orgRoute(req, "Remove team member error", async ({ session }) => {
    const { orgId, teamId, userId } = await params;
    await removeTeamMember(orgId, teamId, session.userId, userId);
    await auditOrg(req, session, orgId, "org.team_member_removed", { targetUserId: userId, details: { teamId } });
    return json({ success: true });
  });
}
