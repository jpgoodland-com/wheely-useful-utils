"use client";

import { useCallback, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { useAuth } from "@/lib/AuthContext";
import { useReauth } from "@/components/ReauthDialog";
import { orgApi, ROLE_LABELS } from "@/components/orgs/api";
import { slugFromName } from "@/lib/orgs/validate";

export default function OrganizationsPage() {
  const router = useRouter();
  const { user, loading } = useAuth();
  const { fetchWithReauth, reauthDialog } = useReauth();
  const [orgs, setOrgs] = useState(null);
  const [message, setMessage] = useState("");
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [joinSlug, setJoinSlug] = useState("");
  const [joinMessage, setJoinMessage] = useState("");

  useEffect(() => {
    if (!loading && !user) router.push("/login");
  }, [user, loading, router]);

  const load = useCallback(async () => {
    const { ok, data } = await orgApi("/api/orgs");
    if (ok) setOrgs(data.orgs);
    else setMessage(data.error || "Couldn't load your organizations.");
  }, []);

  useEffect(() => {
    if (user) load();
  }, [user, load]);

  const create = async (e) => {
    e.preventDefault();
    setMessage("");
    const { ok, data } = await orgApi("/api/orgs", { method: "POST", body: { name, slug: slug || undefined } });
    if (!ok) return setMessage(data.error || "Couldn't create the organization.");
    router.push(`/settings/organizations/${data.orgId}`);
  };

  const requestToJoin = async (e) => {
    e.preventDefault();
    setMessage("");
    const { ok, data } = await orgApi("/api/orgs/join-requests", { method: "POST", body: { slug: joinSlug.trim(), message: joinMessage } });
    setMessage(ok ? `Request sent to ${data.orgName}. An admin will review it.` : data.error || "Couldn't send the request.");
    if (ok) {
      setJoinSlug("");
      setJoinMessage("");
    }
  };

  const transferAction = async (orgId, accept) => {
    setMessage("");
    const { ok, data } = accept
      ? await orgApi(`/api/orgs/${orgId}/transfer/accept`, { method: "POST", fetcher: fetchWithReauth })
      : await orgApi(`/api/orgs/${orgId}/transfer`, { method: "DELETE" });
    if (!ok && !data.reauthRequired) setMessage(data.error || "That didn't work.");
    else if (ok) setMessage(accept ? "You're now the owner." : "Transfer declined.");
    load();
  };

  const restore = async (orgId) => {
    const { ok, data } = await orgApi(`/api/orgs/${orgId}/restore`, { method: "POST", fetcher: fetchWithReauth });
    if (!ok && !data.reauthRequired) setMessage(data.error || "Couldn't restore it.");
    load();
  };

  if (loading || !user) return <div className="text-center mt-8">Loading...</div>;

  return (
    <div>
      {reauthDialog}
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings">Settings</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <span aria-current="page">Organizations</span>
      </nav>
      <div className="page-header">
        <h2>Organizations</h2>
      </div>
      {message && <p role="status">{message}</p>}

      <section className="glass-panel mb-8" style={{ padding: "1.5rem" }} aria-labelledby="my-orgs">
        <h3 id="my-orgs" style={{ marginTop: 0 }}>Your organizations</h3>
        {orgs === null && <p>Loading…</p>}
        {orgs?.length === 0 && <p>You&apos;re not in any organizations yet.</p>}
        <ul style={{ listStyle: "none", padding: 0, margin: 0, display: "grid", gap: "0.75rem" }}>
          {orgs?.map((o) => (
            <li key={o.orgId} style={{ display: "flex", flexWrap: "wrap", gap: "0.75rem", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                {o.deletedAt ? <strong>{o.name}</strong> : <Link href={`/settings/organizations/${o.orgId}`}><strong>{o.name}</strong></Link>}
                <span style={{ color: "var(--text-muted)", fontSize: "0.85rem" }}>
                  {" "}· {ROLE_LABELS[o.role]} · {o.memberCount} {o.memberCount === 1 ? "member" : "members"}
                  {o.deletedAt && ` · deleted, removed for good on ${new Date(o.purgeAfter).toLocaleDateString()}`}
                </span>
              </div>
              <div style={{ display: "flex", gap: "0.5rem" }}>
                {o.deletedAt && <button type="button" className="btn btn-outline" onClick={() => restore(o.orgId)}>Restore {o.name}</button>}
                {o.pendingTransferToMe && (
                  <>
                    <button type="button" className="btn btn-primary" onClick={() => transferAction(o.orgId, true)}>Accept ownership of {o.name}</button>
                    <button type="button" className="btn btn-outline" onClick={() => transferAction(o.orgId, false)}>Decline</button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      </section>

      <section className="glass-panel mb-8" style={{ padding: "1.5rem" }} aria-labelledby="create-org">
        <h3 id="create-org" style={{ marginTop: 0 }}>Create an organization</h3>
        <form onSubmit={create} style={{ display: "grid", gap: "0.75rem", maxWidth: "28rem" }}>
          <div className="form-group" style={{ margin: 0 }}>
            <label htmlFor="org-name" className="form-label">Name</label>
            <input id="org-name" className="form-input" maxLength={64} value={name} required onChange={(e) => {
              setName(e.target.value);
              if (!slugEdited) setSlug(slugFromName(e.target.value));
            }} />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label htmlFor="org-slug" className="form-label">Short name</label>
            <input id="org-slug" className="form-input" maxLength={32} value={slug} onChange={(e) => { setSlug(e.target.value); setSlugEdited(true); }} />
          </div>
          <button type="submit" className="btn btn-primary">Create organization</button>
        </form>
      </section>

      <section className="glass-panel mb-8" style={{ padding: "1.5rem" }} aria-labelledby="join-org">
        <h3 id="join-org" style={{ marginTop: 0 }}>Ask to join an organization</h3>
        <p style={{ fontSize: "0.9rem", color: "var(--text-muted)" }}>Have an invitation link? Just open it. Otherwise, enter the organization&apos;s short name to send a request.</p>
        <form onSubmit={requestToJoin} style={{ display: "grid", gap: "0.75rem", maxWidth: "28rem" }}>
          <div className="form-group" style={{ margin: 0 }}>
            <label htmlFor="join-slug" className="form-label">Organization short name</label>
            <input id="join-slug" className="form-input" maxLength={32} value={joinSlug} required onChange={(e) => setJoinSlug(e.target.value)} />
          </div>
          <div className="form-group" style={{ margin: 0 }}>
            <label htmlFor="join-message" className="form-label">Message (optional)</label>
            <input id="join-message" className="form-input" maxLength={200} value={joinMessage} onChange={(e) => setJoinMessage(e.target.value)} />
          </div>
          <button type="submit" className="btn btn-outline">Send request</button>
        </form>
      </section>
    </div>
  );
}
