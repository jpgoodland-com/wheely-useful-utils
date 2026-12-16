import { listMembers } from "@/lib/orgs/store";
import { listTeams } from "@/lib/orgs/teams";
import { json, orgRoute } from "@/lib/orgs/http";

const MAX_RESULTS = 20;

/**
 * GET /api/orgs/:orgId/directory?q= (members): people and teams in this
 * organization matching `q`, for the share picker. Searching is limited to
 * the caller's own org, so it can't be used to list users across the
 * platform (security plan H8). Emails come back only for org admins.
 */
export function GET(req, { params }) {
  return orgRoute(req, "Org directory error", async ({ session }) => {
    const { orgId } = await params;
    const q = (new URL(req.url).searchParams.get("q") || "").trim().toLowerCase().slice(0, 64);
    const [members, teams] = await Promise.all([listMembers(orgId, session.userId), listTeams(orgId, session.userId)]);
    const match = (...fields) => !q || fields.some((f) => f && f.toLowerCase().includes(q));
    return json({
      people: members
        .filter((m) => m.userId !== session.userId && match(m.fullName, m.username, m.email))
        .slice(0, MAX_RESULTS)
        .map(({ userId, fullName, username, email }) => ({ userId, fullName, username, ...(email ? { email } : {}) })),
      teams: teams.filter((t) => match(t.name)).slice(0, MAX_RESULTS).map(({ teamId, name, memberCount }) => ({ teamId, name, memberCount })),
    });
  });
}
