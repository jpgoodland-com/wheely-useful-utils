import { accessRoute } from "@/lib/access/http";
import { AccessError } from "@/lib/access/store";
import { WheelError } from "./validate";

/** accessRoute for wheel routes: wheel validation errors are 400s too. */
export function wheelRoute(req, label, handler, options) {
  return accessRoute(req, label, async (ctx) => {
    try {
      return await handler(ctx);
    } catch (e) {
      if (e instanceof WheelError) throw new AccessError(e.message);
      throw e;
    }
  }, options);
}
