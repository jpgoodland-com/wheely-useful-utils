import { accessRoute, auditAccess } from "@/lib/access/http";
import { getSharing, moveAsset } from "@/lib/access/sharing";
import { AccessError } from "@/lib/access/store";

/** POST /api/access/:type/:assetId/move { orgId | null } (recent re-auth): move between personal and org ownership. */
export function POST(req, { params }) {
  return accessRoute(req, "Move error", async ({ session, body, json }) => {
    const { type, assetId } = await params;
    if (body.orgId !== null && typeof body.orgId !== "string") throw new AccessError("orgId must be an organization id or null");
    const asset = await moveAsset(type, assetId, session.userId, body.orgId);
    await auditAccess(req, session, asset, "access.moved", { assetType: type, toOrg: Boolean(body.orgId) });
    return json(await getSharing(type, assetId, session.userId));
  }, { body: true, stepUp: true });
}
