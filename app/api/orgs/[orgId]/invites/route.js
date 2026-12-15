import { createInvite, getOrgView, listInvites } from "@/lib/orgs/store";
import { INVITES_PER_ORG_PER_DAY, normalizeInvite } from "@/lib/orgs/validate";
import { auditOrg, json, orgRoute } from "@/lib/orgs/http";
import { consumeSharedLimit } from "@/lib/sharedRateLimit";
import { sendEmail } from "@/lib/email";
import { escapeHtml } from "@/lib/sanitize";
import { getTrustedBaseUrl } from "@/lib/url";
import { logError } from "@/lib/errorLog";

/** GET /api/orgs/:orgId/invites (admins): pending invitations and join links. */
export function GET(req, { params }) {
  return orgRoute(req, "List invites error", async ({ session }) => {
    const { orgId } = await params;
    return json({ invites: await listInvites(orgId, session.userId) });
  });
}

/**
 * POST /api/orgs/:orgId/invites { email?, role, expiresInDays?, maxUses? } (admins)
 * With `email`: emails a single-use invitation for that address. Without it:
 * returns a join link. The link token is only returned once.
 */
export function POST(req, { params }) {
  return orgRoute(req, "Create invite error", async ({ session, body }) => {
    const { orgId } = await params;
    const input = normalizeInvite(body);
    if (!(await consumeSharedLimit(`org-invites:${orgId}`, INVITES_PER_ORG_PER_DAY, 24 * 60 * 60 * 1000)).allowed) {
      return json({ error: `An organization can send at most ${INVITES_PER_ORG_PER_DAY} invitations a day` }, 429);
    }
    const { token, invite } = await createInvite(orgId, session.userId, input);
    const link = `${getTrustedBaseUrl(req)}/orgs/join?token=${token}`;
    await auditOrg(req, session, orgId, "org.invite_created", { details: { kind: invite.kind, role: invite.role } });

    if (invite.kind === "email") {
      const { org } = await getOrgView(orgId, session.userId);
      const inviter = session.firstName ? `${session.firstName} ${session.lastName || ""}`.trim() : session.username;
      await sendEmail({
        to: invite.email,
        subject: `You're invited to join ${org.name}`,
        text: `${inviter} invited you to join ${org.name} on Wheely Useful Utils as ${invite.role === "admin" ? "an admin" : "a member"}.\n\nSign in with this email address and open:\n\n${link}\n\nThe invitation expires on ${invite.expiresAt.slice(0, 10)}. If you weren't expecting it, you can ignore this email.`,
        html: `<p>${escapeHtml(inviter)} invited you to join <strong>${escapeHtml(org.name)}</strong> on Wheely Useful Utils as ${invite.role === "admin" ? "an admin" : "a member"}.</p><p>Sign in with this email address and <a href="${link}">accept the invitation</a>.</p><p>The invitation expires on ${invite.expiresAt.slice(0, 10)}. If you weren't expecting it, you can ignore this email.</p>`,
      }).catch((e) => logError("org_invite_email_failed", e));
      return json({ invite }, 201);
    }
    return json({ invite, link }, 201);
  }, { body: true });
}
