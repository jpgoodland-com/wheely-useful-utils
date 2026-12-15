import { NextResponse } from "next/server";
import { docClient, TableNames } from "@/lib/dynamodb";
import { DeleteCommand } from "@aws-sdk/lib-dynamodb";
import { getSession, requireRecentAuth } from "@/lib/session";
import { clearSessionCookie, revokeAllSessions } from "@/lib/sessions/store";
import { recordAudit } from "@/lib/audit";
import { deleteAllOrgData, getOrgDeletionReview } from "@/lib/orgs/store";
import { normalizeOrgDecisions, OrgError } from "@/lib/orgs/validate";
import { orgErrorResponse } from "@/lib/orgs/http";
import { sendEmail } from "@/lib/email";
import { escapeHtml } from "@/lib/sanitize";
import { deleteAllCoinData } from "@/lib/coinStore";
import { deleteAllWheelData } from "@/lib/wheels/store";
import { onUserDeleted } from "@/lib/access/lifecycle";
import { readJsonLimited } from "@/lib/requestBody";
import { deleteAllCapacityData, DecisionRequiredError, ConflictError } from "@/lib/capacity/store";
import { CapacityError, normalizeDeletionDecisions } from "@/lib/capacity/validate";
import { logError } from "@/lib/errorLog";

export async function DELETE(req) {
  try {
    const session = await getSession();
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Irreversible, so the user must have confirmed who they are recently.
    const stepUp = requireRecentAuth(session);
    if (stepUp) return stepUp;

    const { userId, username, email } = session;

    const { body, error: bodyError } = await readJsonLimited(req, 16 * 1024);
    if (bodyError) return bodyError;

    // 0. Capacity plans first: owned plans other people can edit need a
    // transfer-or-delete decision, and transfers must succeed before anything
    // else is deleted.
    let decisions;
    try {
      decisions = normalizeDeletionDecisions(body?.capacityPlanDecisions);
    } catch (error) {
      if (error instanceof CapacityError) return NextResponse.json({ error: error.message }, { status: 400 });
      throw error;
    }
    // Organizations: owned orgs with other members need a transfer-or-delete
    // decision too. Checked before anything is deleted, so a missing
    // decision changes nothing.
    let orgDecisions;
    try {
      orgDecisions = normalizeOrgDecisions(body?.orgDecisions);
    } catch (error) {
      if (error instanceof OrgError) return NextResponse.json({ error: error.message }, { status: 400 });
      throw error;
    }
    const orgReview = await getOrgDeletionReview(userId);
    const undecided = orgReview.needsDecision.filter((o) => {
      const d = orgDecisions[o.orgId];
      return !(d?.action === "delete" || (d?.action === "transfer" && o.candidates.some((c) => c.userId === d.newOwnerId)));
    });
    if (undecided.length) {
      return NextResponse.json({ error: "Choose what happens to organizations you own that have other members", orgsRequiringDecision: undecided }, { status: 409 });
    }

    let capacity;
    try {
      capacity = await deleteAllCapacityData(userId, decisions);
    } catch (error) {
      if (error instanceof DecisionRequiredError) {
        return NextResponse.json({ error: error.message, plansRequiringDecision: error.plans }, { status: 409 });
      }
      if (error instanceof CapacityError || error instanceof ConflictError) {
        return NextResponse.json({ error: error.message }, { status: 409 });
      }
      throw error;
    }

    let orgs;
    try {
      orgs = await deleteAllOrgData(userId, orgDecisions);
      // Org-owned plans the user looked after: handed to the org's owner when
      // they left, or personal again if they deleted the org; remove those.
      await deleteAllCapacityData(userId, {}, { force: true });
    } catch (error) {
      return orgErrorResponse(error, "Account deletion (organizations)");
    }

    // 1. Wheels: personal ones are deleted, and shares to this account removed
    // (org wheels were handed over when the user left their orgs).
    const { wheelsDeleted } = await deleteAllWheelData(userId);
    await onUserDeleted(userId);

    // 2b. Delete coin flip configurations and history
    await deleteAllCoinData(userId);

    // Sign out every device before the account disappears.
    await revokeAllSessions(userId);
    await recordAudit(req, { action: "account.deleted", actorUserId: userId, details: { wheelsDeleted, orgsTransferred: orgs.orgsTransferred, orgsDeleted: orgs.orgsDeleted } });

    // 3. Delete the main user record
    await docClient.send(new DeleteCommand({
      TableName: TableNames.Users,
      Key: { PK: `USER#${userId}` }
    }));

    // 3. Delete the username pointer record
    if (username) {
      await docClient.send(new DeleteCommand({
        TableName: TableNames.Users,
        Key: { PK: `USER#USERNAME#${username.toLowerCase()}` }
      }));
    }

    // 4. Log the deletion for compliance
    console.info(JSON.stringify({
      event: "ACCOUNT_DELETED",
      userId: userId,
      username: username,
      wheelsDeleted,
      capacityPlansDeleted: capacity.plansDeleted,
      capacityPlansTransferred: capacity.plansTransferred,
      timestamp: new Date().toISOString()
    }));

    // 5. Send confirmation email
    if (email) {
      await sendEmail({
        to: email,
        subject: "Account Deletion Confirmation",
        text: `Hello ${username || ''},\n\nThis is a confirmation that your account and all associated data have been permanently deleted from Spin the Wheel!\n\nIf you did not request this, please contact support immediately.`,
        html: `<p>Hello ${escapeHtml(username || '')},</p><p>This is a confirmation that your account and all associated data have been permanently deleted from <strong>Spin the Wheel!</strong></p><p>If you did not request this, please contact support immediately.</p>`,
      });
    }

    // 6. Clear the session cookie
    const response = NextResponse.json({ success: true, message: "Account and associated data successfully deleted." });
    return clearSessionCookie(response);
  } catch (error) {
    logError("account_deletion_failed", error);
    return NextResponse.json({ error: "Internal server error during account deletion" }, { status: 500 });
  }
}
