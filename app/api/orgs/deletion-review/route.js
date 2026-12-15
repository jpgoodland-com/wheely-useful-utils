import { getOrgDeletionReview } from "@/lib/orgs/store";
import { json, orgRoute } from "@/lib/orgs/http";

/** GET /api/orgs/deletion-review: what deleting the account does to the caller's organizations. */
export function GET(req) {
  return orgRoute(req, "Org deletion review error", async ({ session }) => json(await getOrgDeletionReview(session.userId)));
}
