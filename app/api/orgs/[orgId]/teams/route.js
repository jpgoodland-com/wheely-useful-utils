import { createTeam, listTeams, normalizeTeamInput } from "@/lib/orgs/teams";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { recordMetric } from "@/lib/metrics";

/** GET /api/orgs/:orgId/teams (members). */
export function GET(req, { params }) {
  return orgRoute(req, "List teams error", async ({ session }) => {
    const { orgId } = await params;
    return json({ teams: await listTeams(orgId, session.userId) });
  });
}

/** POST /api/orgs/:orgId/teams { name, description? } (org admins). */
export function POST(req, { params }) {
  return orgRoute(req, "Create team error", async ({ session, body }) => {
    const { orgId } = await params;
    const team = await createTeam(orgId, session.userId, normalizeTeamInput(body));
    await auditOrg(req, session, orgId, "org.team_created", { details: { teamId: team.teamId } });
    void recordMetric("team.created", { userId: session.userId });
    return json({ team }, 201);
  }, { body: true });
}
