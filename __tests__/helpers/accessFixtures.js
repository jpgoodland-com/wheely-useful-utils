// A test-only asset type ("note") for the access layer, plus an org fixture.
import { registerAdapter } from "@/lib/access/adapters";
import { grantDiff } from "@/lib/access/grants";
import * as orgs from "@/lib/orgs/store";
import * as teams from "@/lib/orgs/teams";
import { seedUser } from "./users";

export const NOTES = "WheelApp_Notes";

export const noteAdapter = registerAdapter({
  type: "note",
  table: () => NOTES,
  key: (id) => ({ PK: `NOTE#${id}` }),
  idOf: (a) => a.noteId,
  idPattern: /^n-[a-z0-9]+$/,
  name: (a) => a.title,
  limits: { users: 3, teams: 2 },
  shareMinRole: "edit",
  canMove: true,
});

export function seedNote(db, fields) {
  const note = { noteId: fields.noteId || "n-1", title: "Note", ownerId: "u-owner", orgId: null, access: {}, teamAccess: {}, orgAccess: null, grantOrgId: null, version: 1, ...fields };
  db.put(NOTES, { ...note, PK: `NOTE#${note.noteId}` });
  // Seeded grants get their index rows too, as real writes (and migrations) do.
  for (const op of grantDiff("note", note.noteId, null, note)) db.put("WheelApp_Access", op.Put.Item);
  return note;
}

export const getNote = (db, id = "n-1") => db.get(NOTES, `NOTE#${id}`);

/**
 * Org "Acme" owned by u-boss, with admin u-admin and members u-owner,
 * u-alice, u-bob; team "Core" (u-alice) and "Ops" (u-bob). u-outsider and
 * u-carol are in no org. `id(name)` picks the user ids (default "u-<name>";
 * capacity routes need UUIDs). Returns { orgId, core, ops, u: { name: id } }.
 */
export async function seedOrgWorld(db, { id = (name) => `u-${name}` } = {}) {
  const u = {};
  for (const name of ["boss", "admin", "owner", "alice", "bob", "outsider", "carol"]) {
    u[name] = id(name);
    seedUser(db, { userId: u[name], username: name, email: `${name}@corp.com` });
  }
  const orgId = (await orgs.createOrg(u.boss, { name: "Acme", slug: "acme" })).orgId;
  const { token } = await orgs.createInvite(orgId, u.boss, { kind: "link", role: "member", days: 7, maxUses: 10 });
  for (const name of ["admin", "owner", "alice", "bob"]) await orgs.acceptInvite(token, { userId: u[name] });
  await orgs.changeRole(orgId, u.boss, u.admin, "admin");
  const core = (await teams.createTeam(orgId, u.boss, { name: "Core" })).teamId;
  const ops = (await teams.createTeam(orgId, u.boss, { name: "Ops" })).teamId;
  await teams.addTeamMember(orgId, core, u.boss, u.alice);
  await teams.addTeamMember(orgId, ops, u.boss, u.bob);
  return { orgId, core, ops, u };
}
