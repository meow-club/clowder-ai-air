import { type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AlertCircle, Bell, Check, CheckSquare, ShieldCheck, X } from "lucide-react";
import type { Agent, Approval, Topic } from "../lib/api";
import {
  buildInboxPendingEntries,
  computeInboxPopoverPosition,
  type InboxPendingEntry,
  type InboxPopoverPosition,
} from "../lib/inbox";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import "./InboxDrawer.css";

export type InboxFilterKind = "all" | "action" | "decision" | "attention";

const KIND_CHIP_CLASS: Record<InboxPendingEntry["kind"], string> = {
  action: "is-action",
  decision: "is-decision",
  ping: "is-ping",
  error: "is-error",
};

function formatRelativeTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

interface Props {
  pendingApprovals: Approval[];
  handledApprovals: Approval[];
  topics: Topic[];
  agents: Agent[];
  activeTopicId: string | null;
  activeApprovalKey: string | null;
  anchorRef?: RefObject<HTMLElement | null>;
  onSelectEntry: (entry: {
    key: string;
    topicId: string;
    focusMessageId?: string;
  }) => void;
  onDismissTopicAttention: (topicId: string) => Promise<void>;
  onClose: () => void;
}

export function InboxDrawer({
  pendingApprovals,
  handledApprovals,
  topics,
  agents,
  activeTopicId,
  activeApprovalKey,
  anchorRef,
  onSelectEntry,
  onDismissTopicAttention,
  onClose,
}: Props) {
  const [tab, setTab] = useState<"pending" | "handled">("pending");
  const [filter, setFilter] = useState<InboxFilterKind>("all");
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<InboxPopoverPosition>(() =>
    computeInboxPopoverPosition(anchorRef?.current?.getBoundingClientRect() ?? null, {
      width: typeof window !== "undefined" ? window.innerWidth : 1280,
      height: typeof window !== "undefined" ? window.innerHeight : 800,
    }),
  );

  useLayoutEffect(() => {
    const updatePosition = () => {
      const rect = anchorRef?.current?.getBoundingClientRect() ?? null;
      setPos(
        computeInboxPopoverPosition(rect, {
          width: window.innerWidth,
          height: window.innerHeight,
        }),
      );
    };
    updatePosition();
    window.addEventListener("resize", updatePosition);
    return () => window.removeEventListener("resize", updatePosition);
  }, [anchorRef]);

  useEffect(() => {
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [anchorRef, onClose]);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);

  const pendingEntries = useMemo(
    () => buildInboxPendingEntries(pendingApprovals, topics),
    [pendingApprovals, topics],
  );

  const counts = useMemo(() => {
    if (tab === "pending") {
      return {
        all: pendingEntries.length,
        action: pendingEntries.filter((e) => e.kind === "action").length,
        decision: pendingEntries.filter((e) => e.kind === "decision").length,
        attention: pendingEntries.filter((e) => e.kind === "ping" || e.kind === "error").length,
      };
    }
    return {
      all: handledApprovals.length,
      action: handledApprovals.filter((a) => a.kind === "action").length,
      decision: handledApprovals.filter((a) => a.kind === "decision").length,
      attention: 0,
    };
  }, [tab, pendingEntries, handledApprovals]);

  const visiblePending = useMemo(() => {
    if (filter === "all") return pendingEntries;
    if (filter === "attention") {
      return pendingEntries.filter((e) => e.kind === "ping" || e.kind === "error");
    }
    return pendingEntries.filter((e) => e.kind === filter);
  }, [pendingEntries, filter]);

  const visibleHandled = useMemo(() => {
    if (filter === "all" || filter === "attention") return handledApprovals;
    return handledApprovals.filter((a) => a.kind === filter);
  }, [handledApprovals, filter]);

  const popover = (
    <div
      ref={popoverRef}
      className="inbox-drawer"
      role="dialog"
      aria-label="收件箱"
      style={{
        top: `${pos.top}px`,
        left: `${pos.left}px`,
        width: `${pos.width}px`,
        maxHeight: `${pos.maxHeight}px`,
      }}
    >
      <div className="inbox-drawer-head">
        <div className="inbox-drawer-title-row">
          <h2 className="inbox-drawer-title">收件箱</h2>
          <div className="inbox-drawer-controls">
            <div className="inbox-seg" role="tablist" aria-label="收件箱视图">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "pending"}
                className={`inbox-seg-btn${tab === "pending" ? " is-active" : ""}`}
                onClick={() => {
                  setTab("pending");
                  setFilter("all");
                }}
              >
                待办 {pendingEntries.length}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "handled"}
                className={`inbox-seg-btn${tab === "handled" ? " is-active" : ""}`}
                onClick={() => {
                  setTab("handled");
                  setFilter("all");
                }}
              >
                历史 {handledApprovals.length}
              </button>
            </div>
            <button
              type="button"
              className="inbox-close-btn"
              title="收起收件箱"
              aria-label="收起收件箱"
              onClick={onClose}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="inbox-filters">
          <button
            type="button"
            className={`inbox-filter-pill${filter === "all" ? " is-active" : ""}`}
            onClick={() => setFilter("all")}
          >
            全部 {counts.all > 0 && <span className="inbox-filter-cnt">{counts.all}</span>}
          </button>
          <button
            type="button"
            className={`inbox-filter-pill${filter === "action" ? " is-active" : ""}`}
            onClick={() => setFilter("action")}
          >
            审批 {counts.action > 0 && <span className="inbox-filter-cnt">{counts.action}</span>}
          </button>
          <button
            type="button"
            className={`inbox-filter-pill${filter === "decision" ? " is-active" : ""}`}
            onClick={() => setFilter("decision")}
          >
            拍板 {counts.decision > 0 && <span className="inbox-filter-cnt">{counts.decision}</span>}
          </button>
          {tab === "pending" && (
            <button
              type="button"
              className={`inbox-filter-pill${filter === "attention" ? " is-active" : ""}`}
              onClick={() => setFilter("attention")}
            >
              @我/报错{" "}
              {counts.attention > 0 && <span className="inbox-filter-cnt">{counts.attention}</span>}
            </button>
          )}
        </div>
      </div>

      <div className="inbox-list">
        {tab === "pending" ? (
          visiblePending.length === 0 ? (
            <div className="inbox-empty">
              <div className="inbox-empty-title">暂无待办</div>
              <div className="inbox-empty-sub">
                所有审批提案、拍板选择与主动 @ 都会汇总在这里，点击即可跳转到原话题处理。
              </div>
            </div>
          ) : (
            visiblePending.map((entry) => {
              const ag = entry.agentId ? agentMap.get(entry.agentId) : undefined;
              const isSelected =
                activeApprovalKey === entry.key ||
                (!activeApprovalKey && activeTopicId === entry.topicId);
              return (
                <div
                  key={entry.key}
                  role="button"
                  tabIndex={0}
                  className={`inbox-item${isSelected ? " is-selected" : ""}`}
                  onClick={() =>
                    onSelectEntry({
                      key: entry.key,
                      topicId: entry.topicId,
                      focusMessageId: entry.focusMessageId,
                    })
                  }
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectEntry({
                        key: entry.key,
                        topicId: entry.topicId,
                        focusMessageId: entry.focusMessageId,
                      });
                    }
                  }}
                >
                  <div className="inbox-item-top">
                    {ag ? (
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.inline} />
                    ) : (
                      <span
                        className={`inbox-avatar-fallback${entry.kind === "error" ? " is-error" : ""}`}
                      >
                        {entry.kind === "error" ? <AlertCircle size={11} /> : <Bell size={11} />}
                      </span>
                    )}
                    <span className="inbox-item-title">{entry.title}</span>
                    <span className="inbox-item-time">{formatRelativeTime(entry.timestamp)}</span>
                  </div>
                  <div className="inbox-item-meta">
                    <span className={`inbox-kind-chip ${KIND_CHIP_CLASS[entry.kind]}`}>
                      {entry.kind === "action" && <ShieldCheck size={10} />}
                      {entry.kind === "decision" && <CheckSquare size={10} />}
                      {entry.kind === "ping" && <Bell size={10} />}
                      {entry.kind === "error" && <AlertCircle size={10} />}
                      {entry.badgeLabel}
                    </span>
                    <span className="inbox-item-topic">{entry.topicTitle}</span>
                    {(entry.kind === "ping" || entry.kind === "error") && (
                      <button
                        type="button"
                        className="inbox-item-dismiss"
                        title="标为已知晓"
                        onClick={(e) => {
                          e.stopPropagation();
                          void onDismissTopicAttention(entry.topicId);
                        }}
                      >
                        知晓
                      </button>
                    )}
                  </div>
                </div>
              );
            })
          )
        ) : visibleHandled.length === 0 ? (
          <div className="inbox-empty">
            <div className="inbox-empty-title">暂无已处理记录</div>
            <div className="inbox-empty-sub">你批准、拒绝或拍板过的审批单会留档在这里。</div>
          </div>
        ) : (
          visibleHandled.map((a) => {
            const ag = a.agentId ? agentMap.get(a.agentId) : undefined;
            const key = `apr:${a.id}`;
            const isSelected = activeApprovalKey === key;
            const chipClass = a.status === "approved" ? "is-approved" : "is-rejected";
            const chipText =
              a.status === "approved"
                ? a.kind === "decision"
                  ? "已拍板"
                  : "已批准"
                : a.status === "rejected"
                  ? "已拒绝"
                  : "已撤回";
            return (
              <button
                key={key}
                type="button"
                className={`inbox-item${isSelected ? " is-selected" : ""}`}
                onClick={() =>
                  onSelectEntry({
                    key,
                    topicId: a.topicId,
                    focusMessageId: a.cardMessageId || a.sourceMessageId || undefined,
                  })
                }
              >
                <div className="inbox-item-top">
                  {ag ? (
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.inline} />
                  ) : (
                    <span className="inbox-avatar-fallback">
                      <ShieldCheck size={11} />
                    </span>
                  )}
                  <span className="inbox-item-title">{a.title}</span>
                  <span className="inbox-item-time">
                    {formatRelativeTime(a.decidedAt || a.updatedAt)}
                  </span>
                </div>
                <div className="inbox-item-meta">
                  <span className={`inbox-kind-chip ${chipClass}`}>
                    {a.status === "approved" ? <Check size={10} /> : <X size={10} />}
                    {chipText}
                  </span>
                  <span className="inbox-item-topic">{a.topicTitle || "未命名话题"}</span>
                </div>
              </button>
            );
          })
        )}
      </div>
    </div>
  );

  return typeof document !== "undefined" ? createPortal(popover, document.body) : popover;
}
