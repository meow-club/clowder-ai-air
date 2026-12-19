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
  | { decision: "choose"; option: string }
  | { decision: "reject"; reason: string };

export interface ResolvedDecisionForm {
  isCustomActive: boolean;
  hasUnusedCustomDraft: boolean;
  canSubmit: boolean;
  submission: DecisionSubmission | null;
}

/**
 * Pure state resolver for decision cards enforcing strict mutual exclusion
 * between preset radio options and the trailing custom response input.
 */
export function resolveDecisionForm(state: DecisionFormState): ResolvedDecisionForm {
  const isCustomActive = state.allowNote && state.pickedOptId === "";
  const trimmedNote = state.customNote.trim();
  const hasUnusedCustomDraft = !isCustomActive && state.allowNote && trimmedNote.length > 0;

  if (isCustomActive) {
    if (!trimmedNote) {
      return {
        isCustomActive: true,
        hasUnusedCustomDraft: false,
        canSubmit: false,
        submission: null,
      };
    }
    return {
      isCustomActive: true,
      hasUnusedCustomDraft: false,
      canSubmit: true,
      submission: {
        decision: "reject",
        reason: trimmedNote,
      },
    };
  }

  const picked = state.options.find((o) => o.id === state.pickedOptId) ?? state.options[0];
  if (!picked) {
    return {
      isCustomActive: false,
      hasUnusedCustomDraft,
      canSubmit: false,
      submission: null,
    };
  }

  return {
    isCustomActive: false,
    hasUnusedCustomDraft,
    canSubmit: true,
    submission: {
      decision: "choose",
      option: picked.id ?? picked.label ?? "",
    },
  };
}

export function buildDecisionSkipSubmission(): DecisionSubmission {
  return {
    decision: "reject",
    reason: "",
  };
}
