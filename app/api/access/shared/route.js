import { accessRoute } from "@/lib/access/http";
import { sharedWithMe } from "@/lib/access/sharing";
import { getAdapter } from "@/lib/access/registry";

/** GET /api/access/shared?type=: things other people own that you can use. */
export function GET(req) {
  return accessRoute(req, "Shared with me error", async ({ session, json }) => {
    const type = new URL(req.url).searchParams.get("type");
    if (type && !getAdapter(type)) return json({ items: [] });
    return json({ items: await sharedWithMe(session.userId, type || null) });
  });
}
