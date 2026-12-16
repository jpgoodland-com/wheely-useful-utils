import { coinRoute } from "@/lib/coinHttp";
import { getCoinState } from "@/lib/coinStore";
import { PRESETS, MAX_CUSTOM_CONFIGS } from "@/lib/coinConfig";

/** GET /api/coin-flip: presets, the coins the user owns or can use, the active coin and history. */
export function GET(req) {
  return coinRoute(req, "GET coin-flip error", async ({ session, json }) => {
    const state = await getCoinState(session.userId);
    return json({ ...state, presets: PRESETS, maxCustomConfigs: MAX_CUSTOM_CONFIGS });
  });
}
