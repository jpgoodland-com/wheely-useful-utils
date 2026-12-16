import { listMembers } from "@/lib/orgs/store";
import { json, orgRoute } from "@/lib/orgs/http";

/** GET /api/orgs/:orgId/members (members; emails only for admins). */
export function GET(req, { params }) {
  return orgRoute(req, "List members error", async ({ session }) => {
    const { orgId } = await params;
    return json({ members: await listMembers(orgId, session.userId) });
  });
}
