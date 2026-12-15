import { coinRoute } from "@/lib/coinHttp";
import { setActive } from "@/lib/coinStore";
import { AccessError, AccessNotFoundError } from "@/lib/access/store";

/** PUT /api/coin-flip/active { id }: toss with a preset or any coin you can use. */
export function PUT(req) {
  return coinRoute(req, "PUT coin-flip active error", async ({ session, body, json }) => {
    if (typeof body.id !== "string") throw new AccessError("Invalid id");
    if (!(await setActive(session.userId, body.id))) throw new AccessNotFoundError("Not Found");
    return json({ activeId: body.id });
  }, { body: true, bodyLimit: 1024 });
}
