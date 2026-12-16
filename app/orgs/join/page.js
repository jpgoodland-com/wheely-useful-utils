"use client";

import { Suspense, useEffect, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useAuth } from "@/lib/AuthContext";
import { orgApi, ROLE_LABELS } from "@/components/orgs/api";

function JoinForm() {
  const router = useRouter();
  const token = useSearchParams().get("token") || "";
  const { user, loading } = useAuth();
  const [invite, setInvite] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!loading && !user) router.push(`/login?next=${encodeURIComponent(`/orgs/join?token=${token}`)}`);
  }, [user, loading, router, token]);

  useEffect(() => {
    if (!user) return;
    orgApi(`/api/orgs/invites/accept?token=${encodeURIComponent(token)}`).then(({ ok, data }) => {
      if (ok) setInvite(data);
      else setError(data.error || "This invitation is invalid, used up or expired.");
    });
  }, [user, token]);

  const accept = async () => {
    setBusy(true);
    const { ok, data } = await orgApi("/api/orgs/invites/accept", { method: "POST", body: { token } });
    setBusy(false);
    if (ok) router.push(`/settings/organizations/${data.orgId}`);
    else setError(data.error || "Couldn't join.");
  };

  if (loading || !user) return <div className="text-center mt-8">Loading...</div>;

  return (
    <div style={{ display: "flex", justifyContent: "center", padding: "2rem" }}>
      <div className="glass-panel" style={{ width: "100%", maxWidth: "440px", padding: "1.5rem" }}>
        <h2 className="text-center">Join an organization</h2>
        {error && <div className="form-error mb-4" role="alert">{error}</div>}
        {invite && (
          <>
            <p>
              You&apos;re invited to join <strong>{invite.orgName}</strong> as {invite.role === "admin" ? "an" : "a"} {ROLE_LABELS[invite.role].toLowerCase()}.
            </p>
            <button type="button" className="btn btn-primary w-100" onClick={accept} disabled={busy}>
              {busy ? "Joining…" : `Join ${invite.orgName}`}
            </button>
          </>
        )}
        <p className="text-center mt-4"><Link href="/settings/organizations">Your organizations</Link></p>
      </div>
    </div>
  );
}

export default function JoinPage() {
  return (
    <Suspense fallback={<div className="text-center mt-8">Loading...</div>}>
      <JoinForm />
    </Suspense>
  );
}
