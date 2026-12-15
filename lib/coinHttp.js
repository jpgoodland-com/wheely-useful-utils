import { accessRoute } from "@/lib/access/http";
import { AccessConflictError, AccessError } from "@/lib/access/store";
import { ConfigError } from "@/lib/coinConfig";
import { ConflictError } from "@/lib/coinStore";

/** accessRoute for coin routes: invalid configs are 400s and lost races 409s. */
export function coinRoute(req, label, handler, options) {
  return accessRoute(req, label, async (ctx) => {
    try {
      return await handler(ctx);
    } catch (e) {
      if (e instanceof ConfigError) throw new AccessError(e.message);
      if (e instanceof ConflictError) throw new AccessConflictError("Please retry");
      throw e;
    }
  }, options);
}
