import { buildHandoffPreview, formatTooltipExcerpt } from "../lib/handoffDisplay";
import {
  ChevronDown,
  ChevronRight,
  GripVertical,
  Paperclip,
  Pause,
  Play,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type Attachment,
  type DispatchTargetAction,
  type QueueEntry,
  type QueueSourceType,
  type TopicQueueSnapshot,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { tr, useI18n } from "../lib/i18n";
import "./QueueDockPanel.css";

interface QueueDockPanelProps {
  topicId: string;
  queue: TopicQueueSnapshot | null;
  agents: Agent[];
  activeAgents: string[];
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onRecallDraft: (draft: { content: string; attachments?: Attachment[] }) => void;
  onError?: (text: string) => void;
}

function getSourceMeta(sourceType: QueueSourceType): { label: string; cls: string } {
  switch (sourceType) {
    case "user":
      return { label: tr("我", "You"), cls: "is-user" };
    case "schedule":
      return { label: tr("定时", "Schedule"), cls: "is-schedule" };
    case "event":
      return { label: tr("事件", "Event"), cls: "is-event" };
    case "handoff":
      return { label: tr("交接", "Handoff"), cls: "is-handoff" };
    case "system":
    default:
      return { label: tr("系统", "System"), cls: "is-user" };
  }
}

export function QueueDockPanel({
  topicId,
  queue,
  agents,
  activeAgents,
  onQueueChange,
  onRecallDraft,
  onError,
}: QueueDockPanelProps) {
  const { L } = useI18n();
  const [collapsed, setCollapsed] = useState(false);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [busyEntryId, setBusyEntryId] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<"pause" | "clear" | null>(null);

  const items = queue?.items ?? [];
  const paused = Boolean(queue?.paused);
  const pauseReason = queue?.pauseReason ?? "";
  const prevCountRef = useRef(items.length);

  const agentMap = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  const activeSet = useMemo(() => {
    const s = new Set<string>(activeAgents);
    for (const id of queue?.activeAgentIds ?? []) s.add(id);
    return s;
  }, [activeAgents, queue?.activeAgentIds]);

  // Reset collapse state when switching topics (always expanded by default).
  useEffect(() => {
    setCollapsed(false);
    setDragId(null);
    setDragOverId(null);
    setBusyEntryId(null);
    setBusyAction(null);
    prevCountRef.current = items.length;
  }, [topicId]);

  // Auto-expand whenever queue transitions from empty to non-empty.
  useEffect(() => {
    if (prevCountRef.current === 0 && items.length > 0) {
      setCollapsed(false);
    }
    prevCountRef.current = items.length;
  }, [items.length]);

  if (items.length === 0 && !paused) {
    return null;
  }

  const uniqueTargetIds = Array.from(
    new Set(items.flatMap((it) => it.pendingTargets ?? [])),
  );

  const formatWaitHint = (entry: QueueEntry): string => {
    if (paused) return L("已暂停", "Paused");
    const targets = entry.pendingTargets ?? [];
    const busyTargets = targets.filter((id) => activeSet.has(id));
    if (busyTargets.length === 0) return L("就绪", "Ready");
    const names = busyTargets.map((id) => agentMap.get(id)?.displayName ?? id);
    if (names.length <= 2) return L(`等 ${names.join("·")}`, `Waiting for ${names.join(" · ")}`);
    return L(`等 ${names[0]} 等${names.length}位`, `Waiting for ${names[0]} +${names.length - 1}`);
  };

  const handleReorder = async (fromId: string, toId: string) => {
    if (!queue || fromId === toId) return;
    const fromIdx = items.findIndex((i) => i.id === fromId);
    const toIdx = items.findIndex((i) => i.id === toId);
    if (fromIdx < 0 || toIdx < 0) return;

    const nextItems = [...items];
    const [moved] = nextItems.splice(fromIdx, 1);
    nextItems.splice(toIdx, 0, moved);

    // Optimistic update, roll back on conflict/error.
    const prevQueue = queue;
    onQueueChange({ ...queue, items: nextItems });
    try {
      const updated = await api.reorderTopicQueue(
        topicId,
        queue.revision,
        nextItems.map((i) => i.id),
      );
      onQueueChange(updated);
    } catch {
      onQueueChange(prevQueue);
      try {
        const fresh = await api.getTopicQueue(topicId);
        onQueueChange(fresh);
      } catch {
        // ignore
      }
    }
  };

  const handleTogglePause = async () => {
    if (busyAction) return;
    setBusyAction("pause");
    try {
      const updated = await api.setTopicQueuePaused(
        topicId,
        !paused,
        !paused
          ? L("已手动暂停队列，正在运行的成员不受影响", "Queue paused manually; running members are unaffected")
          : "",
      );
      onQueueChange(updated);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("切换暂停状态失败", "Failed to toggle pause state"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleClear = async () => {
    if (busyAction) return;
    setBusyAction("clear");
    try {
      const updated = await api.clearTopicQueue(topicId);
      onQueueChange(updated);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("清空队列失败", "Failed to clear queue"));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteOrRecall = async (entry: QueueEntry, recall: boolean) => {
    setBusyEntryId(entry.id);
    try {
      const res = await api.deleteTopicQueueEntry(topicId, entry.id, recall);
      onQueueChange(res.queue);
      if (recall && res.recalled) {
        onRecallDraft(res.recalled);
      }
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    } finally {
      setBusyEntryId(null);
    }
  };

  const handleDispatchNow = async (entry: QueueEntry) => {
    const targets = entry.pendingTargets ?? [];
    const actions: DispatchTargetAction[] = targets.map((agentId) => ({
      agentId,
      mode: "now",
    }));
    if (actions.length === 0) return;

    setBusyEntryId(entry.id);
    try {
      const res = await api.dispatchTopicQueueEntry(topicId, entry.id, actions);
      onQueueChange(res.queue);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : L("立即插入失败", "Failed to send immediately"));
    } finally {
      setBusyEntryId(null);
    }
  };

  return (
    <div className={`qdock-tray${paused ? " is-paused" : ""}`} role="region" aria-label={L("待发队列", "Send queue")}>
      <div className="qdock-head">
        <button
          type="button"
          className="qdock-head-toggle"
          onClick={() => setCollapsed((v) => !v)}
          aria-expanded={!collapsed}
          title={collapsed ? L("展开待发队列", "Expand queue") : L("收起待发队列", "Collapse queue")}
        >
          <span className="qdock-chev" aria-hidden="true">
            {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
          </span>
          <strong className="qdock-title">{L(`待发队列 ${items.length}`, `Queue · ${items.length}`)}</strong>
          {uniqueTargetIds.length > 0 && (
            <span className="qdock-avatars">
              {uniqueTargetIds.slice(0, 4).map((id) => {
                const ag = agentMap.get(id);
                return ag ? (
                  <AgentAvatar key={id} agent={ag} size={AVATAR_SIZE.inline} />
                ) : null;
              })}
            </span>
          )}
          {collapsed && items.length > 0 && (
            <span className="qdock-collapsed-preview">
              {items[0].content || L("(附件消息)", "(Attachment)")}
            </span>
          )}
        </button>

        <div className="qdock-head-acts">
          <button
            type="button"
            className={`qdock-act-btn${paused ? " is-amber" : ""}`}
            disabled={busyAction !== null}
            onClick={() => void handleTogglePause()}
          >
            {paused ? <Play size={11.5} fill="currentColor" /> : <Pause size={11.5} />}
            <span>{paused ? L("继续执行", "Resume") : L("暂停", "Pause")}</span>
          </button>
          {items.length > 0 && (
            <button
              type="button"
              className="qdock-act-btn is-danger"
              disabled={busyAction !== null}
              onClick={() => void handleClear()}
            >
              {L("清空排队", "Clear")}
            </button>
          )}
        </div>
      </div>

      {paused && (
        <div className="qdock-pause-banner">
          <span>
            {pauseReason || L("排队已暂停，正在运行的成员不受影响", "Queue paused; running members are unaffected")}
          </span>
        </div>
      )}

      {!collapsed && items.length > 0 && (
        <div className="qdock-list">
          {items.map((entry) => {
            const src = getSourceMeta(entry.sourceType);
            const rowTargets = entry.pendingTargets ?? [];
            const hasBusyTarget = rowTargets.some((aid) => activeSet.has(aid));
            const isBusyRow = busyEntryId === entry.id;
            const waitHint = formatWaitHint(entry);
            const raw = entry.content || L("(附件消息)", "(Attachment)");
            const summarize = entry.sourceType === "handoff" || raw.length > 160 || /[\r\n]/.test(raw);
            const preview = summarize ? buildHandoffPreview(raw) : raw;

            return (
              <div
                key={entry.id}
                className={`qdock-row${dragId === entry.id ? " is-dragging" : ""}${dragOverId === entry.id ? " is-drag-over" : ""}`}
                draggable={items.length > 1}
                onDragStart={(e) => {
                  setDragId(entry.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDragOverId(null);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  if (dragId && dragId !== entry.id) setDragOverId(entry.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === entry.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOverId(null);
                  if (dragId && dragId !== entry.id) {
                    void handleReorder(dragId, entry.id);
                  }
                }}
              >
                <span
                  className={`qdock-grip${items.length <= 1 ? " is-single" : ""}`}
                  title={items.length > 1 ? L("拖动调整顺序", "Drag to reorder") : undefined}
                >
                  <GripVertical size={13} />
                </span>
                {entry.priority > 0 && (
                  <span className="qdock-urgent-dot" title={L("高优先", "High priority")} />
                )}
                <span className={`qdock-src ${src.cls}`}>{src.label}</span>
                <span className="qdock-text" title={summarize ? formatTooltipExcerpt(raw) : raw}>
                  {preview}
                </span>
                {(entry.attachments?.length ?? 0) > 0 && (
                  <span
                    className="qdock-att-chip"
                    title={L(
                      `${entry.attachments!.length} 个附件`,
                      `${entry.attachments!.length} ${entry.attachments!.length === 1 ? "attachment" : "attachments"}`,
                    )}
                  >
                    <Paperclip size={11} />
                    <span>{entry.attachments!.length}</span>
                  </span>
                )}
                {rowTargets.length > 0 && (
                  <span className="qdock-avatars">
                    {rowTargets.map((aid) => {
                      const ag = agentMap.get(aid);
                      return ag ? (
                        <AgentAvatar key={aid} agent={ag} size={AVATAR_SIZE.inline} />
                      ) : null;
                    })}
                  </span>
                )}
                <span className="qdock-wait-hint" title={waitHint}>
                  {waitHint}
                </span>
                <div className="qdock-row-acts">
                  <button
                    type="button"
                    className="qdock-icon-btn is-accent"
                    disabled={isBusyRow || rowTargets.length === 0}
                    onClick={() => void handleDispatchNow(entry)}
                    title={
                      hasBusyTarget
                        ? L(
                            "立刻插入当前回合（按 CLI 能力自动引导或打断顶替）",
                            "Send now (steers active turn or interrupts based on CLI support)",
                          )
                        : L("立刻发送执行", "Send immediately")
                    }
                    aria-label={hasBusyTarget ? L("立刻插入", "Steer now") : L("立刻发送", "Send now")}
                  >
                    <Zap size={13} />
                  </button>
                  {entry.canRecall && (
                    <button
                      type="button"
                      className="qdock-icon-btn"
                      disabled={isBusyRow}
                      onClick={() => void handleDeleteOrRecall(entry, true)}
                      title={L("撤回并放回输入框重编", "Recall to composer")}
                      aria-label={L("撤回重编", "Recall to composer")}
                    >
                      <Undo2 size={13} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="qdock-icon-btn is-danger"
                    disabled={isBusyRow}
                    onClick={() => void handleDeleteOrRecall(entry, false)}
                    title={L("从队列取消这条", "Remove from queue")}
                    aria-label={L("取消排队", "Remove from queue")}
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
