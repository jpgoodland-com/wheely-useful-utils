import { addTeamMember } from "@/lib/orgs/teams";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** POST /api/orgs/:orgId/teams/:teamId/members { userId, role? } (org admins, or the team's leads). */
export function POST(req, { params }) {
  return orgRoute(req, "Add team member error", async ({ session, body }) => {
    const { orgId, teamId } = await params;
    const result = await addTeamMember(orgId, teamId, session.userId, body.userId, body.role ?? "member");
    await auditOrg(req, session, orgId, "org.team_member_added", { targetUserId: body.userId, details: { teamId, role: result.role } });
    return json(result, 201);
  }, { body: true });
}
