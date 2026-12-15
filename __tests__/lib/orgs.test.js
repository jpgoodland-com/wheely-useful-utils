jest.mock("@/lib/dynamodb", () => {
  const { createFakeDynamo } = require("@/__tests__/helpers/fakeDynamo");
  return { docClient: createFakeDynamo(), TableNames: { Users: "WheelApp_Users", Orgs: "WheelApp_Orgs" } };
});

import { docClient } from "@/lib/dynamodb";
import * as orgs from "@/lib/orgs/store";
import {
  normalizeCreate,
  normalizeInvite,
  normalizeOrgDecisions,
  normalizeSettings,
  normalizeSlug,
  OrgConflictError,
  OrgError,
  OrgForbiddenError,
  OrgNotFoundError,
} from "@/lib/orgs/validate";
import { seedUser } from "@/__tests__/helpers/users";

const ORGS = "WheelApp_Orgs";
const users = { owner: "owner-1", admin: "admin-1", member: "member-1", outsider: "outsider-1" };

let now;
beforeEach(() => {
  docClient.reset();
  now = Date.parse("2026-11-20T10:00:00Z");
  jest.spyOn(Date, "now").mockImplementation(() => now);
  for (const [name, userId] of Object.entries(users)) seedUser(docClient, { userId, username: name, email: `${name}@corp.com` });
});
afterEach(() => jest.restoreAllMocks());

async function orgWithMembers() {
  const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
  const { token: adminToken } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "admin", days: 7, maxUses: 5 });
  await orgs.acceptInvite(adminToken, { userId: users.admin, email: "admin@corp.com" });
  const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
  await orgs.acceptInvite(token, { userId: users.member, email: "member@corp.com" });
  return org;
}

describe("validation", () => {
  it("accepts reasonable names and derives a slug", () => {
    expect(normalizeCreate({ name: "  Acme   Corp  " })).toEqual({ name: "Acme Corp", slug: "acme-corp" });
    expect(normalizeCreate({ name: "Zürich Café", slug: "zurich" }).slug).toBe("zurich");
  });

  it.each(["A", "<script>", "https://evil.example", "x".repeat(65), "  "])("rejects name %p", (name) => {
    expect(() => normalizeCreate({ name, slug: "valid-slug" })).toThrow(OrgError);
  });

  it("lowercases slugs", () => {
    expect(normalizeSlug(" Acme ")).toBe("acme");
  });

  it.each(["ab", "-acme", "acme-", "ac--me", "ac_me", "admin", "settings", "x".repeat(33)])("rejects slug %p", (slug) => {
    expect(() => normalizeSlug(slug)).toThrow(OrgError);
  });

  it("validates invites, settings and deletion decisions", () => {
    expect(normalizeInvite({ email: "A@Corp.com", role: "admin" })).toMatchObject({ kind: "email", email: "a@corp.com", maxUses: 1 });
    expect(normalizeInvite({})).toMatchObject({ kind: "link", role: "member", maxUses: 25, days: 7 });
    expect(() => normalizeInvite({ role: "owner" })).toThrow(OrgError);
    expect(() => normalizeInvite({ expiresInDays: 31 })).toThrow(OrgError);
    expect(() => normalizeInvite({ maxUses: 0 })).toThrow(OrgError);
    expect(() => normalizeSettings({})).toThrow(OrgError);
    expect(() => normalizeSettings({ joinPolicy: "anyone" })).toThrow(OrgError);
    expect(() => normalizeOrgDecisions({ "not-a-uuid": { action: "delete" } })).toThrow(OrgError);
    // A JSON "__proto__" key is an own property and must be refused.
    expect(() => normalizeOrgDecisions(JSON.parse('{"__proto__": {"action": "delete"}}'))).toThrow(OrgError);
  });
});

describe("create and list", () => {
  it("creates an org with the creator as owner", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    expect(await orgs.listMyOrgs(users.owner)).toEqual([expect.objectContaining({ orgId: org.orgId, name: "Acme", role: "owner", memberCount: 1 })]);
    expect(await orgs.listMyOrgs(users.outsider)).toEqual([]);
  });

  it("refuses a taken slug", async () => {
    await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    await expect(orgs.createOrg(users.admin, { name: "Other", slug: "acme" })).rejects.toThrow(/taken/);
  });

  it("limits each user to five owned orgs", async () => {
    for (let i = 0; i < 5; i++) await orgs.createOrg(users.owner, { name: `Org ${i}`, slug: `org-${i}` });
    await expect(orgs.createOrg(users.owner, { name: "Org 6", slug: "org-6" })).rejects.toThrow(/at most 5/);
    // The failed create left nothing behind.
    expect(docClient.get(ORGS, "ORGSLUG#org-6")).toBeUndefined();
  });
});

describe("access", () => {
  it("hides orgs from non-members and malformed ids behind 'not found'", async () => {
    const org = await orgWithMembers();
    await expect(orgs.requireMember(org.orgId, users.outsider)).rejects.toThrow(OrgNotFoundError);
    await expect(orgs.requireMember("../../etc", users.owner)).rejects.toThrow(OrgNotFoundError);
    await expect(orgs.requireMember(org.orgId, users.member, "admin")).rejects.toThrow(OrgForbiddenError);
    await expect(orgs.listMembers(org.orgId, users.outsider)).rejects.toThrow(OrgNotFoundError);
  });

  it("only shows member emails to admins", async () => {
    const org = await orgWithMembers();
    expect((await orgs.listMembers(org.orgId, users.member)).every((m) => m.email === undefined)).toBe(true);
    expect((await orgs.listMembers(org.orgId, users.admin)).find((m) => m.userId === users.member).email).toBe("member@corp.com");
    expect((await orgs.listMembers(org.orgId, users.owner)).map((m) => m.role)).toEqual(["owner", "admin", "member"]);
  });

  it("lets admins change settings but not members", async () => {
    const org = await orgWithMembers();
    await orgs.updateOrgSettings(org.orgId, users.admin, { joinPolicy: "request" });
    await expect(orgs.updateOrgSettings(org.orgId, users.member, { name: "Hacked" })).rejects.toThrow(OrgForbiddenError);
    expect((await orgs.getOrgView(org.orgId, users.member)).org.settings.joinPolicy).toBe("request");
  });
});

describe("roles and removal", () => {
  it("only the owner changes roles, and never their own", async () => {
    const org = await orgWithMembers();
    await expect(orgs.changeRole(org.orgId, users.admin, users.member, "admin")).rejects.toThrow(OrgForbiddenError);
    await expect(orgs.changeRole(org.orgId, users.owner, users.owner, "member")).rejects.toThrow(OrgError);
    expect(await orgs.changeRole(org.orgId, users.owner, users.member, "admin")).toMatchObject({ role: "admin", previousRole: "member" });
  });

  it("admins remove members; only the owner removes admins; nobody removes the owner", async () => {
    const org = await orgWithMembers();
    await expect(orgs.removeMember(org.orgId, users.admin, users.owner)).rejects.toThrow(OrgForbiddenError);
    await expect(orgs.removeMember(org.orgId, users.member, users.admin)).rejects.toThrow(OrgForbiddenError);
    await orgs.changeRole(org.orgId, users.owner, users.member, "admin");
    await expect(orgs.removeMember(org.orgId, users.admin, users.member)).rejects.toThrow(/Only the owner/);
    await orgs.removeMember(org.orgId, users.owner, users.member);
    await expect(orgs.requireMember(org.orgId, users.member)).rejects.toThrow(OrgNotFoundError);
    expect((await orgs.getOrgView(org.orgId, users.owner)).org.memberCount).toBe(2);
  });

  it("the owner can't leave without transferring; others can", async () => {
    const org = await orgWithMembers();
    await expect(orgs.leaveOrg(org.orgId, users.owner)).rejects.toMatchObject({ details: { requiresTransfer: true } });
    await orgs.leaveOrg(org.orgId, users.member);
    expect(await orgs.listMyOrgs(users.member)).toEqual([]);
  });
});

describe("invites", () => {
  it("email invites work once and only for that address", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "email", email: "member@corp.com", role: "member", days: 7, maxUses: 1 });
    await expect(orgs.acceptInvite(token, { userId: users.outsider, email: "outsider@corp.com" })).rejects.toThrow(/different email/);
    expect(await orgs.acceptInvite(token, { userId: users.member, email: "MEMBER@corp.com" })).toMatchObject({ role: "member" });
    await expect(orgs.acceptInvite(token, { userId: users.admin, email: "member@corp.com" })).rejects.toThrow(OrgNotFoundError);
  });

  it("refuses a second pending email invite to the same address", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    await orgs.createInvite(org.orgId, users.owner, { kind: "email", email: "x@corp.com", role: "member", days: 7, maxUses: 1 });
    await expect(orgs.createInvite(org.orgId, users.owner, { kind: "email", email: "x@corp.com", role: "member", days: 7, maxUses: 1 })).rejects.toThrow(OrgConflictError);
  });

  it("join links count down their uses", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 2 });
    await orgs.acceptInvite(token, { userId: users.admin });
    await orgs.acceptInvite(token, { userId: users.member });
    await expect(orgs.acceptInvite(token, { userId: users.outsider })).rejects.toThrow(OrgNotFoundError);
    expect((await orgs.getOrgView(org.orgId, users.owner)).org.memberCount).toBe(3);
  });

  it("accepting twice doesn't use up the link", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 2 });
    await orgs.acceptInvite(token, { userId: users.member });
    expect(await orgs.acceptInvite(token, { userId: users.member })).toMatchObject({ alreadyMember: true });
    expect((await orgs.listInvites(org.orgId, users.owner))[0].uses).toBe(1);
  });

  it("expired and revoked invites stop working", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const a = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 1, maxUses: 5 });
    const b = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
    await orgs.revokeInvite(org.orgId, users.owner, b.invite.inviteId);
    now += 2 * 24 * 3600 * 1000;
    await expect(orgs.previewInvite(a.token)).rejects.toThrow(OrgNotFoundError);
    await expect(orgs.acceptInvite(b.token, { userId: users.member })).rejects.toThrow(OrgNotFoundError);
    await expect(orgs.previewInvite("not-a-token")).rejects.toThrow(OrgNotFoundError);
  });

  it("only the owner invites admins, and members can't invite", async () => {
    const org = await orgWithMembers();
    await expect(orgs.createInvite(org.orgId, users.admin, { kind: "link", role: "admin", days: 7, maxUses: 1 })).rejects.toThrow(/Only the owner/);
    await expect(orgs.createInvite(org.orgId, users.member, { kind: "link", role: "member", days: 7, maxUses: 1 })).rejects.toThrow(OrgForbiddenError);
  });

  it("stores only the token hash", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
    expect(JSON.stringify(docClient.items(ORGS))).not.toContain(token);
    expect(await orgs.previewInvite(token)).toMatchObject({ orgName: "Acme", role: "member", kind: "link" });
  });
});

describe("join requests", () => {
  it("works only for orgs that accept requests, and admins decide", async () => {
    const org = await orgWithMembers();
    await expect(orgs.requestToJoin("acme", users.outsider, "hi")).rejects.toThrow(OrgForbiddenError);
    await orgs.updateOrgSettings(org.orgId, users.owner, { joinPolicy: "request" });
    await orgs.requestToJoin("acme", users.outsider, "  please  ");
    await expect(orgs.requestToJoin("acme", users.member)).rejects.toThrow(/already a member/);
    await expect(orgs.listJoinRequests(org.orgId, users.member)).rejects.toThrow(OrgForbiddenError);
    expect((await orgs.listJoinRequests(org.orgId, users.admin))[0]).toMatchObject({ userId: users.outsider, message: "please" });
    await orgs.decideJoinRequest(org.orgId, users.admin, users.outsider, true);
    expect((await orgs.requireMember(org.orgId, users.outsider)).member.role).toBe("member");
    await expect(orgs.decideJoinRequest(org.orgId, users.admin, users.outsider, true)).rejects.toThrow(OrgNotFoundError);
  });

  it("an unknown slug is not found", async () => {
    await expect(orgs.requestToJoin("nope", users.outsider)).rejects.toThrow(OrgNotFoundError);
  });
});

describe("ownership transfer", () => {
  it("only happens when the new owner accepts", async () => {
    const org = await orgWithMembers();
    await expect(orgs.startTransfer(org.orgId, users.admin, users.member)).rejects.toThrow(OrgForbiddenError);
    await expect(orgs.startTransfer(org.orgId, users.owner, users.outsider)).rejects.toThrow(OrgNotFoundError);
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    expect((await orgs.getOrgView(org.orgId, users.owner)).org.ownerId).toBe(users.owner);
    expect((await orgs.listMyOrgs(users.member))[0].pendingTransferToMe).toBe(true);
    await expect(orgs.acceptTransfer(org.orgId, users.admin)).rejects.toThrow(OrgNotFoundError);

    await orgs.acceptTransfer(org.orgId, users.member);
    const view = await orgs.getOrgView(org.orgId, users.member);
    expect(view).toMatchObject({ role: "owner", transfer: null, org: { ownerId: users.member } });
    expect((await orgs.requireMember(org.orgId, users.owner)).member.role).toBe("admin");
    expect(docClient.get(ORGS, `ORGQUOTA#${users.member}`).ownedCount).toBe(1);
    expect(docClient.get(ORGS, `ORGQUOTA#${users.owner}`).ownedCount).toBe(0);
  });

  it("can be withdrawn or declined, and expires", async () => {
    const org = await orgWithMembers();
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    await orgs.cancelTransfer(org.orgId, users.member);
    await expect(orgs.acceptTransfer(org.orgId, users.member)).rejects.toThrow(OrgNotFoundError);
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    now += 8 * 24 * 3600 * 1000;
    await expect(orgs.acceptTransfer(org.orgId, users.member)).rejects.toThrow(OrgNotFoundError);
  });

  it("is cancelled when the recipient leaves or is removed", async () => {
    const org = await orgWithMembers();
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    await orgs.removeMember(org.orgId, users.owner, users.member);
    expect(docClient.get(ORGS, `ORGTRANSFER#${org.orgId}`)).toBeUndefined();
  });

  it("refuses a recipient who already owns the maximum", async () => {
    const org = await orgWithMembers();
    for (let i = 0; i < 5; i++) await orgs.createOrg(users.member, { name: `Mine ${i}`, slug: `mine-${i}` });
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    await expect(orgs.acceptTransfer(org.orgId, users.member)).rejects.toThrow(/already owns 5/);
  });
});

describe("delete, restore, purge", () => {
  it("soft-deletes for 30 days: members lose access, the owner can restore", async () => {
    const org = await orgWithMembers();
    await expect(orgs.deleteOrg(org.orgId, users.owner, "acme")).rejects.toThrow(/exactly/);
    await expect(orgs.deleteOrg(org.orgId, users.admin, "Acme")).rejects.toThrow(OrgForbiddenError);
    await orgs.deleteOrg(org.orgId, users.owner, "Acme");
    await expect(orgs.requireMember(org.orgId, users.member)).rejects.toThrow(OrgNotFoundError);
    expect(await orgs.listMyOrgs(users.member)).toEqual([]);
    expect((await orgs.listMyOrgs(users.owner))[0].deletedAt).toBeDefined();
    await orgs.restoreOrg(org.orgId, users.owner);
    expect((await orgs.requireMember(org.orgId, users.member)).member.role).toBe("member");
  });

  it("blocks invites to a deleted org and can't restore after the grace period", async () => {
    const org = await orgWithMembers();
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 30, maxUses: 5 });
    await orgs.deleteOrg(org.orgId, users.owner, "Acme");
    await expect(orgs.acceptInvite(token, { userId: users.outsider })).rejects.toThrow(OrgNotFoundError);
    now += 31 * 24 * 3600 * 1000;
    await expect(orgs.restoreOrg(org.orgId, users.owner)).rejects.toThrow(OrgNotFoundError);
    expect(await orgs.listOrgsDueForPurge(now)).toEqual([org.orgId]);
  });

  it("purging removes every item in the org and frees the slug", async () => {
    const org = await orgWithMembers();
    await orgs.purgeOrg(org.orgId);
    expect(docClient.items(ORGS).filter((i) => i.orgId === org.orgId || i.PK === "ORGSLUG#acme")).toEqual([]);
    await orgs.createOrg(users.admin, { name: "Acme again", slug: "acme" });
  });
});

describe("account deletion", () => {
  it("needs a decision for owned orgs with other members, deletes solo orgs, and leaves the rest", async () => {
    const shared = await orgWithMembers();
    const solo = await orgs.createOrg(users.owner, { name: "Solo", slug: "solo" });
    const other = await orgs.createOrg(users.admin, { name: "Other", slug: "other" });
    const { token } = await orgs.createInvite(other.orgId, users.admin, { kind: "link", role: "member", days: 7, maxUses: 5 });
    await orgs.acceptInvite(token, { userId: users.owner });

    const review = await orgs.getOrgDeletionReview(users.owner);
    expect(review.needsDecision).toEqual([expect.objectContaining({ orgId: shared.orgId, candidates: [expect.objectContaining({ userId: users.admin, role: "admin" }), expect.objectContaining({ userId: users.member })] })]);
    expect(review.autoDelete).toEqual([{ orgId: solo.orgId, name: "Solo" }]);
    await expect(orgs.deleteAllOrgData(users.owner, {})).rejects.toThrow(orgs.OrgDecisionRequiredError);
    await expect(orgs.deleteAllOrgData(users.owner, { [shared.orgId]: { action: "transfer", newOwnerId: users.outsider } })).rejects.toThrow(orgs.OrgDecisionRequiredError);

    const result = await orgs.deleteAllOrgData(users.owner, { [shared.orgId]: { action: "transfer", newOwnerId: users.member } });
    expect(result).toEqual({ orgsTransferred: 1, orgsDeleted: 1 });
    expect((await orgs.getOrgView(shared.orgId, users.member)).role).toBe("owner");
    await expect(orgs.requireMember(other.orgId, users.owner)).rejects.toThrow(OrgNotFoundError);
    expect(docClient.items(ORGS).filter((i) => i.userId === users.owner)).toEqual([]);
  });

  it("deletes an owned org when asked, and forces a transfer to the longest-standing admin for admin deletions", async () => {
    const a = await orgWithMembers();
    expect((await orgs.deleteAllOrgData(users.owner, { [a.orgId]: { action: "delete" } })).orgsDeleted).toBe(1);

    const b = await orgWithMembers();
    expect(await orgs.deleteAllOrgData(users.owner, {}, { force: true })).toEqual({ orgsTransferred: 1, orgsDeleted: 0 });
    expect((await orgs.getOrgView(b.orgId, users.admin)).role).toBe("owner");
  });
});

describe("races and edge paths", () => {
  const { OrgDecisionRequiredError } = orgs;

  it("gives up with a conflict when the org keeps changing underneath", async () => {
    const org = await orgWithMembers();
    // Every read sees an older version than the one stored, so the write always fails.
    docClient.beforeSend = (name, input, client) => {
      if (name === "TransactWriteCommand") {
        const stored = client.get(ORGS, `ORG#${org.orgId}`);
        client.put(ORGS, { ...stored, version: stored.version + 1 });
      }
    };
    await expect(orgs.updateOrgSettings(org.orgId, users.owner, { joinPolicy: "request" })).rejects.toThrow(OrgConflictError);
  });

  it("an invite accepted twice at once adds the member once", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
    // The member item appears between the membership check and the write.
    let raced = false;
    docClient.beforeSend = (name, input, client) => {
      if (name === "TransactWriteCommand" && !raced) {
        raced = true;
        client.put(ORGS, { PK: `ORGMEMBER#${org.orgId}#${users.member}`, orgId: org.orgId, userId: users.member, role: "member" });
      }
    };
    expect(await orgs.acceptInvite(token, { userId: users.member })).toMatchObject({ alreadyMember: true });
  });

  it("a link used up by someone else at the same time is refused", async () => {
    const org = await orgs.createOrg(users.owner, { name: "Acme", slug: "acme" });
    const { token } = await orgs.createInvite(org.orgId, users.owner, { kind: "link", role: "member", days: 7, maxUses: 1 });
    let raced = false;
    docClient.beforeSend = (name, input, client) => {
      if (name === "TransactWriteCommand" && !raced) {
        raced = true;
        const invite = client.items(ORGS).find((i) => i.PK.startsWith("ORGINVITE#"));
        client.put(ORGS, { ...invite, uses: 1 });
      }
    };
    await expect(orgs.acceptInvite(token, { userId: users.member })).rejects.toThrow(OrgConflictError);
  });

  it("declining a join request removes it; a request handled twice at once conflicts", async () => {
    const org = await orgWithMembers();
    await orgs.updateOrgSettings(org.orgId, users.owner, { joinPolicy: "request" });
    await orgs.requestToJoin("acme", users.outsider);
    expect(await orgs.decideJoinRequest(org.orgId, users.owner, users.outsider, false)).toEqual({ approved: false });
    expect(await orgs.listJoinRequests(org.orgId, users.owner)).toEqual([]);

    await orgs.requestToJoin("acme", users.outsider);
    let raced = false;
    docClient.beforeSend = (name, input, client) => {
      if (name === "TransactWriteCommand" && !raced) {
        raced = true;
        client.put(ORGS, { PK: `ORGMEMBER#${org.orgId}#${users.outsider}`, orgId: org.orgId, userId: users.outsider, role: "member" });
      }
    };
    await expect(orgs.decideJoinRequest(org.orgId, users.owner, users.outsider, true)).rejects.toThrow(/already handled/);
  });

  it("a transfer whose sender lost ownership meanwhile is refused", async () => {
    const org = await orgWithMembers();
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    docClient.put(ORGS, { ...docClient.get(ORGS, `ORG#${org.orgId}`), ownerId: users.admin });
    await expect(orgs.acceptTransfer(org.orgId, users.member)).rejects.toThrow(/no longer valid/);
  });

  it("refuses settings changes and restores on orgs that aren't deleted or are gone", async () => {
    const org = await orgWithMembers();
    await expect(orgs.restoreOrg(org.orgId, users.owner)).rejects.toThrow(/isn't deleted/);
    await orgs.deleteOrg(org.orgId, users.owner, "Acme");
    await expect(orgs.updateOrgSettings(org.orgId, users.owner, { joinPolicy: "request" })).rejects.toThrow(OrgNotFoundError);
    expect(await orgs.purgeOrg("00000000-0000-4000-8000-000000000000")).toBe(false);
  });

  it("only the parties can cancel a transfer, and the error lists orgs needing a decision", async () => {
    const org = await orgWithMembers();
    await orgs.startTransfer(org.orgId, users.owner, users.member);
    await expect(orgs.cancelTransfer(org.orgId, users.admin)).rejects.toThrow(OrgNotFoundError);
    const err = await orgs.deleteAllOrgData(users.owner).catch((e) => e);
    expect(err).toBeInstanceOf(OrgDecisionRequiredError);
    expect(err.orgs[0].orgId).toBe(org.orgId);
  });

  it("account deletion also clears pending join requests", async () => {
    const org = await orgWithMembers();
    await orgs.updateOrgSettings(org.orgId, users.owner, { joinPolicy: "request" });
    await orgs.requestToJoin("acme", users.outsider);
    await orgs.deleteAllOrgData(users.outsider);
    expect(docClient.items(ORGS).filter((i) => i.userId === users.outsider)).toEqual([]);
  });

  it("lists several orgs sorted by name", async () => {
    await orgs.createOrg(users.owner, { name: "Zeta", slug: "zeta" });
    await orgs.createOrg(users.owner, { name: "Alpha", slug: "alpha" });
    expect((await orgs.listMyOrgs(users.owner)).map((o) => o.name)).toEqual(["Alpha", "Zeta"]);
  });

  it("rejects malformed decision payloads", () => {
    expect(() => normalizeOrgDecisions([])).toThrow(OrgError);
    expect(() => normalizeOrgDecisions({ "11111111-1111-4111-8111-111111111111": { action: "keep" } })).toThrow(OrgError);
    expect(normalizeOrgDecisions(undefined)).toEqual({});
  });
});
