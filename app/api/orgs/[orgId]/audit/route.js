import { requireMember } from "@/lib/orgs/store";
import { decodeCursor, encodeCursor, listAudit } from "@/lib/audit";
import { json, orgRoute } from "@/lib/orgs/http";

/** GET /api/orgs/:orgId/audit?cursor= (admins): the organization's audit log, newest first. */
export function GET(req, { params }) {
  return orgRoute(req, "Org audit error", async ({ session }) => {
    const { orgId } = await params;
    await requireMember(orgId, session.userId, "admin");
    const scope = `org#${orgId}`;
    const { records, next } = await listAudit(scope, { limit: 50, before: decodeCursor(new URL(req.url).searchParams.get("cursor"), scope) });
    return json({ records: records.map(({ scope: _s, ...r }) => r), next: encodeCursor(next) });
  });
}
