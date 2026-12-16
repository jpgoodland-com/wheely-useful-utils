import { NextResponse } from "next/server";
import { getSession, requireRecentAuth } from "@/lib/session";
import { readJsonLimited } from "@/lib/requestBody";
import { isSafePlainObject } from "@/lib/objectGuard";
import { recordAudit } from "@/lib/audit";
import { TxCancelled } from "@/lib/dynamo/tx";
import { OrgDecisionRequiredError } from "./store";
import { OrgConflictError, OrgError, OrgForbiddenError, OrgNotFoundError } from "./validate";
import { logError } from "@/lib/errorLog";
import { extractTraceId } from "@/lib/logSanitize";
import { getTraceId, runWithTraceId } from "@/lib/traceContext";

export const json = (body, status = 200) => NextResponse.json(body, { status });

/**
 * Runs an org route: requires a session (and a recent re-auth when
 * `stepUp`), parses a small JSON body for writes, and maps org errors to
 * 400/403/404/409, hiding anything else behind a 500.
 */
export async function orgRoute(req, label, handler, { stepUp = false, body: wantsBody = false } = {}) {
  const traceId = extractTraceId(req?.headers) ?? getTraceId();
  return runWithTraceId(traceId, async () => {
    try {
      const session = await getSession();
      if (!session) return json({ error: "Unauthorized" }, 401);
      if (stepUp) {
        const needed = requireRecentAuth(session);
        if (needed) return needed;
      }
      let body = {};
      if (wantsBody) {
        const parsed = await readJsonLimited(req, 8 * 1024);
        if (parsed.error) return parsed.error;
        if (!isSafePlainObject(parsed.body)) return json({ error: "Invalid request body" }, 400);
        body = parsed.body;
      }
      return await handler({ session, body });
    } catch (e) {
      return orgErrorResponse(e, label);
    }
  });
}

export function orgErrorResponse(e, label) {
  if (e instanceof OrgError) return json({ error: e.message }, 400);
  if (e instanceof OrgForbiddenError) return json({ error: e.message }, 403);
  if (e instanceof OrgNotFoundError) return json({ error: e.message }, 404);
  if (e instanceof OrgConflictError) return json({ error: e.message, ...e.details }, 409);
  if (e instanceof OrgDecisionRequiredError) return json({ error: e.message, orgsRequiringDecision: e.orgs }, 409);
  if (e instanceof TxCancelled) return json({ error: "That changed at the same time; please try again" }, 409);
  logError("route_failed", e, { route: label });
  return json({ error: "Internal Error" }, 500);
}

/** Audit an org action under the org's own scope (readable by its admins). */
export function auditOrg(req, session, orgId, action, extra = {}) {
  return recordAudit(req, { action, actorUserId: session.userId, scope: `org#${orgId}`, ...extra });
}
