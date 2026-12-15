import { listJoinRequests } from "@/lib/orgs/store";
import { json, orgRoute } from "@/lib/orgs/http";

/** GET /api/orgs/:orgId/join-requests (admins). */
export function GET(req, { params }) {
  return orgRoute(req, "List join requests error", async ({ session }) => {
    const { orgId } = await params;
    return json({ requests: await listJoinRequests(orgId, session.userId) });
  });
}
