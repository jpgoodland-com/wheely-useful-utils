import { deleteOrg, getOrgView, updateOrgSettings } from "@/lib/orgs/store";
import { getOrgDetails } from "@/lib/orgs/details";
import { normalizeSettings } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { logSecurityEvent } from "@/lib/securityLog";

/** GET /api/orgs/:orgId[?include=details]: the org, the caller's role, any pending transfer, and (with include=details) the page lists. */
export function GET(req, { params }) {
  return orgRoute(req, "Get org error", async ({ session }) => {
    const { orgId } = await params;
    if (new URL(req.url).searchParams.get("include") === "details") {
      return json(await getOrgDetails(orgId, session.userId));
    }
    return json(await getOrgView(orgId, session.userId));
  });
}

/** PATCH /api/orgs/:orgId { name?, joinPolicy? } (admins). */
export function PATCH(req, { params }) {
  return orgRoute(req, "Update org error", async ({ session, body }) => {
    const { orgId } = await params;
    const patch = normalizeSettings(body);
    await updateOrgSettings(orgId, session.userId, patch);
    await auditOrg(req, session, orgId, "org.updated", { details: { name: patch.name !== undefined, joinPolicy: patch.joinPolicy, externalSharing: patch.externalSharing } });
    return json(await getOrgView(orgId, session.userId));
  }, { body: true });
}

/** DELETE /api/orgs/:orgId { confirmName } (owner, recent re-auth): soft delete for 30 days. */
export function DELETE(req, { params }) {
  return orgRoute(req, "Delete org error", async ({ session, body }) => {
    const { orgId } = await params;
    const org = await deleteOrg(orgId, session.userId, body.confirmName);
    await auditOrg(req, session, orgId, "org.deleted");
    logSecurityEvent("org_deleted", { orgId });
    return json({ deletedAt: org.deletedAt, purgeAfter: org.purgeAfter });
  }, { body: true, stepUp: true });
}
