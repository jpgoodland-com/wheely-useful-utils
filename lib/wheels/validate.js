// Pure validation for wheel names and categories (client-safe).

export const MAX_OWNED_WHEELS = 25;
export const MAX_CATEGORIES = 50;
export const MAX_WHEEL_SHARES = 50;

export class WheelError extends Error {}

const MAX_WEIGHT = 10000;

export function normalizeName(name) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    throw new WheelError("Wheel name must be between 1 and 100 characters");
  }
  return name.trim();
}

function validWeight(weight) {
  return weight === undefined || (Number.isFinite(weight) && weight > 0 && weight <= MAX_WEIGHT);
}

/** New categories: copies known fields, fills defaults and gives each an id. */
export function normalizeNewCategories(categories, newId) {
  if (!Array.isArray(categories) || categories.length > MAX_CATEGORIES) {
    throw new WheelError(`Categories must be an array with up to ${MAX_CATEGORIES} items`);
  }
  return categories.map((c, i) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw invalidCategory();
    if (c.name !== undefined && c.name !== "" && (typeof c.name !== "string" || c.name.length > 50)) throw invalidCategory();
    if (!validWeight(c.weight)) throw invalidCategory();
    if (c.color !== undefined && c.color !== "" && (typeof c.color !== "string" || c.color.length > 30)) throw invalidCategory();
    return { id: newId(), name: c.name || `Category ${i + 1}`, weight: c.weight || 10, color: c.color || "#ffffff" };
  });
}

/**
 * Single category sanitiser for wheel views, spin responses, and team-wheel
 * endpoints (from-team, refresh-team). Allowlist-based so `memberId` is only
 * emitted when explicitly allowed.
 */
export function sanitizeCategory(cat, { includeMemberId = false } = {}) {
  const out = {
    id: cat.id,
    name: cat.name,
    weight: cat.weight,
  };
  if (cat.color !== undefined) out.color = cat.color;
  if (cat.selectedCount !== undefined) out.selectedCount = cat.selectedCount;
  if (includeMemberId && typeof cat.memberId === "string" && cat.memberId) {
    out.memberId = cat.memberId;
  }
  return out;
}

export function sanitizeCategories(categories, options) {
  return Array.isArray(categories) ? categories.map((c) => sanitizeCategory(c, options)) : [];
}

/**
 * An edited category list. Ids are kept (or created) and must be unique; the
 * spin counter only accepts a non-negative integer. Client-sent `memberId` is
 * ignored, while any stored `memberId` on a matching existing id is preserved.
 */
export function normalizeCategoryUpdate(categories, newId, existingCategories = []) {
  if (!Array.isArray(categories)) throw new WheelError("Invalid data");
  if (categories.length > MAX_CATEGORIES) throw new WheelError(`Categories cannot exceed ${MAX_CATEGORIES} items`);
  const storedMemberIds = new Map();
  if (Array.isArray(existingCategories)) {
    for (const prev of existingCategories) {
      if (prev && typeof prev.id === "string" && typeof prev.memberId === "string" && prev.memberId) {
        storedMemberIds.set(prev.id, prev.memberId);
      }
    }
  }
  const seenIds = new Set();
  return categories.map((c, i) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new WheelError("Invalid data");
    if (c.name !== undefined && (typeof c.name !== "string" || c.name.length > 50)) throw new WheelError("Category name exceeds 50 characters");
    if (!validWeight(c.weight)) throw new WheelError(`Category weight must be a positive number up to ${MAX_WEIGHT}`);
    if (c.color !== undefined && (typeof c.color !== "string" || c.color.length > 30)) throw new WheelError("Category color is invalid");
    const hasClientId = typeof c.id === "string" && c.id.length > 0 && c.id.length <= 64;
    const id = hasClientId ? c.id : newId();
    if (seenIds.has(id)) throw new WheelError("Duplicate category id");
    seenIds.add(id);
    const out = {
      id,
      name: c.name || `Category ${i + 1}`,
      weight: c.weight || 10,
      color: c.color || "#ffffff",
    };
    if (Number.isInteger(c.selectedCount) && c.selectedCount >= 0) out.selectedCount = c.selectedCount;
    const storedMemberId = hasClientId ? storedMemberIds.get(id) : undefined;
    if (storedMemberId) out.memberId = storedMemberId;
    return out;
  });
}

function invalidCategory() {
  return new WheelError(`Invalid category: name must be <= 50 chars, weight must be a positive number up to ${MAX_WEIGHT}`);
}
