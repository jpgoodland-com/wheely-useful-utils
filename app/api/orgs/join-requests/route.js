import { requestToJoin } from "@/lib/orgs/store";
import { normalizeSlug } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { consumeSharedLimit } from "@/lib/sharedRateLimit";

/** POST /api/orgs/join-requests { slug, message? }: ask to join an org that accepts requests. */
export function POST(req) {
  return orgRoute(req, "Join request error", async ({ session, body }) => {
    if (!(await consumeSharedLimit(`org-join-request:${session.userId}`, 10, 60 * 60 * 1000)).allowed) {
      return json({ error: "Too many requests. Please try again later." }, 429);
    }
    const result = await requestToJoin(normalizeSlug(body.slug), session.userId, body.message);
    await auditOrg(req, session, result.orgId, "org.join_requested");
    return json({ orgName: result.orgName }, 201);
  }, { body: true });
}
