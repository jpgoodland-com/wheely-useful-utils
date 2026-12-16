import { accessRoute, auditAccess } from "@/lib/access/http";
import { getSharing, share } from "@/lib/access/sharing";
import { recordMetric } from "@/lib/metrics";

/** GET /api/access/:type/:assetId: who it's shared with, and what the caller can do. */
export function GET(req, { params }) {
  return accessRoute(req, "Get sharing error", async ({ session, json }) => {
    const { type, assetId } = await params;
    return json(await getSharing(type, assetId, session.userId));
  });
}

/**
 * PUT /api/access/:type/:assetId
 *   { principal: { type: "user", userId | identifier } | { type: "team", teamId } | { type: "org", orgId }, role: "view" | "edit" }
 */
export function PUT(req, { params }) {
  return accessRoute(req, "Share error", async ({ session, body, json }) => {
    const { type, assetId } = await params;
    const asset = await share(type, assetId, session.userId, body.principal, body.role);
    await auditAccess(req, session, asset, "access.shared", { assetType: type, principal: body.principal?.type, role: body.role });
    const sharing = await getSharing(type, assetId, session.userId);
    if (type === "wheel") void recordMetric("wheel.shared", { userId: session.userId });
    return json(sharing);
  }, { body: true });
}
