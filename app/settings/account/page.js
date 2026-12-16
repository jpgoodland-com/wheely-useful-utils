"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/lib/AuthContext";
import Link from "next/link";
import { UserX, ChevronRight } from "lucide-react";
import { DeletionDecisionsDialog } from "@/components/DeletionDecisionsDialog";
import { useReauth } from "@/components/ReauthDialog";

export default function AccountSettingsPage() {
  const router = useRouter();
  const { user, loading, logoutLocally } = useAuth();
  const { fetchWithReauth, reauthDialog } = useReauth();

  useEffect(() => {
    if (!loading && !user) {
      router.push("/login");
    }
  }, [user, loading, router]);

  // Capacity plans other people can edit, and organizations with other
  // members, need a transfer-or-delete decision before the account goes.
  const [review, setReview] = useState(null); // { planReview, orgReview }
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");

  const loadReview = async () => {
    const [plans, orgs] = await Promise.all([fetch("/api/capacity-plans/deletion-review"), fetch("/api/orgs/deletion-review")]);
    if (!plans.ok || !orgs.ok) throw new Error("review");
    return { planReview: await plans.json(), orgReview: await orgs.json() };
  };

  const deleteAccount = async ({ capacityPlanDecisions = {}, orgDecisions = {} } = {}) => {
    setDeleting(true);
    setDeleteError("");
    try {
      const res = await fetchWithReauth("/api/auth/delete-account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capacityPlanDecisions, orgDecisions }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        setReview(null);
        alert("Your account and data have been successfully deleted.");
        logoutLocally();
        return;
      }
      if (res.status === 409 && (data.plansRequiringDecision || data.orgsRequiringDecision)) {
        // Someone gained access or joined since the review; ask again.
        setReview(await loadReview());
        setDeleteError("Your plans or organizations changed since you started. Please review them again.");
      } else if (review) {
        setDeleteError(data.error || "Failed to delete account.");
      } else {
        alert(`Error: ${data.error || "Failed to delete account."}`);
      }
    } catch (e) {
      alert("Error: Failed to delete account.");
    } finally {
      setDeleting(false);
    }
  };

  const handleDeleteAccount = async () => {
    let found;
    try {
      found = await loadReview();
    } catch {
      alert("Error: Couldn't check your capacity plans and organizations. Please try again.");
      return;
    }
    if (found.planReview.needsDecision.length > 0 || found.orgReview.needsDecision.length > 0) {
      setDeleteError("");
      setReview(found);
      return;
    }
    const plans = found.planReview.autoDelete.length
      ? `\n\nThese capacity plans will also be deleted: ${found.planReview.autoDelete.map((p) => p.name).join(", ")}.`
      : "";
    const orgs = found.orgReview.autoDelete.length
      ? `\n\nThese organizations will also be deleted: ${found.orgReview.autoDelete.map((o) => o.name).join(", ")}.`
      : "";
    if (
      !confirm(
        `Are you sure you want to permanently delete your account and all associated data? This action cannot be undone.${plans}${orgs}`
      )
    )
      return;
    await deleteAccount();
  };

  if (loading || !user) {
    return <div className="text-center mt-8">Loading...</div>;
  }

  return (
    <div>
      {reauthDialog}
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/dashboard">Dashboard</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <Link href="/settings">Settings</Link>
        <ChevronRight size={14} className="separator" aria-hidden="true" />
        <span aria-current="page">Account</span>
      </nav>

      <div className="page-header">
        <h2>Account Settings</h2>
      </div>

      {/* Profile Info */}
      <div className="glass-panel mb-8" style={{ padding: "1.5rem" }}>
        <h3 style={{ margin: "0 0 1rem" }}>Profile</h3>
        <div className="detail-grid">
          <span style={{ color: "var(--text-muted)" }}>Name</span>
          <span>
            {user.firstName
              ? `${user.firstName} ${user.lastName || ""}`.trim()
              : user.username}
          </span>
          <span style={{ color: "var(--text-muted)" }}>Username</span>
          <span>{user.username}</span>
          <span style={{ color: "var(--text-muted)" }}>Email</span>
          <span>{user.email}</span>
          <span style={{ color: "var(--text-muted)" }}>Role</span>
          <span>{user.isAdmin ? "Administrator" : "User"}</span>
        </div>
      </div>

      {/* Danger Zone */}
      <div
        className="glass-panel"
        style={{
          padding: "1.5rem",
          borderLeft: "4px solid var(--accent-pink)",
        }}
      >
        <h3 style={{ margin: "0 0 1rem" }}>Danger Zone</h3>
        <p
          style={{
            fontSize: "0.875rem",
            color: "var(--text-muted)",
            marginBottom: "1rem",
          }}
        >
          Permanently delete your account, your configurations, and all
          associated data.
        </p>
        <button
          onClick={handleDeleteAccount}
          className="btn btn-outline"
          style={{
            color: "var(--accent-pink)",
            borderColor: "var(--accent-pink)",
          }}
        >
          <UserX size={18} /> Delete Account
        </button>
      </div>

      {review && (
        <DeletionDecisionsDialog
          planReview={review.planReview}
          orgReview={review.orgReview}
          busy={deleting}
          error={deleteError}
          onCancel={() => setReview(null)}
          onConfirm={(decisions) => {
            if (confirm("Permanently delete your account and all associated data? This action cannot be undone.")) {
              deleteAccount(decisions);
            }
          }}
        />
      )}
    </div>
  );
}
