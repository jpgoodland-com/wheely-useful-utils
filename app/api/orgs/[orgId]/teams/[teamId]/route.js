import { deleteTeam, getTeam, normalizeTeamInput, updateTeam } from "@/lib/orgs/teams";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";

/** GET /api/orgs/:orgId/teams/:teamId (members): the team and its members. */
export function GET(req, { params }) {
  return orgRoute(req, "Get team error", async ({ session }) => {
    const { orgId, teamId } = await params;
    return json(await getTeam(orgId, teamId, session.userId));
  });
}

/** PATCH /api/orgs/:orgId/teams/:teamId { name?, description? } (org admins). */
export function PATCH(req, { params }) {
  return orgRoute(req, "Update team error", async ({ session, body }) => {
    const { orgId, teamId } = await params;
    const team = await updateTeam(orgId, teamId, session.userId, normalizeTeamInput(body, { partial: true }));
    await auditOrg(req, session, orgId, "org.team_updated", { details: { teamId } });
    return json({ team });
  }, { body: true });
}

/** DELETE /api/orgs/:orgId/teams/:teamId (org admins). */
export function DELETE(req, { params }) {
  return orgRoute(req, "Delete team error", async ({ session }) => {
    const { orgId, teamId } = await params;
    await deleteTeam(orgId, teamId, session.userId);
    await auditOrg(req, session, orgId, "org.team_deleted", { details: { teamId } });
    return json({ success: true });
  });
}
