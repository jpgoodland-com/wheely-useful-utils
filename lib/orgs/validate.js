/**
 * Organization limits, errors and input validation. Pure and client-safe.
 */

export const MAX_OWNED_ORGS = 5;
export const MAX_ORG_MEMBERS = 5000;
export const ORG_ROLES = ["owner", "admin", "member"];
export const ASSIGNABLE_ROLES = ["admin", "member"];
export const JOIN_POLICIES = ["invite", "request"];
// Who org-owned items may be shared with: only members (default), or anyone.
export const EXTERNAL_SHARING = ["none", "anyone"];
export const INVITE_DEFAULT_DAYS = 7;
export const INVITE_MAX_DAYS = 30;
export const LINK_MAX_USES = 500;
export const TRANSFER_DAYS = 7;
export const DELETE_GRACE_DAYS = 30;
export const INVITES_PER_ORG_PER_DAY = 50;

const ROLE_RANK = { member: 1, admin: 2, owner: 3 };
export const roleAtLeast = (role, minimum) => (ROLE_RANK[role] || 0) >= ROLE_RANK[minimum];

/** Bad input (400). */
export class OrgError extends Error {}
export class OrgForbiddenError extends Error {}
export class OrgNotFoundError extends Error {}
export class OrgConflictError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.details = details;
  }
}

// Letters, numbers, spaces and simple punctuation: org names appear in
// emails and pages, so nothing that could pass for markup or a URL.
const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} .,'&()-]{1,63}$/u;
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9])$/;
const RESERVED_SLUGS = new Set(["admin", "api", "settings", "join", "new", "login", "signup", "support", "help", "security", "www"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function normalizeName(name) {
  const n = typeof name === "string" ? name.trim().replace(/\s+/g, " ") : "";
  if (!NAME_RE.test(n)) throw new OrgError("Organization names are 2-64 characters: letters, numbers, spaces and . , ' & ( ) -");
  return n;
}

export function slugFromName(name) {
  return name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
}

export function normalizeSlug(slug) {
  const s = typeof slug === "string" ? slug.trim().toLowerCase() : "";
  if (!SLUG_RE.test(s) || s.includes("--")) throw new OrgError("Short names are 3-32 lowercase letters, numbers and single dashes");
  if (RESERVED_SLUGS.has(s)) throw new OrgError("That short name is reserved");
  return s;
}

export function normalizeCreate(body) {
  const name = normalizeName(body?.name);
  const slug = normalizeSlug(body?.slug ?? slugFromName(name));
  return { name, slug };
}

export function normalizeSettings(body) {
  const out = {};
  if (body?.name !== undefined) out.name = normalizeName(body.name);
  if (body?.externalSharing !== undefined) {
    if (!EXTERNAL_SHARING.includes(body.externalSharing)) throw new OrgError("Unknown sharing policy");
    out.externalSharing = body.externalSharing;
  }
  if (body?.joinPolicy !== undefined) {
    if (!JOIN_POLICIES.includes(body.joinPolicy)) throw new OrgError("Unknown join policy");
    out.joinPolicy = body.joinPolicy;
  }
  if (!Object.keys(out).length) throw new OrgError("Nothing to update");
  return out;
}

export function normalizeRole(role) {
  if (!ASSIGNABLE_ROLES.includes(role)) throw new OrgError("Role must be admin or member");
  return role;
}

export function normalizeInvite(body) {
  const role = normalizeRole(body?.role ?? "member");
  const days = body?.expiresInDays ?? INVITE_DEFAULT_DAYS;
  if (!Number.isInteger(days) || days < 1 || days > INVITE_MAX_DAYS) throw new OrgError(`Invites last 1-${INVITE_MAX_DAYS} days`);
  if (body?.email !== undefined) {
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!EMAIL_RE.test(email) || email.length > 254) throw new OrgError("Invalid email address");
    return { kind: "email", email, role, days, maxUses: 1 };
  }
  const maxUses = body?.maxUses ?? 25;
  if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > LINK_MAX_USES) throw new OrgError(`Join links allow 1-${LINK_MAX_USES} uses`);
  return { kind: "link", email: null, role, days, maxUses };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** { [orgId]: { action: "transfer", newOwnerId } | { action: "delete" } } from account deletion. */
export function normalizeOrgDecisions(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype) {
    throw new OrgError("Organization decisions are invalid");
  }
  const keys = Object.keys(input);
  if (keys.length > 20) throw new OrgError("Organization decisions are invalid");
  const out = {};
  for (const orgId of keys) {
    const d = input[orgId];
    if (!UUID_RE.test(orgId) || !d || typeof d !== "object") throw new OrgError("Organization decisions are invalid");
    if (d.action === "delete") out[orgId] = { action: "delete" };
    else if (d.action === "transfer" && typeof d.newOwnerId === "string" && d.newOwnerId.length <= 64) out[orgId] = { action: "transfer", newOwnerId: d.newOwnerId };
    else throw new OrgError("Organization decisions are invalid");
  }
  return out;
}
