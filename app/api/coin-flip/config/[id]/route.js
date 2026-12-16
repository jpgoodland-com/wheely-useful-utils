import { coinRoute } from "@/lib/coinHttp";
import { deleteConfig } from "@/lib/coinStore";
import { isValidConfigId } from "@/lib/coinConfig";
import { AccessError, AccessNotFoundError } from "@/lib/access/store";

/** DELETE /api/coin-flip/config/:id: the owner (or an org admin) deletes a coin for everyone. */
export function DELETE(req, { params }) {
  return coinRoute(req, "DELETE coin-flip config error", async ({ session, json }) => {
    const { id } = await params;
    if (!isValidConfigId(id)) throw new AccessError("Invalid id");
    if (!(await deleteConfig(session.userId, id))) throw new AccessNotFoundError("Not Found");
    return json({ success: true });
  });
}
