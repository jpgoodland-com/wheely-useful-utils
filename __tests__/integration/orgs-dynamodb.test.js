/**
 * The organization store against real DynamoDB Local: GSI prefix queries
 * on the PK range key, version-checked transactions, quota and invite-use
 * conditions are checked by DynamoDB itself rather than fakeDynamo.
 *
 *   docker compose up -d dynamodb-local && node scripts/init-db.mjs
 *   DYNAMODB_INTEGRATION=1 npx jest __tests__/integration
 *
 * Creates its own orgs with random slugs and purges them afterwards.
 */
const enabled = process.env.DYNAMODB_INTEGRATION === "1";
const run = enabled ? describe : describe.skip;

if (enabled) {
  process.env.DYNAMODB_ENDPOINT ||= "http://localhost:8000";
  process.env.AWS_ACCESS_KEY_ID ||= "fakeMyKeyId";
  process.env.AWS_SECRET_ACCESS_KEY ||= "fakeSecretAccessKey";
  process.env.AWS_REGION ||= "us-west-2";
}

const crypto = require("crypto");

run("organization store on DynamoDB Local", () => {
  let orgs;
  const id = crypto.randomBytes(4).toString("hex");
  const u = { owner: `it-owner-${id}`, a: `it-a-${id}`, b: `it-b-${id}` };
  const created = [];

  beforeAll(() => {
    orgs = require("@/lib/orgs/store");
  });

  afterAll(async () => {
    for (const orgId of created) await orgs.purgeOrg(orgId).catch(() => {});
  });

  it("creates, invites, counts uses and lists through both indexes", async () => {
    const org = await orgs.createOrg(u.owner, { name: "Integration", slug: `it-${id}` });
    created.push(org.orgId);
    await expect(orgs.createOrg(u.a, { name: "Dup", slug: `it-${id}` })).rejects.toThrow(/taken/);

    const { token } = await orgs.createInvite(org.orgId, u.owner, { kind: "link", role: "member", days: 7, maxUses: 1 });
    await orgs.acceptInvite(token, { userId: u.a });
    await expect(orgs.acceptInvite(token, { userId: u.b })).rejects.toThrow();

    const mine = await orgs.listMyOrgs(u.a);
    expect(mine.map((o) => [o.orgId, o.role])).toEqual([[org.orgId, "member"]]);
    const { member } = await orgs.requireMember(org.orgId, u.a);
    expect(member.role).toBe("member");
    expect((await orgs.getOrgView(org.orgId, u.owner)).org.memberCount).toBe(2);
  });

  it("transfers ownership with the quota conditions in one transaction", async () => {
    const org = await orgs.createOrg(u.owner, { name: "Transfer", slug: `it-t-${id}` });
    created.push(org.orgId);
    const { token } = await orgs.createInvite(org.orgId, u.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
    await orgs.acceptInvite(token, { userId: u.b });
    await orgs.startTransfer(org.orgId, u.owner, u.b);
    await orgs.acceptTransfer(org.orgId, u.b);
    expect((await orgs.getOrgView(org.orgId, u.b)).role).toBe("owner");
    expect((await orgs.requireMember(org.orgId, u.owner)).member.role).toBe("admin");
  });

  it("purges every item of a deleted org", async () => {
    const org = await orgs.createOrg(u.owner, { name: "Purge", slug: `it-p-${id}` });
    await orgs.createInvite(org.orgId, u.owner, { kind: "link", role: "member", days: 7, maxUses: 5 });
    await orgs.deleteOrg(org.orgId, u.owner, "Purge");
    await orgs.purgeOrg(org.orgId);
    await expect(orgs.requireMember(org.orgId, u.owner, "member", { allowDeleted: true })).rejects.toThrow();
    // The slug is free again.
    const again = await orgs.createOrg(u.owner, { name: "Purge again", slug: `it-p-${id}` });
    created.push(again.orgId);
  });
});
