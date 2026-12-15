"use client";

import { use, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { orgApi } from "@/components/orgs/api";

const panel = { padding: "1.5rem" };
const row = { display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", justifyContent: "space-between" };

export default function TeamPage({ params }) {
  const { orgId, teamId } = use(params);
  const router = useRouter();
  const { user, loading } = useAuth();
  const [data, setData] = useState(null);
  const [orgMembers, setOrgMembers] = useState([]);
  const [orgName, setOrgName] = useState("");
  const [message, setMessage] = useState("");
  const [addUser, setAddUser] = useState("");
  const [rename, setRename] = useState("");

  useEffect(() => {
    if (!loading && !user) router.push("/login");
  }, [user, loading, router]);

  const load = useCallback(async () => {
    const [team, org, members] = await Promise.all([
      orgApi(`/api/orgs/${orgId}/teams/${teamId}`),
      orgApi(`/api/orgs/${orgId}`),
      orgApi(`/api/orgs/${orgId}/members`),
    ]);
    if (!team.ok) {
      setData(false);
      return;
    }
    setOrgName(org.ok ? org.data.org.name : "");
    setOrgMembers(members.ok ? members.data.members : []);
    setRename(team.data.team.name);
    setData(team.data);
  }, [orgId, teamId]);

  useEffect(() => {
    if (user) load();
  }, [user, load]);

  const act = async (path, opts, success) => {
    setMessage("");
    const res = await orgApi(path, opts);
    if (!res.ok) {
      setMessage(res.data.error || "That didn't work.");
      return res;
    }
    if (success) setMessage(success);
    await load();
    return res;
  };

  if (loading || !user || data === null) return <div className="text-center mt-8">Loading...</div>;
  if (data === false) {
    return (
      <div className="glass-panel" style={panel}>
        <h2>Team not found</h2>
        <Link href={`/settings/organizations/${orgId}`}>Back to the organization</Link>
      </div>
    );
  }

  const { team, members, canManage, canEdit, myRole } = data;
  const editable = !team.scimManaged;
  const candidates = orgMembers.filter((m) => !members.some((t) => t.userId === m.userId));

  return (
    <div>
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/settings">Settings</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings/organizations">Organizations</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href={`/settings/organizations/${orgId}`}>{orgName || "Organization"}</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <span aria-current="page">{team.name}</span>
      </nav>
      <div className="page-header">
        <h2>{team.name}</h2>
        <p style={{ color: "var(--text-muted)" }}>
          {team.memberCount} {team.memberCount === 1 ? "member" : "members"}
          {team.scimManaged && " · synced from your identity provider, so it's managed there"}
        </p>
      </div>
      {message && <p role="status">{message}</p>}

      <section className="glass-panel mb-8" style={panel} aria-labelledby="team-members">
        <h3 id="team-members" style={{ marginTop: 0 }}>Members</h3>
        {members.length === 0 && <p>Nobody in this team yet.</p>}
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "0.5rem" }}>
          {members.map((m) => (
            <li key={m.userId} style={row}>
              <span>
                <strong>{m.fullName}</strong>
                <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>{m.username && ` @${m.username}`}{m.email && ` · ${m.email}`}</span>
              </span>
              <span style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                {canEdit && editable ? (
                  <select aria-label={`Team role for ${m.fullName}`} className="form-input" value={m.role} onChange={(e) => act(`/api/orgs/${orgId}/teams/${teamId}/members/${m.userId}`, { method: "PATCH", body: { role: e.target.value } }, "Team role updated.")}>
                    <option value="member">Member</option>
                    <option value="lead">Lead</option>
                  </select>
                ) : (
                  <span>{m.role === "lead" ? "Lead" : "Member"}</span>
                )}
                {editable && (m.userId === user.userId || (canManage && (canEdit || m.role !== "lead"))) && (
                  <button type="button" className="btn btn-outline" aria-label={m.userId === user.userId ? "Leave team" : `Remove ${m.fullName} from team`} onClick={() => act(`/api/orgs/${orgId}/teams/${teamId}/members/${m.userId}`, { method: "DELETE" }, m.userId === user.userId ? "You left the team." : `${m.fullName} was removed.`)}>
                    {m.userId === user.userId ? "Leave" : "Remove"}
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
        {canManage && editable && (
          <form
            style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end", marginTop: "1rem" }}
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await act(`/api/orgs/${orgId}/teams/${teamId}/members`, { method: "POST", body: { userId: addUser } }, "Added to the team.");
              if (res.ok) setAddUser("");
            }}
          >
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="add-member" className="form-label">Add a member of {orgName || "the organization"}</label>
              <select id="add-member" className="form-input" value={addUser} required onChange={(e) => setAddUser(e.target.value)}>
                <option value="" disabled>Choose…</option>
                {candidates.map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
              </select>
            </div>
            <button type="submit" className="btn btn-primary" disabled={!candidates.length}>Add to team</button>
          </form>
        )}
        {!canManage && !myRole && <p style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>Ask an admin or a team lead to add you.</p>}
      </section>

      {canEdit && editable && (
        <section className="glass-panel" style={panel} aria-labelledby="team-settings">
          <h3 id="team-settings" style={{ marginTop: 0 }}>Team settings</h3>
          <form
            style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end" }}
            onSubmit={(e) => {
              e.preventDefault();
              act(`/api/orgs/${orgId}/teams/${teamId}`, { method: "PATCH", body: { name: rename } }, "Team renamed.");
            }}
          >
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="team-rename" className="form-label">Team name</label>
              <input id="team-rename" className="form-input" maxLength={48} value={rename} onChange={(e) => setRename(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-outline">Rename</button>
          </form>
          <button
            type="button"
            className="btn btn-outline"
            style={{ marginTop: "1rem", color: "var(--accent-pink)", borderColor: "var(--accent-pink)" }}
            onClick={async () => {
              const res = await act(`/api/orgs/${orgId}/teams/${teamId}`, { method: "DELETE" });
              if (res.ok) router.push(`/settings/organizations/${orgId}`);
            }}
          >
            Delete team
          </button>
        </section>
      )}
    </div>
  );
}
