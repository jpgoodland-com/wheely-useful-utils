import { auditAccess } from "@/lib/access/http";
import { roleAtLeast } from "@/lib/access/roles";
import { share, unshare } from "@/lib/access/sharing";
import { AccessError, AccessForbiddenError } from "@/lib/access/store";
import { sendEmail } from "@/lib/email";
import { escapeHtml } from "@/lib/sanitize";
import { getUserSummaries, resolveUserRef } from "@/lib/userLookup";
import { wheelRoute } from "@/lib/wheels/http";
import { deleteWheel, getWheel, updateCategories, wheelView } from "@/lib/wheels/store";
import { recordMetric } from "@/lib/metrics";

const LEGACY_ROLE = { collaborator: "edit", viewer: "view" };

/** People with direct access, by role; emails only for those who can change sharing. */
async function withPeople(wheel, role, ctx) {
  const view = wheelView(wheel, role, ctx);
  const people = await getUserSummaries([...view.collaborators, ...view.viewers]);
  const showEmail = roleAtLeast(role, "manage");
  const details = (ids) => ids.filter((id) => people[id]).map((id) => {
    const { email, ...rest } = people[id];
    return showEmail ? { ...rest, email } : rest;
  });
  return { ...view, collaboratorDetails: details(view.collaborators), viewerDetails: details(view.viewers) };
}

export function GET(req, { params }) {
  return wheelRoute(req, "GET wheel error", async ({ session, json }) => {
    const { id } = await params;
    const { wheel, role, ctx } = await getWheel(id, session.userId);
    return json(await withPeople(wheel, role, ctx));
  });
}

export function DELETE(req, { params }) {
  return wheelRoute(req, "DELETE wheel error", async ({ session, json }) => {
    const { id } = await params;
    await deleteWheel(id, session.userId);
    return json({ success: true });
  });
}

/**
 * PUT { action, payload }:
 *   updateCategories  payload = categories (edit access)
 *   share             payload = { identifier: email | username, role: "collaborator" | "viewer" }
 *   unshare           payload = { userId }
 * Sharing goes through the access layer; teams and orgs use /api/access/wheel/:id.
 */
export function PUT(req, { params }) {
  return wheelRoute(req, "PUT wheel error", async ({ session, body, json }) => {
    const { id } = await params;
    const { action, payload } = body;

    if (action === "updateCategories") {
      await updateCategories(id, session.userId, payload);
      return json({ success: true });
    }

    if (action === "share") {
      // Permission first, so people without it learn nothing from validation.
      const current = await getWheel(id, session.userId);
      if (!roleAtLeast(current.role, "manage")) throw new AccessForbiddenError("Only the owner can share this wheel");
      const identifier = typeof payload?.identifier === "string" ? payload.identifier.trim() : "";
      if (!identifier || identifier.length > 100) throw new AccessError("Valid user identifier required (max 100 characters)");
      const role = LEGACY_ROLE[payload?.role];
      if (!role) throw new AccessError("Role must be 'collaborator' or 'viewer'");
      const wheel = await share("wheel", id, session.userId, { type: "user", identifier }, role);
      await auditAccess(req, session, wheel, "access.shared", { assetType: "wheel", principal: "user", role });
      const target = await resolveUserRef({ identifier });
      if (target?.email) {
        const recipient = target.fullName || target.username;
        const sender = session.firstName || session.username || "A user";
        await sendEmail({
          to: target.email,
          subject: "A wheel has been shared with you!",
          text: `Hello ${recipient},\n\n${sender} has shared their wheel "${wheel.name}" with you as a ${payload.role}.\n\nLog in to your dashboard to see it!`,
          html: `<p>Hello ${escapeHtml(recipient)},</p><p><strong>${escapeHtml(sender)}</strong> has shared their wheel "<strong>${escapeHtml(wheel.name)}</strong>" with you as a ${escapeHtml(payload.role)}.</p><p>Log in to your dashboard to see it!</p>`,
        });
      }
      void recordMetric("wheel.shared", { userId: session.userId });
      return json({ success: true, message: `Shared successfully with ${identifier}` });
    }

    if (action === "unshare") {
      const targetId = typeof payload?.userId === "string" ? payload.userId : "";
      if (!targetId) throw new AccessError("Target user ID required");
      const wheel = await unshare("wheel", id, session.userId, `USER#${targetId}`);
      await auditAccess(req, session, wheel, "access.unshared", { assetType: "wheel", principal: "user" });
      return json({ success: true, message: "User removed from sharing" });
    }

    throw new AccessError("Invalid action");
  }, { body: true, bodyLimit: 32 * 1024 });
}
