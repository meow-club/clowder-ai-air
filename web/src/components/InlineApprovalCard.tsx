import { useEffect, useMemo, useState } from "react";
import { Check, CheckSquare, ShieldCheck, X } from "lucide-react";
import type { Agent, Approval } from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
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
  const [note, setNote] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => {
    setPickedOptId(defaultOptId);
  }, [defaultOptId, approval.id]);

  const isPending = approval.status === "pending";
  const label =
    approval.actionLabel ||
    (approval.kind === "decision" ? L("方案拍板", "Decision") : L("系统审批", "Approval"));

  async function runResolve(body: {
    decision: "approve" | "reject" | "choose";
    option?: string;
    reason?: string;
  }) {
    if (submitting) return;
    setSubmitting(true);
    setErrMsg("");
    try {
      await onResolve(approval.id, body);
      setRejectOpen(false);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setSubmitting(false);
    }
  }

  function renderChip() {
    if (approval.status === "approved") {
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
    if (approval.status === "rejected") {
      return (
        <span className="inline-apr-chip is-rejected">
          <X size={11} /> {L("已拒绝", "Rejected")}
        </span>
      );
    }
    if (approval.status === "canceled") {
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

  const previewRows = approval.preview ?? [];
  const options = approval.options ?? [];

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

      {approval.kind === "decision" && options.length > 0 && (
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
        </div>
      )}

      {isPending ? (
        approval.kind === "decision" ? (
          <div className="inline-apr-input-row">
            {approval.allowNote && (
              <input
                type="text"
                className="inline-apr-input"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    const picked = options.find((o) => o.id === pickedOptId) ?? options[0];
                    void runResolve({
                      decision: "choose",
                      option: picked?.id ?? picked?.label ?? "",
                      reason: note,
                    });
                  }
                }}
                placeholder={L(
                  `可选附言（随拍板结果一起发给${agent?.displayName || approval.agentName || "成员"}）`,
                  `Optional note for ${agent?.displayName || approval.agentName || "member"}`,
                )}
                disabled={submitting}
              />
            )}
            <button
              type="button"
              className="btn primary"
              disabled={submitting}
              onClick={() => {
                const picked = options.find((o) => o.id === pickedOptId) ?? options[0];
                void runResolve({
                  decision: "choose",
                  option: picked?.id ?? picked?.label ?? "",
                  reason: note,
                });
              }}
            >
              <Check size={13} />
              <span>{submitting ? L("提交中…", "Submitting…") : L("确认拍板", "Confirm decision")}</span>
            </button>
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
                    `写一句拒绝理由（可选，会回传给${agent?.displayName || approval.agentName || "成员"}）`,
                    `Optional reason for rejecting (sent to ${agent?.displayName || approval.agentName || "member"})`,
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
                  <span>{submitting ? L("执行中…", "Running…") : L("批准并执行", "Approve & run")}</span>
                </button>
              </div>
            </div>
          </>
        )
      ) : (
        <div className="inline-apr-settled">
          <div className="inline-apr-settled-main">
            {approval.status === "approved"
              ? approval.chosenOption
                ? L(`已拍板：${approval.chosenOption}`, `Decided: ${approval.chosenOption}`)
                : L("已批准", "Approved")
              : approval.status === "rejected"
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
              {approval.kind === "decision"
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
