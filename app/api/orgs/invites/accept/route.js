import { acceptInvite, previewInvite } from "@/lib/orgs/store";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { consumeSharedLimit } from "@/lib/sharedRateLimit";
import { recordMetric } from "@/lib/metrics";

const tokenFrom = (req) => new URL(req.url).searchParams.get("token");

/** GET /api/orgs/invites/accept?token=: who's inviting, before accepting (signed in). */
export function GET(req) {
  return orgRoute(req, "Preview invite error", async ({ session }) => {
    if (!(await consumeSharedLimit(`org-invite-check:${session.userId}`, 30, 15 * 60 * 1000)).allowed) {
      return json({ error: "Too many attempts. Please try again later." }, 429);
    }
    return json(await previewInvite(tokenFrom(req)));
  });
}

/** POST /api/orgs/invites/accept { token }: join the organization. */
export function POST(req) {
  return orgRoute(req, "Accept invite error", async ({ session, body }) => {
    if (!(await consumeSharedLimit(`org-invite-check:${session.userId}`, 30, 15 * 60 * 1000)).allowed) {
      return json({ error: "Too many attempts. Please try again later." }, 429);
    }
    const result = await acceptInvite(body.token, session);
    if (!result.alreadyMember) {
      await auditOrg(req, session, result.orgId, "org.member_joined", { details: { role: result.role, via: "invite" } });
      void recordMetric("org.member_joined", { userId: session.userId });
    }
    return json(result);
  }, { body: true });
}
