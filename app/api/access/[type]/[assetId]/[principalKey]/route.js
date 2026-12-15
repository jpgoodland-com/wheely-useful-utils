import { accessRoute, auditAccess } from "@/lib/access/http";
import { getSharing, unshare } from "@/lib/access/sharing";

/** DELETE /api/access/:type/:assetId/:principalKey (USER#id | TEAM#id | ORG#id). Removing yourself is always allowed. */
export function DELETE(req, { params }) {
  return accessRoute(req, "Unshare error", async ({ session, json }) => {
    const { type, assetId, principalKey } = await params;
    const key = decodeURIComponent(principalKey);
    const asset = await unshare(type, assetId, session.userId, key);
    await auditAccess(req, session, asset, "access.unshared", { assetType: type, principal: key.split("#")[0].toLowerCase() });
    if (key === `USER#${session.userId}`) return json({ removed: true });
    return json(await getSharing(type, assetId, session.userId));
  });
}
