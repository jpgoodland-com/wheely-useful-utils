import crypto from "crypto";
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { docClient, TableNames } from "@/lib/dynamodb";
import { newToken, hashToken } from "@/lib/tokens";
import { getUserSummaries } from "@/lib/userLookup";
import {
  batchGet,
  deleteKeys,
  failedAt,
  getItem,
  queryIndex,
  transact,
  txDelete,
  txPut,
  txUpdate,
} from "@/lib/dynamo/tx";
import { beforeOrgPurge, onOrgMemberRemoved } from "@/lib/access/lifecycle";
import {
  DELETE_GRACE_DAYS,
  MAX_ORG_MEMBERS,
  MAX_OWNED_ORGS,
  OrgConflictError,
  OrgError,
  OrgForbiddenError,
  OrgNotFoundError,
  roleAtLeast,
  TRANSFER_DAYS,
} from "./validate";

/**
 * Organizations (table WheelApp_Orgs, hash key PK).
 *
 *   ORG#<orgId>                  name, slug, ownerId, settings, memberCount, version,
 *                                deletedAt/purgeAfter while soft-deleted. Source of truth.
 *   ORGSLUG#<slug>               { orgId } unique claim on the short name
 *   ORGQUOTA#<userId>            { ownedCount } enforces MAX_OWNED_ORGS atomically
 *   ORGMEMBER#<orgId>#<userId>   { role: owner|admin|member, source, joinedAt }
 *   ORGINVITE#<sha256(token)>    email invite or join link (only the hash is stored)
 *   ORGJOINREQ#<orgId>#<userId>  request to join an org with joinPolicy "request"
 *   ORGTRANSFER#<orgId>          pending ownership transfer awaiting the new owner
 *
 * OrgIdIndex (orgId, PK) lists everything in an org; OrgUserIndex (userId,
 * PK) lists a user's memberships and requests; only items with userId are
 * in it. Membership is always read live, so removing someone takes effect
 * on their next request.
 */

const T = () => TableNames.Orgs;
const orgKey = (orgId) => ({ PK: `ORG#${orgId}` });
const slugKey = (slug) => ({ PK: `ORGSLUG#${slug}` });
const quotaKey = (userId) => ({ PK: `ORGQUOTA#${userId}` });
const memberKey = (orgId, userId) => ({ PK: `ORGMEMBER#${orgId}#${userId}` });
const inviteKey = (token) => ({ PK: `ORGINVITE#${hashToken(token)}` });
const joinReqKey = (orgId, userId) => ({ PK: `ORGJOINREQ#${orgId}#${userId}` });
export const transferKey = (orgId) => ({ PK: `ORGTRANSFER#${orgId}` });

const DAY = 24 * 60 * 60 * 1000;
const nowIso = () => new Date().toISOString();
const ttl = (ms) => Math.ceil(ms / 1000);
const exists = { ConditionExpression: "attribute_exists(PK)" };
const absent = { ConditionExpression: "attribute_not_exists(PK)" };

const memberItem = (orgId, userId, role, source) => ({
  ...memberKey(orgId, userId), orgId, userId, role, source, joinedAt: nowIso(),
});

function quotaChange(userId, delta) {
  const update = {
    UpdateExpression: "ADD ownedCount :d",
    ExpressionAttributeValues: { ":d": delta },
  };
  if (delta > 0) {
    update.ConditionExpression = "attribute_not_exists(ownedCount) OR ownedCount < :max";
    update.ExpressionAttributeValues[":max"] = MAX_OWNED_ORGS;
  }
  return txUpdate(T(), quotaKey(userId), update);
}

/**
 * Read-modify-write the org item under its version, with extra transaction
 * items. `mutate(org)` returns { org, items } or throws. Item indexes in a
 * cancellation are offset by one (the org item is first).
 */
async function mutateOrg(orgId, mutate) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await getItem(T(), orgKey(orgId));
    if (!current) throw new OrgNotFoundError("Organization not found");
    const { org, items = [] } = mutate(structuredClone(current));
    const next = { ...org, version: current.version + 1, updatedAt: nowIso() };
    try {
      await transact([
        txPut(T(), next, {
          ConditionExpression: "#v = :v",
          ExpressionAttributeNames: { "#v": "version" },
          ExpressionAttributeValues: { ":v": current.version },
        }),
        ...items,
      ]);
      return next;
    } catch (e) {
      if (!failedAt(e, 0)) throw e;
    }
  }
  throw new OrgConflictError("The organization changed at the same time; please try again");
}

const isLive = (org) => org && !org.deletedAt;

export const publicOrg = (org) => ({
  orgId: org.orgId,
  name: org.name,
  slug: org.slug,
  ownerId: org.ownerId,
  memberCount: org.memberCount,
  settings: org.settings,
  createdAt: org.createdAt,
  ...(org.deletedAt ? { deletedAt: org.deletedAt, purgeAfter: org.purgeAfter } : {}),
});

// ── Membership checks ────────────────────────────────────────────────────────

export async function getMembership(orgId, userId) {
  return getItem(T(), memberKey(orgId, userId));
}

/**
 * The org and the caller's membership, if the caller has at least
 * `minRole`. Non-members and deleted orgs get "not found", so ids can't be
 * probed; members without the role get "forbidden".
 */
export async function requireMember(orgId, userId, minRole = "member", { allowDeleted = false } = {}) {
  if (typeof orgId !== "string" || !/^[0-9a-f-]{36}$/.test(orgId)) throw new OrgNotFoundError("Organization not found");
  const [org, member] = await Promise.all([getItem(T(), orgKey(orgId)), getMembership(orgId, userId)]);
  if (!org || !member) throw new OrgNotFoundError("Organization not found");
  if (org.deletedAt && !(allowDeleted && member.role === "owner")) throw new OrgNotFoundError("Organization not found");
  if (!roleAtLeast(member.role, minRole)) throw new OrgForbiddenError("You don't have permission to do that");
  return { org, member };
}

// ── Create, read, settings ───────────────────────────────────────────────────

export async function createOrg(userId, { name, slug }) {
  const orgId = crypto.randomUUID();
  const now = nowIso();
  const org = {
    ...orgKey(orgId), orgId, name, slug, ownerId: userId,
    settings: { joinPolicy: "invite", externalSharing: "none" },
    memberCount: 1, version: 1, createdAt: now, updatedAt: now,
  };
  try {
    await transact([
      txPut(T(), org, absent),
      txPut(T(), { ...slugKey(slug), orgId, slug }, absent),
      txPut(T(), memberItem(orgId, userId, "owner", "creator"), absent),
      quotaChange(userId, 1),
    ]);
  } catch (e) {
    if (failedAt(e, 1)) throw new OrgConflictError("That short name is taken");
    if (failedAt(e, 3)) throw new OrgConflictError(`You can own at most ${MAX_OWNED_ORGS} organizations`);
    throw e;
  }
  return org;
}

/** The caller's organizations, with their role and any transfer waiting on them. */
export async function listMyOrgs(userId) {
  const members = await queryIndex(T(), "OrgUserIndex", "userId", userId, "ORGMEMBER#");
  if (!members.length) return [];
  const orgIds = members.map((m) => m.orgId);
  const [orgs, transfers] = await Promise.all([
    batchGet(T(), orgIds.map(orgKey)),
    batchGet(T(), orgIds.map(transferKey)),
  ]);
  const byId = Object.fromEntries(orgs.map((o) => [o.orgId, o]));
  const transferTo = new Set(transfers.filter((t) => t.toUserId === userId && t.expiresAtMs > Date.now()).map((t) => t.orgId));
  return members
    .map((m) => ({ member: m, org: byId[m.orgId] }))
    .filter(({ member, org }) => org && (!org.deletedAt || member.role === "owner"))
    .map(({ member, org }) => ({ ...publicOrg(org), role: member.role, pendingTransferToMe: transferTo.has(org.orgId) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function formatTransfer(transfer, userId, role) {
  const pending = transfer && transfer.expiresAtMs > Date.now() ? transfer : null;
  return pending && (role === "owner" || pending.toUserId === userId)
    ? { toUserId: pending.toUserId, fromUserId: pending.fromUserId, createdAt: pending.createdAt, expiresAt: new Date(pending.expiresAtMs).toISOString() }
    : null;
}

export async function getOrgView(orgId, userId) {
  const { org, member } = await requireMember(orgId, userId, "member", { allowDeleted: true });
  const transfer = await getItem(T(), transferKey(orgId));
  return {
    org: publicOrg(org),
    role: member.role,
    transfer: formatTransfer(transfer, userId, member.role),
  };
}

export async function updateOrgSettings(orgId, actorId, patch) {
  await requireMember(orgId, actorId, "admin");
  return mutateOrg(orgId, (org) => {
    if (!isLive(org)) throw new OrgNotFoundError("Organization not found");
    if (patch.name !== undefined) org.name = patch.name;
    if (patch.joinPolicy !== undefined) org.settings = { ...org.settings, joinPolicy: patch.joinPolicy };
    if (patch.externalSharing !== undefined) org.settings = { ...org.settings, externalSharing: patch.externalSharing };
    return { org };
  });
}

// ── Members ──────────────────────────────────────────────────────────────────

const ROLE_ORDER = { owner: 0, admin: 1, member: 2 };

export function formatMembers(members, people, actorRole) {
  const showEmail = roleAtLeast(actorRole, "admin");
  return members
    .map((m) => {
      const p = people[m.userId];
      return {
        userId: m.userId,
        role: m.role,
        joinedAt: m.joinedAt,
        source: m.source,
        username: p?.username || null,
        fullName: p?.fullName || "Former user",
        ...(showEmail && p ? { email: p.email } : {}),
      };
    })
    .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.fullName.localeCompare(b.fullName));
}

export async function listMembers(orgId, actorId) {
  const { member: me } = await requireMember(orgId, actorId);
  const members = await queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGMEMBER#");
  const people = await getUserSummaries(members.map((m) => m.userId));
  return formatMembers(members, people, me.role);
}

/** Only the owner changes roles; the owner's own role changes through a transfer. */
export async function changeRole(orgId, actorId, targetId, role) {
  await requireMember(orgId, actorId, "owner");
  if (targetId === actorId) throw new OrgError("Transfer ownership to change your own role");
  const target = await getMembership(orgId, targetId);
  if (!target) throw new OrgNotFoundError("Member not found");
  if (target.role === role) return target;
  await mutateOrg(orgId, (org) => ({
    org,
    items: [txPut(T(), { ...target, role }, exists)],
  }));
  return { ...target, role, previousRole: target.role };
}

/**
 * Admins remove members; only the owner removes admins; nobody removes the
 * owner (they transfer ownership first).
 */
export async function removeMember(orgId, actorId, targetId) {
  const { member: actor } = await requireMember(orgId, actorId, "admin");
  if (targetId === actorId) throw new OrgError("Use Leave to remove yourself");
  const target = await getMembership(orgId, targetId);
  if (!target) throw new OrgNotFoundError("Member not found");
  if (target.role === "owner") throw new OrgForbiddenError("The owner can't be removed; transfer ownership first");
  if (target.role === "admin" && actor.role !== "owner") throw new OrgForbiddenError("Only the owner can remove an admin");
  await dropMember(orgId, targetId);
  return target;
}

/**
 * Removes a member and, in the same transaction, their team memberships
 * in this org and any ownership offer made to them.
 */
async function dropMember(orgId, userId) {
  const [transfer, teamMemberships] = await Promise.all([
    getItem(T(), transferKey(orgId)),
    queryIndex(T(), "OrgUserIndex", "userId", userId, "TEAMMEMBER#"),
  ]);
  await mutateOrg(orgId, (org) => {
    org.memberCount = Math.max(0, (org.memberCount || 1) - 1);
    return {
      org,
      items: [
        txDelete(T(), memberKey(orgId, userId), exists),
        ...(transfer?.toUserId === userId ? [txDelete(T(), transferKey(orgId))] : []),
        ...teamMemberships.filter((m) => m.orgId === orgId).map((m) => txDelete(T(), { PK: m.PK })),
      ],
    };
  });  // Grants that pointed at this person through the org go too.
  await onOrgMemberRemoved(orgId, userId);
}

export async function leaveOrg(orgId, userId) {
  const { member } = await requireMember(orgId, userId, "member", { allowDeleted: true });
  if (member.role === "owner") {
    throw new OrgConflictError("Transfer ownership before leaving", { requiresTransfer: true });
  }
  await dropMember(orgId, userId);
}

// ── Invites and join links ───────────────────────────────────────────────────

export const publicInvite = (i) => ({
  inviteId: i.inviteId,
  kind: i.kind,
  email: i.email || null,
  role: i.role,
  uses: i.uses,
  maxUses: i.maxUses,
  createdBy: i.createdBy,
  createdAt: i.createdAt,
  expiresAt: new Date(i.expiresAtMs).toISOString(),
});

/** Returns { token, invite }. The token is only ever returned here. */
export async function createInvite(orgId, actorId, input) {
  const { member: actor } = await requireMember(orgId, actorId, "admin");
  if (input.role === "admin" && actor.role !== "owner") throw new OrgForbiddenError("Only the owner can invite admins");
  if (input.kind === "email" && (await queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGINVITE#"))
    .some((i) => i.kind === "email" && i.email === input.email && i.expiresAtMs > Date.now())) {
    throw new OrgConflictError("There's already a pending invitation for that address");
  }
  const { token } = newToken();
  const expiresAtMs = Date.now() + input.days * DAY;
  const invite = {
    ...inviteKey(token), orgId, inviteId: crypto.randomUUID(), kind: input.kind, email: input.email,
    role: input.role, createdBy: actorId, createdAt: nowIso(), expiresAtMs, expiresAt: ttl(expiresAtMs),
    maxUses: input.maxUses, uses: 0,
  };
  await transact([txPut(T(), invite, absent)]);
  return { token, invite: publicInvite(invite) };
}

export async function listInvites(orgId, actorId) {
  await requireMember(orgId, actorId, "admin");
  const items = await queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGINVITE#");
  return items.filter((i) => i.expiresAtMs > Date.now() && i.uses < i.maxUses).map(publicInvite);
}

export async function revokeInvite(orgId, actorId, inviteId) {
  await requireMember(orgId, actorId, "admin");
  const items = await queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGINVITE#");
  const invite = items.find((i) => i.inviteId === inviteId);
  if (!invite) throw new OrgNotFoundError("Invitation not found");
  await deleteKeys(T(), [{ PK: invite.PK }]);
  return publicInvite(invite);
}

async function liveInvite(token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  const invite = await getItem(T(), inviteKey(token));
  if (!invite || invite.expiresAtMs <= Date.now() || invite.uses >= invite.maxUses) return null;
  const org = await getItem(T(), orgKey(invite.orgId));
  return isLive(org) ? { invite, org } : null;
}

const INVALID_INVITE = "This invitation is invalid, used up or expired";

/** What the join page shows before accepting. */
export async function previewInvite(token) {
  const found = await liveInvite(token);
  if (!found) throw new OrgNotFoundError(INVALID_INVITE);
  return { orgId: found.org.orgId, orgName: found.org.name, role: found.invite.role, kind: found.invite.kind };
}

/**
 * Joins the caller to the invite's org. Email invites only work for the
 * account with that (verified) address and are single use; join links
 * count down their uses.
 */
export async function acceptInvite(token, user) {
  const found = await liveInvite(token);
  if (!found) throw new OrgNotFoundError(INVALID_INVITE);
  const { invite, org: current } = found;
  if (invite.kind === "email" && invite.email !== String(user.email || "").toLowerCase()) {
    throw new OrgForbiddenError("This invitation was sent to a different email address");
  }
  if (await getMembership(current.orgId, user.userId)) return { orgId: current.orgId, alreadyMember: true };

  try {
    await mutateOrg(current.orgId, (org) => {
      if (!isLive(org)) throw new OrgNotFoundError(INVALID_INVITE);
      if (org.memberCount >= MAX_ORG_MEMBERS) throw new OrgConflictError("This organization is full");
      org.memberCount = (org.memberCount || 0) + 1;
      return {
        org,
        items: [
          txPut(T(), memberItem(org.orgId, user.userId, invite.role, invite.kind === "email" ? "invite" : "link"), absent),
          invite.kind === "email"
            ? txDelete(T(), { PK: invite.PK }, exists)
            : txUpdate(T(), { PK: invite.PK }, {
                UpdateExpression: "ADD uses :one",
                ConditionExpression: "uses < :max",
                ExpressionAttributeValues: { ":one": 1, ":max": invite.maxUses },
              }),
          txDelete(T(), joinReqKey(org.orgId, user.userId)),
        ],
      };
    });
  } catch (e) {
    if (failedAt(e, 1)) return { orgId: current.orgId, alreadyMember: true };
    if (failedAt(e, 2)) throw new OrgConflictError(INVALID_INVITE);
    throw e;
  }
  return { orgId: current.orgId, role: invite.role };
}

// ── Join requests ────────────────────────────────────────────────────────────

const JOIN_REQUEST_DAYS = 30;

export async function requestToJoin(slug, userId, message) {
  const claim = await getItem(T(), slugKey(slug));
  const org = claim && (await getItem(T(), orgKey(claim.orgId)));
  if (!isLive(org)) throw new OrgNotFoundError("Organization not found");
  if (org.settings?.joinPolicy !== "request") throw new OrgForbiddenError("This organization only accepts members by invitation");
  if (await getMembership(org.orgId, userId)) throw new OrgConflictError("You're already a member");
  const expiresAtMs = Date.now() + JOIN_REQUEST_DAYS * DAY;
  await transact([txPut(T(), {
    ...joinReqKey(org.orgId, userId), orgId: org.orgId, userId,
    message: typeof message === "string" ? message.trim().slice(0, 200) : "",
    createdAt: nowIso(), expiresAtMs, expiresAt: ttl(expiresAtMs),
  })]);
  return { orgId: org.orgId, orgName: org.name };
}

export function formatJoinRequests(requests, people) {
  return requests.map((r) => ({
    userId: r.userId, message: r.message, createdAt: r.createdAt,
    username: people[r.userId]?.username || null, fullName: people[r.userId]?.fullName || "Former user", email: people[r.userId]?.email || null,
  }));
}

export async function listJoinRequests(orgId, actorId) {
  await requireMember(orgId, actorId, "admin");
  const requests = (await queryIndex(T(), "OrgIdIndex", "orgId", orgId, "ORGJOINREQ#")).filter((r) => r.expiresAtMs > Date.now());
  const people = await getUserSummaries(requests.map((r) => r.userId));
  return formatJoinRequests(requests, people);
}

export async function decideJoinRequest(orgId, actorId, userId, approve) {
  await requireMember(orgId, actorId, "admin");
  const request = await getItem(T(), joinReqKey(orgId, userId));
  if (!request || request.expiresAtMs <= Date.now()) throw new OrgNotFoundError("Request not found");
  if (!approve) {
    await deleteKeys(T(), [joinReqKey(orgId, userId)]);
    return { approved: false };
  }
  try {
    await mutateOrg(orgId, (org) => {
      if (!isLive(org)) throw new OrgNotFoundError("Organization not found");
      org.memberCount = (org.memberCount || 0) + 1;
      return {
        org,
        items: [
          txPut(T(), memberItem(orgId, userId, "member", "request"), absent),
          txDelete(T(), joinReqKey(orgId, userId), exists),
        ],
      };
    });
  } catch (e) {
    if (failedAt(e, 1) || failedAt(e, 2)) throw new OrgConflictError("That request was already handled");
    throw e;
  }
  return { approved: true };
}

// ── Ownership transfer ───────────────────────────────────────────────────────

/** The owner offers ownership to a member; it only happens when they accept. */
export async function startTransfer(orgId, ownerId, toUserId) {
  await requireMember(orgId, ownerId, "owner");
  if (toUserId === ownerId) throw new OrgError("You already own this organization");
  if (!(await getMembership(orgId, toUserId))) throw new OrgNotFoundError("Member not found");
  const expiresAtMs = Date.now() + TRANSFER_DAYS * DAY;
  await transact([txPut(T(), {
    ...transferKey(orgId), orgId, fromUserId: ownerId, toUserId,
    createdAt: nowIso(), expiresAtMs, expiresAt: ttl(expiresAtMs),
  })]);
  return { toUserId, expiresAt: new Date(expiresAtMs).toISOString() };
}

/** The owner withdraws the offer, or the recipient declines it. */
export async function cancelTransfer(orgId, userId) {
  await requireMember(orgId, userId);
  const transfer = await getItem(T(), transferKey(orgId));
  if (!transfer || (transfer.fromUserId !== userId && transfer.toUserId !== userId)) throw new OrgNotFoundError("No pending transfer");
  await deleteKeys(T(), [transferKey(orgId)]);
}

async function swapOwner(orgId, fromId, toId, extraItems = []) {
  try {
    await mutateOrg(orgId, (org) => {
      if (org.ownerId !== fromId) throw new OrgConflictError("Ownership changed; this transfer is no longer valid");
      org.ownerId = toId;
      return {
        org,
        items: [
          txUpdate(T(), memberKey(orgId, fromId), { UpdateExpression: "SET #r = :r", ConditionExpression: "attribute_exists(PK)", ExpressionAttributeNames: { "#r": "role" }, ExpressionAttributeValues: { ":r": "admin" } }),
          txUpdate(T(), memberKey(orgId, toId), { UpdateExpression: "SET #r = :r", ConditionExpression: "attribute_exists(PK)", ExpressionAttributeNames: { "#r": "role" }, ExpressionAttributeValues: { ":r": "owner" } }),
          quotaChange(toId, 1),
          quotaChange(fromId, -1),
          ...extraItems,
        ],
      };
    });
  } catch (e) {
    if (failedAt(e, 2)) throw new OrgConflictError("The new owner is no longer a member");
    if (failedAt(e, 3)) throw new OrgConflictError(`The new owner already owns ${MAX_OWNED_ORGS} organizations`);
    throw e;
  }
}

export async function acceptTransfer(orgId, userId) {
  const { org } = await requireMember(orgId, userId);
  const transfer = await getItem(T(), transferKey(orgId));
  if (!transfer || transfer.toUserId !== userId || transfer.expiresAtMs <= Date.now()) throw new OrgNotFoundError("No pending transfer for you");
  await swapOwner(orgId, transfer.fromUserId, userId, [txDelete(T(), transferKey(orgId), exists)]);
  return { previousOwnerId: transfer.fromUserId, orgName: org.name };
}

// ── Delete, restore, purge ───────────────────────────────────────────────────

/** Soft delete: members lose access now; the owner can restore it for 30 days. */
export async function deleteOrg(orgId, ownerId, confirmName) {
  const { org } = await requireMember(orgId, ownerId, "owner");
  if (confirmName !== org.name) throw new OrgError("Type the organization's name exactly to confirm");
  return mutateOrg(orgId, (o) => {
    o.deletedAt = nowIso();
    o.purgeAfter = new Date(Date.now() + DELETE_GRACE_DAYS * DAY).toISOString();
    return { org: o };
  });
}

export async function restoreOrg(orgId, ownerId) {
  const { org } = await requireMember(orgId, ownerId, "owner", { allowDeleted: true });
  if (!org.deletedAt) throw new OrgError("This organization isn't deleted");
  if (Date.parse(org.purgeAfter) <= Date.now()) throw new OrgNotFoundError("Organization not found");
  return mutateOrg(orgId, (o) => {
    delete o.deletedAt;
    delete o.purgeAfter;
    return { org: o };
  });
}

/** Removes an org and everything in it, now. */
export async function purgeOrg(orgId) {
  const org = await getItem(T(), orgKey(orgId));
  if (!org) return false;
  // Org-owned assets go back to their stewards before the teams disappear.
  await beforeOrgPurge(orgId);
  const items = await queryIndex(T(), "OrgIdIndex", "orgId", orgId);
  await deleteKeys(T(), items.filter((i) => i.PK !== org.PK).map((i) => ({ PK: i.PK })));
  await transact([
    txDelete(T(), orgKey(orgId)),
    txDelete(T(), slugKey(org.slug)),
    quotaChange(org.ownerId, -1),
  ]);
  return true;
}

/** Orgs whose 30-day grace period has ended (for scripts/purge-orgs.mjs). */
export async function listOrgsDueForPurge(now = Date.now()) {
  const due = [];
  let ExclusiveStartKey;
  do {
    const res = await docClient.send(new ScanCommand({
      TableName: T(),
      FilterExpression: "begins_with(PK, :p) AND attribute_exists(purgeAfter)",
      ExpressionAttributeValues: { ":p": "ORG#" },
      ExclusiveStartKey,
    }));
    due.push(...(res.Items || []).filter((o) => o.PK.startsWith("ORG#") && o.purgeAfter && Date.parse(o.purgeAfter) <= now));
    ExclusiveStartKey = res.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return due.map((o) => o.orgId);
}

// ── Account deletion ─────────────────────────────────────────────────────────

export class OrgDecisionRequiredError extends Error {
  constructor(orgs) {
    super("Choose what happens to organizations you own that have other members");
    this.orgs = orgs;
  }
}

async function ownedOrgsWithMembers(userId) {
  const memberships = await queryIndex(T(), "OrgUserIndex", "userId", userId, "ORGMEMBER#");
  const owned = memberships.filter((m) => m.role === "owner");
  const orgs = owned.length ? await batchGet(T(), owned.map((m) => orgKey(m.orgId))) : [];
  return { memberships, orgs };
}

/**
 * What deleting this account does to their organizations: owned orgs with
 * other members need a transfer-or-delete decision; owned orgs with nobody
 * else are deleted; other memberships are simply removed.
 */
export async function getOrgDeletionReview(userId) {
  const { memberships, orgs } = await ownedOrgsWithMembers(userId);
  const needsDecision = [];
  const autoDelete = [];
  for (const org of orgs) {
    const members = (await queryIndex(T(), "OrgIdIndex", "orgId", org.orgId, "ORGMEMBER#")).filter((m) => m.userId !== userId);
    if (!members.length) {
      autoDelete.push({ orgId: org.orgId, name: org.name });
      continue;
    }
    const people = await getUserSummaries(members.map((m) => m.userId));
    needsDecision.push({
      orgId: org.orgId,
      name: org.name,
      candidates: members
        .sort((a, b) => ROLE_ORDER[a.role] - ROLE_ORDER[b.role] || a.joinedAt.localeCompare(b.joinedAt))
        .map((m) => ({ userId: m.userId, role: m.role, fullName: people[m.userId]?.fullName || "Former user", username: people[m.userId]?.username || null })),
    });
  }
  return { needsDecision, autoDelete, memberOf: memberships.filter((m) => m.role !== "owner").length };
}

/**
 * Removes a deleted account from every org. `decisions` maps orgId to
 * { action: "transfer", newOwnerId } or { action: "delete" }. With
 * `force` (admin deletion), ownership goes to the longest-standing admin,
 * else the longest-standing member.
 */
export async function deleteAllOrgData(userId, decisions = {}, { force = false } = {}) {
  const review = await getOrgDeletionReview(userId);
  const missing = review.needsDecision.filter((o) => {
    const d = decisions[o.orgId];
    return !force && !(d?.action === "delete" || (d?.action === "transfer" && o.candidates.some((c) => c.userId === d.newOwnerId)));
  });
  if (missing.length) throw new OrgDecisionRequiredError(missing);

  let transferred = 0;
  let deleted = 0;
  // Transfers first, so a failure leaves the account and its orgs intact.
  for (const o of review.needsDecision) {
    const d = decisions[o.orgId];
    if (d?.action === "delete") continue;
    const newOwnerId = d?.action === "transfer" ? d.newOwnerId : o.candidates[0].userId;
    await swapOwner(o.orgId, userId, newOwnerId);
    await dropMember(o.orgId, userId);
    transferred++;
  }
  for (const o of [...review.needsDecision.filter((x) => decisions[x.orgId]?.action === "delete"), ...review.autoDelete]) {
    if (await purgeOrg(o.orgId)) deleted++;
  }
  const remaining = await queryIndex(T(), "OrgUserIndex", "userId", userId);
  for (const item of remaining) {
    if (item.PK.startsWith("ORGMEMBER#") && item.role !== "owner") await dropMember(item.orgId, userId).catch((e) => {
      if (!(e instanceof OrgNotFoundError) && !failedAt(e, 1)) throw e;
    });
    else if (item.PK.startsWith("ORGJOINREQ#")) await deleteKeys(T(), [{ PK: item.PK }]);
  }
  await deleteKeys(T(), [quotaKey(userId)]);
  return { orgsTransferred: transferred, orgsDeleted: deleted };
}
