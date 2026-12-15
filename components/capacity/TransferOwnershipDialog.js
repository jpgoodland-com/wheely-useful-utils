"use client";

import { DeletionDecisionsDialog } from "@/components/DeletionDecisionsDialog";

/**
 * Account deletion decisions for capacity plans only. A thin wrapper over
 * DeletionDecisionsDialog, which also covers organizations.
 */
export function TransferOwnershipDialog({ review, busy, error, onCancel, onConfirm }) {
  return (
    <DeletionDecisionsDialog
      planReview={review}
      busy={busy}
      error={error}
      onCancel={onCancel}
      onConfirm={({ capacityPlanDecisions }) => onConfirm(capacityPlanDecisions)}
    />
  );
}
