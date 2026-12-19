import { useEffect, useMemo, useRef, useState } from "react";
import { Check, CheckSquare, Pencil, ShieldCheck, X } from "lucide-react";
import type { Agent, Approval } from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import {
  buildDecisionSkipSubmission,
  classifyApprovalState,
  resolveDecisionForm,
} from "../lib/approvalCard";
import { useI18n } from "../lib/i18n";
import "./InlineApprovalCard.css";

interface Props {
  approval: Approval;
  agents: Agent[];
  onResolve: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
}

export function InlineApprovalCard({ approval, agents, onResolve }: Props) {
  const { L } = useI18n();
  const agent = useMemo(
    () => (approval.agentId ? agents.find((a) => a.id === approval.agentId) : undefined),
    [agents, approval.agentId],
  );

  const defaultOptId = useMemo(() => {
    const opts = approval.options ?? [];
    if (opts.length === 0) return "";
    const rec = opts.find((o) => o.recommended);
    return rec ? rec.id : opts[0].id;
  }, [approval.options]);

  const [pickedOptId, setPickedOptId] = useState(defaultOptId);
  const [customNote, setCustomNote] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [submittingAction, setSubmittingAction] = useState<
    "approve" | "reject" | "choose" | "skip" | null
  >(null);
  const [errMsg, setErrMsg] = useState("");
  const customInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPickedOptId(defaultOptId);
  }, [defaultOptId, approval.id]);

  useEffect(() => {
    setCustomNote("");
    setRejectOpen(false);
    setRejectReason("");
    setErrMsg("");
  }, [approval.id]);

  const previewRows = approval.preview ?? [];
  const options = approval.options ?? [];
  const submitting = submittingAction !== null;
  const approvalState = classifyApprovalState(approval);
  const isPending = approvalState === "pending";
  const decisionForm = resolveDecisionForm({
    options,
    allowNote: approval.allowNote,
    pickedOptId,
    customNote,
  });
  const isCustomActive = isPending && decisionForm.isCustomActive;
  const hasCustomReply = approvalState === "custom_reply";
  const label =
    approval.actionLabel ||
    (approval.kind === "decision" ? L("方案拍板", "Decision") : L("系统审批", "Approval"));
  const targetName = agent?.displayName || approval.agentName || L("成员", "member");

  async function runResolve(
    body: {
      decision: "approve" | "reject" | "choose";
      option?: string;
      reason?: string;
    },
    actionKey: "approve" | "reject" | "choose" | "skip" = body.decision,
  ) {
    if (submitting) return;
    setSubmittingAction(actionKey);
    setErrMsg("");
    try {
      await onResolve(approval.id, body);
      setRejectOpen(false);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmittingAction(null);
    }
  }

  function renderChip() {
    if (approvalState === "approved") {
      if (approval.execStatus === "failed") {
        return (
          <span className="inline-apr-chip is-failed">
            <X size={11} /> {L("已批准 · 执行失败", "Approved · Failed")}
          </span>
        );
      }
      return (
        <span className="inline-apr-chip is-approved">
          <Check size={11} />{" "}
          {approval.kind === "decision" ? L("已拍板", "Decided") : L("已批准", "Approved")}
        </span>
      );
    }
    if (approvalState === "custom_reply") {
      return (
        <span className="inline-apr-chip is-approved">
          <Check size={11} /> {L("已回复", "Responded")}
        </span>
      );
    }
    if (approvalState === "skipped") {
      return <span className="inline-apr-chip is-rejected">{L("已跳过", "Skipped")}</span>;
    }
    if (approvalState === "rejected") {
      return (
        <span className="inline-apr-chip is-rejected">
          <X size={11} /> {L("已拒绝", "Rejected")}
        </span>
      );
    }
    if (approvalState === "canceled") {
      return <span className="inline-apr-chip is-rejected">{L("已撤回", "Canceled")}</span>;
    }
    if (approval.kind === "decision") {
      return (
        <span className="inline-apr-chip is-decision">
          <CheckSquare size={11} /> {label}
        </span>
      );
    }
    return (
      <span className="inline-apr-chip is-action">
        <ShieldCheck size={11} /> {label}
      </span>
    );
  }

  function submitDecision() {
    if (!decisionForm.submission) return;
    void runResolve(decisionForm.submission, decisionForm.submission.decision);
  }

  function submitSkip() {
    void runResolve(buildDecisionSkipSubmission(), "skip");
  }

  return (
    <div className="inline-apr-card" data-approval-id={approval.id}>
      <div className="inline-apr-head">
        <div className="inline-apr-head-left">
          {agent && <AgentAvatar agent={agent} size={AVATAR_SIZE.inline} />}
          <span className="inline-apr-title">{approval.title}</span>
        </div>
        {renderChip()}
      </div>

      {approval.summary && <div className="inline-apr-summary">{approval.summary}</div>}

      {previewRows.length > 0 && (
        <div className="inline-apr-kv">
          {previewRows.map((row, idx) => (
            <div className="inline-apr-kv-row" key={`${row.label}-${idx}`}>
              <span className="inline-apr-kv-k">{row.label}</span>
              <span className="inline-apr-kv-v">
                {row.mono ? <span className="inline-apr-mono">{row.value}</span> : row.value}
              </span>
            </div>
          ))}
        </div>
      )}

      {approval.kind === "decision" && (options.length > 0 || (isPending && approval.allowNote)) && (
        <div className="inline-apr-opts">
          {options.map((opt) => {
            const isPicked = isPending
              ? pickedOptId === opt.id
              : approval.chosenOption === opt.label;
            return (
              <button
                key={opt.id}
                type="button"
                className={`inline-apr-opt${isPicked ? " is-picked" : ""}`}
                disabled={!isPending || submitting}
                onClick={() => setPickedOptId(opt.id)}
              >
                <span className="inline-apr-radio" aria-hidden="true" />
                <span>
                  <div className="inline-apr-opt-label">{opt.label}</div>
                  {opt.description && <div className="inline-apr-opt-desc">{opt.description}</div>}
                </span>
              </button>
            );
          })}
          {isPending && approval.allowNote && (
            <div
              className={`inline-apr-opt inline-apr-other${isCustomActive ? " is-picked" : ""}${decisionForm.hasUnusedCustomDraft ? " is-inactive-draft" : ""}`}
              onClick={() => {
                if (submitting) return;
                setPickedOptId("");
                customInputRef.current?.focus();
              }}
            >
              <span className="inline-apr-other-ico" aria-hidden="true">
                <Pencil size={13} />
              </span>
              <input
                ref={customInputRef}
                type="text"
                className="inline-apr-other-input"
                value={customNote}
                onFocus={() => setPickedOptId("")}
                onChange={(e) => {
                  setPickedOptId("");
                  setCustomNote(e.target.value);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (customNote.trim()) submitDecision();
                  }
                }}
                placeholder={L(
                  "其他，或自行撰写回复",
                  "Something else, or write your own response",
                )}
                disabled={submitting}
              />
            </div>
          )}
        </div>
      )}

      {isPending ? (
        approval.kind === "decision" ? (
          <div className="inline-apr-foot">
            {isCustomActive && !decisionForm.canSubmit ? (
              <span className="inline-apr-gate-hint">
                {L("输入你的想法后提交，或直接跳过", "Type your response to submit, or skip")}
              </span>
            ) : decisionForm.hasUnusedCustomDraft ? (
              <span className="inline-apr-gate-hint">
                {L(
                  "已选预设方案，自定义内容不会一并发送",
                  "Preset selected; custom text won't be sent",
                )}
              </span>
            ) : null}
            <div className="inline-apr-btns">
              <button
                type="button"
                className="btn"
                disabled={submitting}
                title={
                  customNote.trim()
                    ? L(
                        "跳过本次拍板，不发送已输入内容",
                        "Skip this decision without sending your draft",
                      )
                    : L("跳过本次拍板，关闭待办", "Skip this decision and dismiss pending item")
                }
                onClick={submitSkip}
              >
                <span>
                  {submittingAction === "skip"
                    ? L("跳过中…", "Skipping…")
                    : L("跳过", "Skip")}
                </span>
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={submitting || !decisionForm.canSubmit}
                onClick={submitDecision}
              >
                <Check size={13} />
                <span>
                  {submittingAction === "choose" || submittingAction === "reject"
                    ? L("提交中…", "Submitting…")
                    : L("提交", "Submit")}
                </span>
              </button>
            </div>
          </div>
        ) : (
          <>
            {rejectOpen && (
              <div className="inline-apr-input-row">
                <input
                  type="text"
                  className="inline-apr-input"
                  autoFocus
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                      void runResolve({ decision: "reject", reason: rejectReason });
                    } else if (e.key === "Escape") {
                      setRejectOpen(false);
                    }
                  }}
                  placeholder={L(
                    `写一句拒绝理由（可选，会回传给${targetName}）`,
                    `Optional reason for rejecting (sent to ${targetName})`,
                  )}
                  disabled={submitting}
                />
                <button
                  type="button"
                  className="btn danger"
                  disabled={submitting}
                  onClick={() => void runResolve({ decision: "reject", reason: rejectReason })}
                >
                  {L("确认拒绝", "Reject")}
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={submitting}
                  onClick={() => setRejectOpen(false)}
                >
                  {L("取消", "Cancel")}
                </button>
              </div>
            )}
            <div className="inline-apr-foot">
              <span className="inline-apr-gate-hint">
                {L("服务端门禁 · 批准前不产生副作用", "Server-gated · No side effects until approved")}
              </span>
              <div className="inline-apr-btns">
                {!rejectOpen && (
                  <button
                    type="button"
                    className="btn"
                    disabled={submitting}
                    onClick={() => setRejectOpen(true)}
                  >
                    {L("拒绝", "Reject")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn primary"
                  disabled={submitting}
                  onClick={() => void runResolve({ decision: "approve" })}
                >
                  <Check size={13} />
                  <span>
                    {submittingAction === "approve"
                      ? L("执行中…", "Running…")
                      : L("批准并执行", "Approve & run")}
                  </span>
                </button>
              </div>
            </div>
          </>
        )
      ) : (
        <div className="inline-apr-settled">
          <div className="inline-apr-settled-main">
            {approvalState === "approved"
              ? approval.chosenOption
                ? L(`已拍板：${approval.chosenOption}`, `Decided: ${approval.chosenOption}`)
                : L("已批准", "Approved")
              : approvalState === "custom_reply"
                ? L("自定义回复", "Custom response")
                : approvalState === "skipped"
                  ? L("已跳过", "Skipped")
                  : approvalState === "rejected"
                    ? L("已拒绝", "Rejected")
                    : L("已撤回", "Canceled")}
          </div>
          {approval.execStatus === "succeeded" && approval.execSummary && (
            <div className="inline-apr-settled-sub">{approval.execSummary}</div>
          )}
          {approval.execStatus === "failed" && approval.execError && (
            <div className="inline-apr-settled-err">
              {L(`执行失败：${approval.execError}`, `Execution failed: ${approval.execError}`)}
            </div>
          )}
          {approval.decisionReason && (
            <div className="inline-apr-settled-sub">
              {hasCustomReply
                ? approval.decisionReason
                : approval.kind === "decision"
                  ? L(`附言：${approval.decisionReason}`, `Note: ${approval.decisionReason}`)
                  : L(`理由：${approval.decisionReason}`, `Reason: ${approval.decisionReason}`)}
            </div>
          )}
        </div>
      )}

      {errMsg && <div className="inline-apr-settled-err">{errMsg}</div>}
    </div>
  );
}
