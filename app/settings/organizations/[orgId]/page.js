"use client";

import { use, useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useReauth } from "@/components/ReauthDialog";
import { orgApi, ROLE_LABELS } from "@/components/orgs/api";

const ORG_ACTION_LABELS = {
  "org.created": "Organization created",
  "org.updated": "Settings changed",
  "org.deleted": "Organization deleted",
  "org.restored": "Organization restored",
  "org.member_joined": "Member joined",
  "org.member_removed": "Member removed",
  "org.member_left": "Member left",
  "org.role_changed": "Role changed",
  "org.invite_created": "Invitation created",
  "org.invite_revoked": "Invitation revoked",
  "org.join_requested": "Request to join",
  "org.join_approved": "Request approved",
  "org.join_denied": "Request declined",
  "org.transfer_started": "Ownership offered",
  "org.transfer_cancelled": "Ownership offer withdrawn",
  "org.transfer_accepted": "Ownership transferred",
  "org.team_created": "Team created",
  "org.team_updated": "Team renamed",
  "org.team_deleted": "Team deleted",
  "org.team_member_added": "Added to a team",
  "org.team_member_removed": "Removed from a team",
  "org.team_role_changed": "Team role changed",
};

const panel = { padding: "1.5rem" };
const row = { display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", justifyContent: "space-between" };

export default function OrganizationPage({ params }) {
  const { orgId } = use(params);
  const router = useRouter();
  const { user, loading } = useAuth();
  const { fetchWithReauth, reauthDialog } = useReauth();
  const [view, setView] = useState(null);
  const [members, setMembers] = useState([]);
  const [teams, setTeams] = useState([]);
  const [teamName, setTeamName] = useState("");
  const [invites, setInvites] = useState([]);
  const [requests, setRequests] = useState([]);
  const [audit, setAudit] = useState([]);
  const [message, setMessage] = useState("");
  const [newLink, setNewLink] = useState("");
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteRole, setInviteRole] = useState("member");
  const [linkRole, setLinkRole] = useState("member");
  const [linkUses, setLinkUses] = useState(25);
  const [settings, setSettings] = useState({ name: "", joinPolicy: "invite", externalSharing: "none" });
  const [transferTo, setTransferTo] = useState("");
  const [confirmName, setConfirmName] = useState("");

  useEffect(() => {
    if (!loading && !user) router.push("/login");
  }, [user, loading, router]);

  const isAdmin = view && (view.role === "owner" || view.role === "admin");
  const isOwner = view?.role === "owner";

  const load = useCallback(async () => {
    const res = await orgApi(`/api/orgs/${orgId}?include=details`);
    if (!res.ok) {
      setView(false);
      return;
    }
    const { org, role, transfer, members: m, teams: t, invites: i, requests: r, audit: a } = res.data;
    // Set everything together so the page renders once, without the
    // sections below jumping as lists arrive.
    setView({ org, role, transfer });
    setSettings({ name: org.name, joinPolicy: org.settings?.joinPolicy || "invite", externalSharing: org.settings?.externalSharing || "none" });
    setMembers(m || []);
    setTeams(t || []);
    setInvites(i || []);
    setRequests(r || []);
    setAudit(a || []);
  }, [orgId]);

  useEffect(() => {
    if (user) load();
  }, [user, load]);

  /** Runs an action, shows its outcome, and reloads. Step-up retries are handled by fetchWithReauth. */
  const act = async (path, opts, success, { reload = true } = {}) => {
    setMessage("");
    const res = await orgApi(path, { ...opts, fetcher: fetchWithReauth });
    if (!res.ok) {
      if (!res.data.reauthRequired) setMessage(res.data.error || "That didn't work.");
      return res;
    }
    if (success) setMessage(success);
    if (reload) await load();
    return res;
  };

  if (loading || !user || view === null) return <div className="text-center mt-8">Loading...</div>;
  if (view === false) {
    return (
      <div className="glass-panel" style={panel}>
        <h2>Organization not found</h2>
        <p>It doesn&apos;t exist, or you&apos;re not a member.</p>
        <Link href="/settings/organizations">Back to organizations</Link>
      </div>
    );
  }

  const { org } = view;
  const canRemove = (m) => m.userId !== user.userId && m.role !== "owner" && (isOwner || m.role === "member");

  return (
    <div>
      {reauthDialog}
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings">Settings</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings/organizations">Organizations</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <span aria-current="page">{org.name}</span>
      </nav>
      <div className="page-header">
        <h2>{org.name}</h2>
        <p style={{ color: "var(--text-muted)" }}>
          {ROLE_LABELS[view.role]} · {org.memberCount} {org.memberCount === 1 ? "member" : "members"} · short name <code>{org.slug}</code>
        </p>
      </div>
      {message && <p role="status">{message}</p>}

      {view.transfer?.toUserId === user.userId && (
        <section className="glass-panel mb-8" style={panel} aria-label="Ownership offer">
          <p>You&apos;ve been offered ownership of {org.name}.</p>
          <div style={{ display: "flex", gap: "0.5rem" }}>
            <button type="button" className="btn btn-primary" onClick={() => act(`/api/orgs/${orgId}/transfer/accept`, { method: "POST" }, "You're now the owner.")}>Accept ownership</button>
            <button type="button" className="btn btn-outline" onClick={() => act(`/api/orgs/${orgId}/transfer`, { method: "DELETE" }, "Offer declined.")}>Decline</button>
          </div>
        </section>
      )}

      <section className="glass-panel mb-8" style={panel} aria-labelledby="members-heading">
        <h3 id="members-heading" style={{ marginTop: 0 }}>Members</h3>
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "0.5rem" }}>
          {members.map((m) => (
            <li key={m.userId} style={row}>
              <div>
                <strong>{m.fullName}</strong>
                <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
                  {m.username && ` @${m.username}`}{m.email && ` · ${m.email}`}
                </span>
              </div>
              <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                {isOwner && m.role !== "owner" ? (
                  <select
                    aria-label={`Role for ${m.fullName}`}
                    className="form-input"
                    value={m.role}
                    onChange={(e) => act(`/api/orgs/${orgId}/members/${m.userId}`, { method: "PATCH", body: { role: e.target.value } }, "Role updated.")}
                  >
                    <option value="member">Member</option>
                    <option value="admin">Admin</option>
                  </select>
                ) : (
                  <span>{ROLE_LABELS[m.role]}</span>
                )}
                {isAdmin && canRemove(m) && (
                  <button type="button" className="btn btn-outline" aria-label={`Remove ${m.fullName}`} onClick={() => act(`/api/orgs/${orgId}/members/${m.userId}`, { method: "DELETE" }, `${m.fullName} was removed.`)}>
                    Remove
                  </button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="glass-panel mb-8" style={panel} aria-labelledby="teams-heading">
        <h3 id="teams-heading" style={{ marginTop: 0 }}>Teams</h3>
        {teams.length === 0 && <p>No teams yet.</p>}
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "0.5rem" }}>
          {teams.map((t) => (
            <li key={t.teamId} style={row}>
              <span>
                <Link href={`/settings/organizations/${orgId}/teams/${t.teamId}`}><strong>{t.name}</strong></Link>
                <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
                  {" "}· {t.memberCount} {t.memberCount === 1 ? "member" : "members"}{t.myRole && ` · you're a ${t.myRole}`}{t.scimManaged && " · synced from your identity provider"}
                </span>
              </span>
            </li>
          ))}
        </ul>
        {isAdmin && (
          <form
            style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end", marginTop: "1rem" }}
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await act(`/api/orgs/${orgId}/teams`, { method: "POST", body: { name: teamName } }, `Team ${teamName} created.`);
              if (res.ok) setTeamName("");
            }}
          >
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="team-name" className="form-label">New team name</label>
              <input id="team-name" className="form-input" maxLength={48} value={teamName} required onChange={(e) => setTeamName(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-outline">Create team</button>
          </form>
        )}
      </section>

      {isAdmin && (
        <section className="glass-panel mb-8" style={panel} aria-labelledby="invites-heading">
          <h3 id="invites-heading" style={{ marginTop: 0 }}>Invitations</h3>
          <form
            style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end" }}
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await act(`/api/orgs/${orgId}/invites`, { method: "POST", body: { email: inviteEmail, role: inviteRole } }, `Invitation sent to ${inviteEmail}.`);
              if (res.ok) setInviteEmail("");
            }}
          >
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="invite-email" className="form-label">Invite by email</label>
              <input id="invite-email" type="email" className="form-input" value={inviteEmail} required onChange={(e) => setInviteEmail(e.target.value)} />
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="invite-role" className="form-label">Role</label>
              <select id="invite-role" className="form-input" value={inviteRole} onChange={(e) => setInviteRole(e.target.value)}>
                <option value="member">Member</option>
                {isOwner && <option value="admin">Admin</option>}
              </select>
            </div>
            <button type="submit" className="btn btn-primary">Send invitation</button>
          </form>

          <form
            style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end", marginTop: "1rem" }}
            onSubmit={async (e) => {
              e.preventDefault();
              const res = await act(`/api/orgs/${orgId}/invites`, { method: "POST", body: { role: linkRole, maxUses: Number(linkUses) } });
              if (res.ok) setNewLink(res.data.link);
            }}
          >
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="link-role" className="form-label">Join link role</label>
              <select id="link-role" className="form-input" value={linkRole} onChange={(e) => setLinkRole(e.target.value)}>
                <option value="member">Member</option>
                {isOwner && <option value="admin">Admin</option>}
              </select>
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="link-uses" className="form-label">Uses</label>
              <input id="link-uses" type="number" min={1} max={500} className="form-input" value={linkUses} onChange={(e) => setLinkUses(e.target.value)} />
            </div>
            <button type="submit" className="btn btn-outline">Create join link</button>
          </form>
          {newLink && (
            <div role="region" aria-label="New join link" style={{ marginTop: "0.75rem" }}>
              <p style={{ fontSize: "0.9rem" }}>Copy this link now; it won&apos;t be shown again. Anyone with it can join until it expires or its uses run out.</p>
              <input className="form-input" readOnly value={newLink} aria-label="Join link" onFocus={(e) => e.target.select()} />
            </div>
          )}

          {invites.length > 0 && (
            <ul style={{ listStyle: "none", padding: 0, marginTop: "1rem", display: "grid", gap: "0.5rem" }}>
              {invites.map((i) => (
                <li key={i.inviteId} style={row}>
                  <span>
                    {i.kind === "email" ? i.email : `Join link (${i.uses}/${i.maxUses} used)`} · {ROLE_LABELS[i.role]} · expires {new Date(i.expiresAt).toLocaleDateString()}
                  </span>
                  <button type="button" className="btn btn-outline" aria-label={`Revoke ${i.kind === "email" ? i.email : "join link"}`} onClick={() => act(`/api/orgs/${orgId}/invites/${i.inviteId}`, { method: "DELETE" }, "Invitation revoked.")}>
                    Revoke
                  </button>
                </li>
              ))}
            </ul>
          )}

          {requests.length > 0 && (
            <>
              <h4>Requests to join</h4>
              <ul style={{ listStyle: "none", padding: 0, display: "grid", gap: "0.5rem" }}>
                {requests.map((r) => (
                  <li key={r.userId} style={row}>
                    <span>
                      <strong>{r.fullName}</strong> {r.email && `· ${r.email}`} {r.message && `· "${r.message}"`}
                    </span>
                    <span style={{ display: "flex", gap: "0.5rem" }}>
                      <button type="button" className="btn btn-primary" onClick={() => act(`/api/orgs/${orgId}/join-requests/${r.userId}`, { method: "POST", body: { approve: true } }, `${r.fullName} joined.`)}>Approve</button>
                      <button type="button" className="btn btn-outline" onClick={() => act(`/api/orgs/${orgId}/join-requests/${r.userId}`, { method: "POST", body: { approve: false } }, "Request declined.")}>Decline</button>
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>
      )}

      {isAdmin && (
        <section className="glass-panel mb-8" style={panel} aria-labelledby="settings-heading">
          <h3 id="settings-heading" style={{ marginTop: 0 }}>Settings</h3>
          <form
            style={{ display: "grid", gap: "0.75rem", maxWidth: "28rem" }}
            onSubmit={(e) => {
              e.preventDefault();
              act(`/api/orgs/${orgId}`, { method: "PATCH", body: settings }, "Settings saved.");
            }}
          >
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="settings-name" className="form-label">Name</label>
              <input id="settings-name" className="form-input" maxLength={64} value={settings.name} onChange={(e) => setSettings({ ...settings, name: e.target.value })} />
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="settings-join" className="form-label">How people join</label>
              <select id="settings-join" className="form-input" value={settings.joinPolicy} onChange={(e) => setSettings({ ...settings, joinPolicy: e.target.value })}>
                <option value="invite">By invitation only</option>
                <option value="request">Invitation, or request and admin approval</option>
              </select>
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label htmlFor="settings-sharing" className="form-label">Sharing the organization&apos;s items</label>
              <select id="settings-sharing" className="form-input" value={settings.externalSharing} onChange={(e) => setSettings({ ...settings, externalSharing: e.target.value })}>
                <option value="none">Only with members of this organization</option>
                <option value="anyone">Also with people outside it</option>
              </select>
            </div>
            <button type="submit" className="btn btn-primary">Save settings</button>
          </form>
        </section>
      )}

      {isAdmin && (
        <section className="glass-panel mb-8" style={panel} aria-labelledby="org-audit-heading">
          <h3 id="org-audit-heading" style={{ marginTop: 0 }}>Audit log</h3>
          {audit.length === 0 ? <p>No activity yet.</p> : (
            <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "0.35rem", fontSize: "0.9rem" }}>
              {audit.map((r) => (
                <li key={r.ts}>
                  <strong>{ORG_ACTION_LABELS[r.action] || r.action}</strong>
                  <span style={{ color: "var(--text-muted)" }}>
                    {" "}· {new Date(r.ts.split("#")[0]).toLocaleString()} · by {members.find((m) => m.userId === r.actorUserId)?.fullName || r.actorUserId}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="glass-panel" style={{ ...panel, borderLeft: "4px solid var(--accent-pink)" }} aria-labelledby="danger-heading">
        <h3 id="danger-heading" style={{ marginTop: 0 }}>Danger zone</h3>
        {isOwner ? (
          <>
            {view.transfer ? (
              <div style={row}>
                <span>Ownership offered to {members.find((m) => m.userId === view.transfer.toUserId)?.fullName || "a member"}, waiting for them to accept.</span>
                <button type="button" className="btn btn-outline" onClick={() => act(`/api/orgs/${orgId}/transfer`, { method: "DELETE" }, "Offer withdrawn.")}>Withdraw offer</button>
              </div>
            ) : (
              <form
                style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end" }}
                onSubmit={(e) => {
                  e.preventDefault();
                  act(`/api/orgs/${orgId}/transfer`, { method: "POST", body: { toUserId: transferTo } }, "Ownership offered. It moves when they accept.");
                }}
              >
                <div className="form-group" style={{ margin: 0 }}>
                  <label htmlFor="transfer-to" className="form-label">Transfer ownership to</label>
                  <select id="transfer-to" className="form-input" value={transferTo} required onChange={(e) => setTransferTo(e.target.value)}>
                    <option value="" disabled>Choose a member…</option>
                    {members.filter((m) => m.userId !== user.userId).map((m) => <option key={m.userId} value={m.userId}>{m.fullName}</option>)}
                  </select>
                </div>
                <button type="submit" className="btn btn-outline">Offer ownership</button>
              </form>
            )}
            <form
              style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem", alignItems: "flex-end", marginTop: "1rem" }}
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await act(`/api/orgs/${orgId}`, { method: "DELETE", body: { confirmName } }, undefined, { reload: false });
                if (res.ok) router.push("/settings/organizations");
              }}
            >
              <div className="form-group" style={{ margin: 0 }}>
                <label htmlFor="confirm-name" className="form-label">Type &quot;{org.name}&quot; to delete it</label>
                <input id="confirm-name" className="form-input" value={confirmName} onChange={(e) => setConfirmName(e.target.value)} />
              </div>
              <button type="submit" className="btn btn-outline" style={{ color: "var(--accent-pink)", borderColor: "var(--accent-pink)" }} disabled={confirmName !== org.name}>
                Delete organization
              </button>
            </form>
            <p style={{ fontSize: "0.85rem", color: "var(--text-muted)" }}>Members lose access at once. You can restore it for 30 days.</p>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-outline"
            onClick={async () => {
              const res = await act(`/api/orgs/${orgId}/leave`, { method: "POST" }, undefined, { reload: false });
              if (res.ok) router.push("/settings/organizations");
            }}
          >
            Leave {org.name}
          </button>
        )}
      </section>
    </div>
  );
}
