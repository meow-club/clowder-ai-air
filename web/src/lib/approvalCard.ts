import type { Approval, ApprovalOption } from "./api";

export type ApprovalSettledState =
  | "pending"
  | "approved"
  | "custom_reply"
  | "skipped"
  | "rejected"
  | "canceled";

/**
 * Classifies an approval/decision into its canonical display state so inline
 * cards, desktop inbox history, and mobile inbox history stay strictly aligned.
 *
 * For `kind === "decision"`, `status === "rejected"` encodes two outcomes:
 * - non-empty `decisionReason` -> user submitted a custom response (`custom_reply`)
 * - empty `decisionReason` -> user skipped the decision card (`skipped`)
 */
export function classifyApprovalState(
  approval: Pick<Approval, "kind" | "status" | "decisionReason">,
): ApprovalSettledState {
  if (approval.status === "pending") return "pending";
  if (approval.status === "approved") return "approved";
  if (approval.status === "canceled") return "canceled";
  if (approval.kind === "decision") {
    return approval.decisionReason?.trim() ? "custom_reply" : "skipped";
  }
  return "rejected";
}

export interface DecisionFormState {
  options: ApprovalOption[];
  allowNote: boolean;
  pickedOptId: string;
  customNote: string;
}

export type DecisionSubmission =
  | { decision: "choose"; option: string; reason?: string }
  | { decision: "reject"; reason: string };

export const DECISION_NOTE_MAX_RUNES = 500;

export function countNoteRunes(text: string) {
  return Array.from(text).length;
}

export function resolveDecisionForm(state: DecisionFormState) {
  const reason = state.allowNote ? state.customNote.trim() : "";
  const count = countNoteRunes(reason);
  const picked = state.options.find((o) => o.id === state.pickedOptId);
  let submission: DecisionSubmission | null = null;
  if (count <= DECISION_NOTE_MAX_RUNES) {
    if (picked) {
      submission = { decision: "choose", option: picked.id, ...(reason && { reason }) };
    } else if (reason) {
      submission = { decision: "reject", reason };
    }
  }
  return { picked, count, canSubmit: !!submission, submission };
}

export function buildDecisionSkipSubmission(): DecisionSubmission {
  return {
    decision: "reject",
    reason: "",
  };
}
