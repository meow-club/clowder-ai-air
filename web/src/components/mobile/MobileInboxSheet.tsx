import { X } from "lucide-react";
import { useMemo, useState } from "react";
import { api, type Agent, type Approval } from "../../lib/api";
import { classifyApprovalState } from "../../lib/approvalCard";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { ApprovalHistoryWorks } from "../ApprovalWorks";
import { InlineApprovalCard } from "../InlineApprovalCard";
import { MobileBottomSheet } from "../MobileBottomSheet";
import type { MultiHostInboxEntry } from "./mobileTypes";

export interface MobileInboxSheetProps {
  open: boolean;
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  agents: Agent[];
  pendingByHost: Record<string, MultiHostInboxEntry[]>;
  handledApprovals: Approval[];
  L: (zh: string, en: string) => string;
  onClose: () => void;
  onSelectTopic: (tid: string, hostId?: string) => void;
  setTopicApprovals: React.Dispatch<React.SetStateAction<Record<string, Approval>>>;
  refreshAllHostsInbox: () => Promise<void>;
  showToast: (msg: string) => void;
}

export function MobileInboxSheet({
  open,
  hosts,
  activeHost,
  agents,
  pendingByHost,
  handledApprovals,
  L,
  onClose,
  onSelectTopic,
  setTopicApprovals,
  refreshAllHostsInbox,
  showToast,
}: MobileInboxSheetProps) {
  const [inboxTab, setInboxTab] = useState<"pending" | "history">("pending");
  const [inboxScope, setInboxScope] = useState<"all" | "current">("all");

  const visibleInboxEntries = useMemo(() => {
    const all =
      inboxScope === "all"
        ? Object.values(pendingByHost).flat()
        : pendingByHost[activeHost?.deviceId ?? ""] ?? [];
    return all.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));
  }, [pendingByHost, inboxScope, activeHost?.deviceId]);

  const handleResolveInboxApproval = async (
    entry: MultiHostInboxEntry,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => {
    const apr = entry.approval;
    if (!apr) return;
    try {
      const payload = { ...body, decidedBy: L("手机端", "Mobile") };
      if (entry.hostId === activeHost?.deviceId) {
        const updated = await api.resolveApproval(apr.id, payload);
        setTopicApprovals((prev) => ({ ...prev, [updated.id]: updated }));
      } else {
        const res = await relayClient.request(
          `/api/v1/approvals/${encodeURIComponent(apr.id)}/resolve`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
          entry.hostId,
        );
        if (!res.ok) {
          let message: string | undefined;
          try {
            message = res.json<{ error?: string }>()?.error;
          } catch {
            // A relay failure may have a non-JSON response.
          }
          throw new Error(message || `HTTP ${res.status}`);
        }
      }
      const selected = apr.options?.find((opt) => opt.id === body.option)?.label;
      showToast(
        selected
          ? L(`已选：${selected}`, `Selected: ${selected}`)
          : body.decision === "approve"
            ? L("已批准", "Approved")
            : apr.kind === "decision"
              ? body.reason?.trim()
                ? L("已回复", "Responded")
                : L("已跳过", "Skipped")
              : L("已拒绝", "Rejected"),
      );
      await refreshAllHostsInbox();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
      throw e;
    }
  };

  return (
    <MobileBottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={L("收件箱", "Inbox")}
      header={
        <>
          <h3>{L("收件箱", "Inbox")}</h3>
          <div className="m-bs-head-right">
            <span className="seg">
              <button
                type="button"
                className={`seg-btn${inboxTab === "pending" ? " is-active" : ""}`}
                onClick={() => setInboxTab("pending")}
              >
                {L("待办", "Pending")}
              </button>
              <button
                type="button"
                className={`seg-btn${inboxTab === "history" ? " is-active" : ""}`}
                onClick={() => setInboxTab("history")}
              >
                {L("历史", "History")}
              </button>
            </span>
            <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
              <X size={16} />
            </button>
          </div>
        </>
      }
    >
      {inboxTab === "pending" && hosts.length > 1 && (
        <div className="m-dev-pills">
          <button
            type="button"
            className={`m-dev-pill${inboxScope === "all" ? " is-active" : ""}`}
            onClick={() => setInboxScope("all")}
          >
            {L("全部设备", "All devices")}
          </button>
          {activeHost && (
            <button
              type="button"
              className={`m-dev-pill${inboxScope === "current" ? " is-active" : ""}`}
              onClick={() => setInboxScope("current")}
            >
              {L(`仅 ${activeHost.deviceName}`, `${activeHost.deviceName} only`)}
            </button>
          )}
        </div>
      )}

      {inboxTab === "pending" ? (
        visibleInboxEntries.length === 0 ? (
          <div className="m-bs-empty">{L("全部待办已清空", "All caught up")}</div>
        ) : (
          visibleInboxEntries.map((entry) => {
            const apr = entry.approval;
            const pending = apr?.status === "pending";
            const jumpToEntry = () => onSelectTopic(entry.topicId, entry.hostId);
            return (
              <div key={`${entry.hostId}:${entry.key}`} className="m-inbox-card">
                <button type="button" className="m-inbox-card-top" onClick={jumpToEntry}>
                  <span className="m-inbox-host">
                    {entry.hostName} · {entry.topicTitle}
                  </span>
                  <span
                    className={
                      pending
                        ? "m-inbox-topic-link"
                        : `m-inbox-kind${entry.kind === "error" ? " is-err" : ""}`
                    }
                  >
                    {pending ? L("进入话题 ›", "Open topic ›") : entry.badgeLabel}
                  </span>
                </button>
                {pending ? (
                  <InlineApprovalCard
                    hostId={entry.hostId}
                    hostName={entry.hostName}
                    approval={apr}
                    agents={entry.hostId === activeHost?.deviceId ? agents : []}
                    onResolve={(_, body) => handleResolveInboxApproval(entry, body)}
                  />
                ) : (
                  <button type="button" className="m-inbox-card-title" onClick={jumpToEntry}>
                    {entry.title}
                  </button>
                )}
              </div>
            );
          })
        )
      ) : handledApprovals.length === 0 ? (
        <div className="m-bs-empty">{L("暂无历史审批记录", "No approval history yet")}</div>
      ) : (
        <div className="m-bs-group">
          {handledApprovals.map((apr, idx) => (
            <div className="approval-history-row" key={apr.id}>
              {idx > 0 && <div className="m-bs-div" />}
              <button type="button" className="m-bs-row" onClick={() => onSelectTopic(apr.topicId)}>
                <span className="m-bs-row-main">
                  <span className="m-bs-row-title">{apr.title}</span>
                  <span className="m-bs-row-sub">
                    {apr.topicTitle || L("未命名话题", "Untitled topic")}
                  </span>
                </span>
                <span className="m-inbox-kind is-done">
                  {apr.chosenOption ||
                    (() => {
                      const st = classifyApprovalState(apr);
                      if (st === "approved") return L("已通过", "Approved");
                      if (st === "custom_reply") return L("已回复", "Responded");
                      if (st === "skipped") return L("已跳过", "Skipped");
                      if (st === "rejected") return L("已拒绝", "Rejected");
                      if (st === "canceled") return L("已撤回", "Canceled");
                      return apr.status;
                    })()}
                </span>
              </button>
              <ApprovalHistoryWorks approval={apr} agents={agents} hostId={activeHost?.deviceId} />
            </div>
          ))}
        </div>
      )}
    </MobileBottomSheet>
  );
}
