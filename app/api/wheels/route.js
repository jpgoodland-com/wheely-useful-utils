import { wheelRoute } from "@/lib/wheels/http";
import { createWheel, listWheels, wheelView } from "@/lib/wheels/store";
import { recordMetric } from "@/lib/metrics";

/** GET /api/wheels: wheels the caller owns or that are shared with them (directly, by team or by org). */
export function GET(req) {
  return wheelRoute(req, "GET wheels error", async ({ session, json }) => json(await listWheels(session.userId)));
}

/** POST /api/wheels { name, categories }: at most 25 owned wheels. */
export function POST(req) {
  return wheelRoute(req, "POST wheels error", async ({ session, body, json }) => {
    const wheel = await createWheel(session.userId, { name: body.name, categories: body.categories });
    void recordMetric("wheel.created", { userId: session.userId });
    return json(wheelView(wheel, "owner"));
  }, { body: true, bodyLimit: 32 * 1024 });
}
