import { getPlanWithRole, NotFoundError } from "@/lib/capacity/store";
import { parsePlanIds } from "@/lib/capacity/validate";
import { MAX_AGGREGATE_PLANS } from "@/lib/capacity/constants";
import { errorResponse, json, requireSession } from "@/lib/capacity/http";
import { planView } from "@/lib/capacity/views";
import { recordMetric } from "@/lib/metrics";

// GET /api/capacity-plans/aggregate?ids=a,b,c — several plans for the combined view.
// Plans the caller can't access are listed in `inaccessible` rather than failing the request.
export async function GET(req) {
  try {
    const session = await requireSession();
    const ids = parsePlanIds(new URL(req.url).searchParams.get("ids"), MAX_AGGREGATE_PLANS);

    const results = await Promise.all(
      ids.map(async (id) => {
        try {
          const { plan, role } = await getPlanWithRole(id, session.userId);
          return await planView(plan, role);
        } catch (e) {
          if (e instanceof NotFoundError) return { inaccessible: id };
          throw e;
        }
      })
    );
    const plans = results.filter((r) => !r.inaccessible);
    // Only a view that shows at least one plan counts, so stale bookmarks and
    // probes for plans the caller can't see don't inflate the number.
    if (plans.length > 0) void recordMetric("capacity.aggregate_viewed", { userId: session.userId });
    return json({
      plans,
      inaccessible: results.filter((r) => r.inaccessible).map((r) => r.inaccessible),
    });
  } catch (error) {
    return errorResponse(error, "GET aggregate plans error");
  }
}
