import { coinRoute } from "@/lib/coinHttp";
import { saveConfig } from "@/lib/coinStore";
import { recordMetric } from "@/lib/metrics";

// Two images (~44 KB base64 each at the 32 KB cap) + metadata, with headroom
// for a raw upload before it is re-encoded.
const MAX_BODY_BYTES = 200 * 1024;

/** PUT /api/coin-flip/config: create a coin (no id) or update one you can edit. */
export function PUT(req) {
  return coinRoute(req, "PUT coin-flip config error", async ({ session, body, json }) => {
    const saved = await saveConfig(session.userId, body);
    // No id means a new coin (saveConfig's create path).
    if (body.id === undefined || body.id === null) void recordMetric("coin.created", { userId: session.userId });
    return json(saved);
  }, { body: true, bodyLimit: MAX_BODY_BYTES });
}
