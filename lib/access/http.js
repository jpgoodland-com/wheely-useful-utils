import { NextResponse } from "next/server";
import { getSession, requireRecentAuth } from "@/lib/session";
import { readJsonLimited } from "@/lib/requestBody";
import { isSafePlainObject } from "@/lib/objectGuard";
import { recordAudit } from "@/lib/audit";
import { TxCancelled } from "@/lib/dynamo/tx";
import { AccessConflictError, AccessError, AccessForbiddenError, AccessNotFoundError } from "./store";
import { logError } from "@/lib/errorLog";
import { extractTraceId } from "@/lib/logSanitize";
import { getTraceId, runWithTraceId } from "@/lib/traceContext";
import "./registry";

const json = (body, status = 200) => NextResponse.json(body, { status });

/** Like orgRoute: session (+ optional step-up), small JSON body, error mapping. */
export async function accessRoute(req, label, handler, { body: wantsBody = false, stepUp = false, bodyLimit = 8 * 1024 } = {}) {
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
        const parsed = await readJsonLimited(req, bodyLimit);
        if (parsed.error) return parsed.error;
        if (!isSafePlainObject(parsed.body)) return json({ error: "Invalid request body" }, 400);
        body = parsed.body;
      }
      return await handler({ session, body, json });
    } catch (e) {
      if (e instanceof AccessError) return json({ error: e.message }, 400);
      if (e instanceof AccessForbiddenError) return json({ error: e.message }, 403);
      if (e instanceof AccessNotFoundError) return json({ error: e.message }, 404);
      if (e instanceof AccessConflictError || e instanceof TxCancelled) return json({ error: e.message || "Conflict" }, 409);
      logError("route_failed", e, { route: label });
      return json({ error: "Internal Error" }, 500);
    }
  });
}

/** Audits under the asset's org (for org-owned assets) or its owner. */
export function auditAccess(req, session, asset, action, details) {
  return recordAudit(req, {
    action,
    actorUserId: session.userId,
    scope: asset.orgId ? `org#${asset.orgId}` : `user#${asset.ownerId}`,
    details,
  });
}
