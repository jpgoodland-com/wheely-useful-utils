import { wheelRoute } from "@/lib/wheels/http";
import { spinWheel } from "@/lib/wheels/store";
import { recordMetric } from "@/lib/metrics";

/** POST /api/wheels/:id/spin { count? }: the server picks the winners; anyone who can view the wheel may spin. */
export function POST(req, { params }) {
  return wheelRoute(req, "Spin error", async ({ session, body, json }) => {
    const { id } = await params;
    const result = await spinWheel(id, session.userId, body.count);
    void recordMetric("wheel.spun", { userId: session.userId });
    return json(result);
  }, { body: true });
}
