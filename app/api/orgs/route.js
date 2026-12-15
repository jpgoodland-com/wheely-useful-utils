import { createOrg, listMyOrgs } from "@/lib/orgs/store";
import { normalizeCreate } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { consumeSharedLimit } from "@/lib/sharedRateLimit";
import { recordMetric } from "@/lib/metrics";

/** GET /api/orgs: the caller's organizations. */
export function GET(req) {
  return orgRoute(req, "List orgs error", async ({ session }) => json({ orgs: await listMyOrgs(session.userId) }));
}

/** POST /api/orgs { name, slug? }: create an organization owned by the caller. */
export function POST(req) {
  return orgRoute(req, "Create org error", async ({ session, body }) => {
    if (!(await consumeSharedLimit(`org-create:${session.userId}`, 10, 24 * 60 * 60 * 1000)).allowed) {
      return json({ error: "Too many organizations created today" }, 429);
    }
    const org = await createOrg(session.userId, normalizeCreate(body));
    await auditOrg(req, session, org.orgId, "org.created");
    void recordMetric("org.created", { userId: session.userId });
    return json({ orgId: org.orgId, slug: org.slug }, 201);
  }, { body: true });
}
