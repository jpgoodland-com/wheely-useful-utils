/**
 * Asset types that can be shared. Each feature registers an adapter:
 *
 *   type          "plan" | "wheel" | "coin" | "host"
 *   table()       DynamoDB table holding the asset item
 *   key(id)       its key
 *   idOf(asset)   the asset's id
 *   idPattern     accepted ids (anything else is "not found")
 *   name(asset)   display name
 *   limits        { users, teams } maximum direct user and team grants
 *   shareMinRole  role needed to change sharing ("edit", "manage" or "owner")
 *   canMove       whether it can move between personal and org ownership
 *
 * Optional hooks:
 *   normalize(item)          reads items stored in an older shape (wheels' arrays)
 *   indexUsers: false        no USER# rows in WheelApp_Access (plans keep their own index)
 *   sideItems(before, after, { system })
 *                            extra transaction items for each mutateAsset change
 *   assetIdsForUser(userId)  direct grants for types with indexUsers: false
 *   onMoveOut(asset)         transforms an asset when moved from an org to personal space
 *
 * Adapters live next to their feature's store (lib/capacity/store.js,
 * lib/wheels/store.js, lib/coinStore.js), which lib/access/registry.js imports.
 */
const adapters = new Map();
const lifecycleHandlers = {
  onTeamDeleted: new Map(),
  beforeOrgPurge: new Map(),
};

export function registerAdapter(adapter) {
  adapters.set(adapter.type, adapter);
  return adapter;
}

export function getAdapter(type) {
  return adapters.get(type) || null;
}

export function allAdapters() {
  return [...adapters.values()];
}

/**
 * Registers a feature-specific lifecycle handler by event and key (idempotent
 * on re-registration). Features register here from their own store modules so
 * lib/access/lifecycle.js and org call sites stay feature-agnostic.
 */
export function registerLifecycleHandler(event, key, handler) {
  const bucket = lifecycleHandlers[event];
  if (!bucket) throw new Error(`Unknown lifecycle event: ${event}`);
  bucket.set(key, handler);
}

export function lifecycleHandlersFor(event) {
  return [...(lifecycleHandlers[event]?.values() || [])];
}
