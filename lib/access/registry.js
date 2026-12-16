/**
 * Every shareable asset type registers its adapter here (a side-effect
 * import of the feature's adapter module). Routes that take an asset type
 * import this file so the registry is complete.
 */
import "@/lib/capacity/store";
import "@/lib/wheels/store";
import "@/lib/coinStore";

export { getAdapter, allAdapters } from "./adapters";
