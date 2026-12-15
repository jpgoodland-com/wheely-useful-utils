"use client";

import { useState } from "react";
import { Modal } from "@/components/Modal";
import { MAX_OWNED_PLANS } from "@/lib/capacity/constants";
import { MAX_OWNED_ORGS } from "@/lib/orgs/validate";
import styles from "@/components/capacity/Capacity.module.css";

/**
 * Account deletion: for each owned capacity plan other people can edit, and
 * each owned organization with other members, choose a new owner or delete
 * it. Items nobody else uses are listed as deleted with the account.
 *
 *   onConfirm({ capacityPlanDecisions, orgDecisions })
 */
export function DeletionDecisionsDialog({ planReview, orgReview, busy, error, onCancel, onConfirm }) {
  const plans = planReview?.needsDecision || [];
  const orgs = orgReview?.needsDecision || [];
  const [planDecisions, setPlanDecisions] = useState({});
  const [orgDecisions, setOrgDecisions] = useState({});
  const complete = plans.every((p) => planDecisions[p.planId]) && orgs.every((o) => orgDecisions[o.orgId]);

  const subtitle = plans.length && orgs.length
    ? "Some of your plans and organizations are shared with other people."
    : orgs.length
      ? "Some of your organizations have other members."
      : "Some of your capacity plans are shared with people who can edit them.";

  return (
    <Modal
      title="Before you delete your account"
      subtitle={subtitle}
      onClose={onCancel}
      size="md"
      footer={
        <>
          <button type="button" className="btn btn-outline" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className={`btn btn-primary ${styles.dangerBtn}`}
            onClick={() => onConfirm({ capacityPlanDecisions: planDecisions, orgDecisions })}
            disabled={!complete || busy}
          >
            {busy ? "Deleting…" : "Delete my account"}
          </button>
        </>
      }
    >
      {error && (
        <div className={`${styles.notice} ${styles.error}`} role="alert">
          {error}
        </div>
      )}
      {orgs.length > 0 && (
        <DecisionList
          heading={plans.length ? "Organizations" : null}
          hint={`Transfer an organization to keep it for its members, or delete it for everyone. Each person can own up to ${MAX_OWNED_ORGS} organizations.`}
          items={orgs}
          idKey="orgId"
          decisions={orgDecisions}
          setDecisions={setOrgDecisions}
          candidateLabel={(c) => `Transfer to ${c.fullName}${c.role === "admin" ? " (admin)" : ""}`}
        />
      )}
      {plans.length > 0 && (
        <DecisionList
          heading={orgs.length ? "Capacity plans" : null}
          hint={`Transfer a plan to keep it for your team, or delete it for everyone. Each person can own up to ${MAX_OWNED_PLANS} plans.`}
          items={plans}
          idKey="planId"
          decisions={planDecisions}
          setDecisions={setPlanDecisions}
          candidateLabel={(c) => `Transfer to ${c.fullName}${c.atLimit ? ` (already owns ${MAX_OWNED_PLANS})` : ""}`}
        />
      )}
      <AlsoDeleted items={orgReview?.autoDelete} noun={["organization", "organizations"]} reason="has no other members" />
      <AlsoDeleted items={planReview?.autoDelete} noun={["plan", "plans"]} reason="can't be edited by anyone else" />
    </Modal>
  );
}

function DecisionList({ heading, hint, items, idKey, decisions, setDecisions, candidateLabel }) {
  const choose = (id, value) =>
    setDecisions({ ...decisions, [id]: value === "delete" ? { action: "delete" } : { action: "transfer", newOwnerId: value } });
  const current = (id) => {
    const d = decisions[id];
    return d ? (d.action === "delete" ? "delete" : d.newOwnerId) : "";
  };
  return (
    <>
      {heading && <h3 style={{ fontSize: "0.95rem", margin: "0 0 0.5rem" }}>{heading}</h3>}
      <p className={styles.hint} style={{ marginBottom: "1rem" }}>{hint}</p>
      <ul className={styles.list} style={{ marginBottom: "1.25rem" }}>
        {items.map((item) => (
          <li key={item[idKey]} className={styles.listItem} style={{ flexWrap: "wrap" }}>
            <label htmlFor={`decision-${item[idKey]}`} style={{ color: "var(--text-main)", fontWeight: 600 }}>
              {item.name}
            </label>
            <select id={`decision-${item[idKey]}`} className="form-input" value={current(item[idKey])} onChange={(e) => choose(item[idKey], e.target.value)}>
              <option value="" disabled>
                Choose…
              </option>
              {item.candidates.map((c) => (
                <option key={c.userId} value={c.userId} disabled={c.atLimit}>
                  {candidateLabel(c)}
                </option>
              ))}
              <option value="delete">Delete for everyone</option>
            </select>
          </li>
        ))}
      </ul>
    </>
  );
}

function AlsoDeleted({ items, noun, reason }) {
  if (!items?.length) return null;
  const one = items.length === 1;
  return (
    <>
      <h3 style={{ fontSize: "0.95rem", margin: "1rem 0 0.5rem" }}>Also deleted</h3>
      <p className={styles.hint}>
        {items.map((p) => p.name).join(", ")}: {one ? `this ${noun[0]} ${reason}` : `these ${noun[1]} ${reason.replace(/^has /, "have ").replace(/^can't/, "can't")}`}, so{" "}
        {one ? "it is" : "they are"} deleted with your account.
      </p>
    </>
  );
}
