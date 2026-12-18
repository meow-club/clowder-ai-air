import {
  GripVertical,
  Layers,
  Paperclip,
  Pause,
  Play,
  Undo2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type Attachment,
  type DispatchTargetAction,
  type QueueEntry,
  type QueueSourceType,
  type TopicQueueSnapshot,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import "./QueueDrawerPill.css";

type DrawerFilter = "all" | "user" | "auto";
type RowTargetChoice = "queue" | "now";

interface QueueDrawerPillProps {
  topicId: string;
  queue: TopicQueueSnapshot | null;
  agents: Agent[];
  activeAgents: string[];
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onRecallDraft: (draft: { content: string; attachments?: Attachment[] }) => void;
  onError?: (text: string) => void;
}

const SOURCE_META: Record<QueueSourceType, { label: string; cls: string }> = {
  user: { label: "我", cls: "is-user" },
  schedule: { label: "定时", cls: "is-schedule" },
  event: { label: "事件", cls: "is-event" },
  handoff: { label: "交接", cls: "is-handoff" },
  system: { label: "系统", cls: "is-user" },
};

export function QueueDrawerPill({
  topicId,
  queue,
  agents,
  activeAgents,
  onQueueChange,
  onRecallDraft,
  onError,
}: QueueDrawerPillProps) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<DrawerFilter>("all");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [targetChoices, setTargetChoices] = useState<Record<string, Record<string, RowTargetChoice>>>({});
  const [addedTargets, setAddedTargets] = useState<Record<string, string[]>>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [busyEntryId, setBusyEntryId] = useState<string | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const items = queue?.items ?? [];
  const paused = Boolean(queue?.paused);
  const pauseReason = queue?.pauseReason ?? "";

  const agentMap = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of agents) m.set(a.id, a);
    return m;
  }, [agents]);

  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  const activeSet = useMemo(() => {
    const s = new Set<string>(activeAgents);
    for (const id of queue?.activeAgentIds ?? []) s.add(id);
    return s;
  }, [activeAgents, queue?.activeAgentIds]);

  // Close drawer cleanly when queue empties out and is not paused, or on outside click / Escape.
  useEffect(() => {
    if (items.length === 0 && !paused && open) {
      setOpen(false);
    }
  }, [items.length, paused, open]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Reset per-topic transient UI state when switching topics.
  useEffect(() => {
    setOpen(false);
    setFilter("all");
    setExpandedId(null);
    setTargetChoices({});
    setAddedTargets({});
  }, [topicId]);

  if (items.length === 0 && !paused) {
    return null;
  }

  const uniqueTargetIds = Array.from(
    new Set(items.flatMap((it) => it.pendingTargets ?? [])),
  );
  const filteredItems = items.filter((it) => {
    if (filter === "user") return it.sourceType === "user";
    if (filter === "auto") return it.sourceType !== "user";
    return true;
  });

  const getRowTargets = (entry: QueueEntry): string[] => {
    const extras = addedTargets[entry.id] ?? [];
    const seen = new Set<string>(entry.pendingTargets ?? []);
    const out = [...(entry.pendingTargets ?? [])];
    for (const id of extras) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  };

  const getChoice = (entryId: string, agentId: string): RowTargetChoice => {
    return targetChoices[entryId]?.[agentId] ?? "queue";
  };

  const setChoice = (entryId: string, agentId: string, mode: RowTargetChoice) => {
    setTargetChoices((prev) => ({
      ...prev,
      [entryId]: {
        ...(prev[entryId] ?? {}),
        [agentId]: mode,
      },
    }));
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
    try {
      const updated = await api.setTopicQueuePaused(
        topicId,
        !paused,
        !paused ? "已手动暂停队列，正在运行的成员不受影响" : "",
      );
      onQueueChange(updated);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : "切换暂停状态失败");
    }
  };

  const handleClear = async () => {
    try {
      const updated = await api.clearTopicQueue(topicId);
      onQueueChange(updated);
      setOpen(false);
    } catch (e) {
      onError?.(e instanceof Error ? e.message : "清空队列失败");
    }
  };

  const handleDeleteOrRecall = async (entry: QueueEntry, recall: boolean) => {
    setBusyEntryId(entry.id);
    try {
      const res = await api.deleteTopicQueueEntry(topicId, entry.id, recall);
      onQueueChange(res.queue);
      if (recall && res.recalled) {
        onRecallDraft(res.recalled);
        setOpen(false);
      }
    } catch (e) {
      onError?.(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusyEntryId(null);
    }
  };

  const handleDispatchSelected = async (entry: QueueEntry) => {
    const rowTargets = getRowTargets(entry);
    const actions: DispatchTargetAction[] = [];
    for (const agentId of rowTargets) {
      const mode = getChoice(entry.id, agentId);
      if (mode === "now") {
        actions.push({ agentId, mode: "now" });
      }
    }
    if (actions.length === 0) return;

    setBusyEntryId(entry.id);
    try {
      const res = await api.dispatchTopicQueueEntry(topicId, entry.id, actions);
      onQueueChange(res.queue);
      setTargetChoices((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
      setAddedTargets((prev) => {
        const next = { ...prev };
        delete next[entry.id];
        return next;
      });
    } catch (e) {
      onError?.(e instanceof Error ? e.message : "立即执行失败");
    } finally {
      setBusyEntryId(null);
    }
  };

  return (
    <div ref={wrapRef} className="qpill-wrap">
      <button
        type="button"
        className={`qpill-trigger${open ? " is-open" : ""}${paused ? " is-paused" : ""}`}
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        title={paused ? pauseReason || "待发队列已暂停，点击查看或恢复" : `待发队列 ${items.length} 条，点击管理`}
      >
        <Layers size={13.5} className="qpill-ico" />
        <span className="qpill-label">
          队列 {items.length}
          {paused ? " · 已暂停" : ""}
        </span>
        {uniqueTargetIds.length > 0 && (
          <span className="qpill-avatars">
            {uniqueTargetIds.slice(0, 3).map((id) => {
              const ag = agentMap.get(id);
              return ag ? (
                <AgentAvatar key={id} agent={ag} size={AVATAR_SIZE.inline} />
              ) : null;
            })}
          </span>
        )}
      </button>

      {open && (
        <div className="qdrawer-pop" role="dialog" aria-label="待发队列控制台">
          <div className="qdrawer-head">
            <div className="qdrawer-filters" role="tablist" aria-label="队列来源筛选">
              <button
                type="button"
                className={`qdrawer-filter-btn${filter === "all" ? " is-active" : ""}`}
                onClick={() => setFilter("all")}
              >
                全部 {items.length}
              </button>
              <button
                type="button"
                className={`qdrawer-filter-btn${filter === "user" ? " is-active" : ""}`}
                onClick={() => setFilter("user")}
              >
                我的
              </button>
              <button
                type="button"
                className={`qdrawer-filter-btn${filter === "auto" ? " is-active" : ""}`}
                onClick={() => setFilter("auto")}
              >
                定时/事件
              </button>
            </div>

            <div className="qdrawer-head-acts">
              <button
                type="button"
                className={`qdrawer-act-btn${paused ? " is-amber" : ""}`}
                onClick={() => void handleTogglePause()}
              >
                {paused ? <Play size={12} fill="currentColor" /> : <Pause size={12} />}
                <span>{paused ? "恢复" : "暂停"}</span>
              </button>
              {items.length > 0 && (
                <button
                  type="button"
                  className="qdrawer-act-btn is-danger"
                  onClick={() => void handleClear()}
                >
                  清空
                </button>
              )}
              <button
                type="button"
                className="qdrawer-icon-btn"
                onClick={() => setOpen(false)}
                aria-label="关闭队列面板"
              >
                <X size={13.5} />
              </button>
            </div>
          </div>

          {paused && (
            <div className="qdrawer-pause-banner">
              <span>{pauseReason || "队列已暂停，正在运行的成员不受影响"}</span>
            </div>
          )}

          <div className="qdrawer-body">
            {filteredItems.length === 0 ? (
              <div className="qdrawer-empty">此分类下暂无排队</div>
            ) : (
              filteredItems.map((entry) => {
                const isExpanded = expandedId === entry.id;
                const src = SOURCE_META[entry.sourceType] ?? SOURCE_META.user;
                const rowTargets = getRowTargets(entry);
                const hasImmediateSelection = rowTargets.some(
                  (aid) => getChoice(entry.id, aid) === "now",
                );
                const addableAgents = readyAgents.filter((a) => !rowTargets.includes(a.id));
                const isBusyRow = busyEntryId === entry.id;

                return (
                  <div
                    key={entry.id}
                    className={`qdrawer-item${isExpanded ? " is-expanded" : ""}${dragId === entry.id ? " is-dragging" : ""}${dragOverId === entry.id ? " is-drag-over" : ""}`}
                    draggable={filter === "all"}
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
                    <div
                      className="qdrawer-item-main"
                      onClick={() => setExpandedId(isExpanded ? null : entry.id)}
                    >
                      <span
                        className="qdrawer-grip"
                        title={filter === "all" ? "拖动调整顺序" : "切回「全部」可拖动调序"}
                      >
                        <GripVertical size={13} />
                      </span>
                      {entry.priority > 0 && (
                        <span className="qdrawer-urgent-dot" title="高优先" />
                      )}
                      <span className={`qdrawer-src ${src.cls}`}>{src.label}</span>
                      <span className="qdrawer-text" title={entry.content}>
                        {entry.content || "(附件消息)"}
                      </span>
                      {(entry.attachments?.length ?? 0) > 0 && (
                        <span className="qdrawer-att-chip" title={`${entry.attachments!.length} 个附件`}>
                          <Paperclip size={11} />
                          <span>{entry.attachments!.length}</span>
                        </span>
                      )}
                      <span className="qpill-avatars">
                        {rowTargets.map((aid) => {
                          const ag = agentMap.get(aid);
                          return ag ? (
                            <AgentAvatar key={aid} agent={ag} size={AVATAR_SIZE.inline} />
                          ) : null;
                        })}
                      </span>
                    </div>

                    {isExpanded && (
                      <div className="qdrawer-expand">
                        <div className="qdrawer-agent-list">
                          {rowTargets.map((aid) => {
                            const ag = agentMap.get(aid);
                            const isBusy = activeSet.has(aid);
                            const choice = getChoice(entry.id, aid);
                            return (
                              <div key={aid} className="qdrawer-agent-row">
                                <div className="qdrawer-agent-info">
                                  {ag ? (
                                    <AgentAvatar agent={ag} size={AVATAR_SIZE.control} showHarnessCorner />
                                  ) : (
                                    <span className="qdrawer-agent-fallback">{aid.slice(0, 1)}</span>
                                  )}
                                  <span className="qdrawer-agent-name">
                                    {ag?.displayName ?? aid}
                                  </span>
                                  <span className="qdrawer-agent-status">
                                    {isBusy ? "干活中" : "空闲"}
                                  </span>
                                </div>
                                <div className="qdrawer-mode-seg">
                                  <button
                                    type="button"
                                    className={`qdrawer-mode-btn${choice === "queue" ? " is-active" : ""}`}
                                    onClick={() => setChoice(entry.id, aid, "queue")}
                                  >
                                    排队
                                  </button>
                                  <button
                                    type="button"
                                    className={`qdrawer-mode-btn${choice === "now" ? " is-active is-steer" : ""}`}
                                    title={isBusy ? "立刻插入当前回合（按 CLI 能力自动引导或打断顶替）" : "立即启动该成员"}
                                    onClick={() => setChoice(entry.id, aid, "now")}
                                  >
                                    {isBusy ? "立刻插入" : "立刻启动"}
                                  </button>
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {addableAgents.length > 0 && (
                          <div className="qdrawer-add-row">
                            <span className="qdrawer-add-label">追加成员</span>
                            <div className="qdrawer-add-avatars">
                              {addableAgents.map((ag) => (
                                <button
                                  key={ag.id}
                                  type="button"
                                  className="qdrawer-add-avatar-btn"
                                  title={`追加 ${ag.displayName}`}
                                  onClick={() => {
                                    setAddedTargets((prev) => ({
                                      ...prev,
                                      [entry.id]: [...(prev[entry.id] ?? []), ag.id],
                                    }));
                                    setChoice(entry.id, ag.id, "now");
                                  }}
                                >
                                  <AgentAvatar agent={ag} size={AVATAR_SIZE.inline} />
                                </button>
                              ))}
                            </div>
                          </div>
                        )}

                        <div className="qdrawer-item-foot">
                          <div className="qdrawer-item-foot-left">
                            {entry.canRecall && (
                              <button
                                type="button"
                                className="qdrawer-act-btn"
                                disabled={isBusyRow}
                                onClick={() => void handleDeleteOrRecall(entry, true)}
                              >
                                <Undo2 size={12.5} />
                                <span>撤回重编</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="qdrawer-act-btn is-danger"
                              disabled={isBusyRow}
                              onClick={() => void handleDeleteOrRecall(entry, false)}
                            >
                              <X size={12.5} />
                              <span>取消</span>
                            </button>
                          </div>

                          {hasImmediateSelection && (
                            <button
                              type="button"
                              className="qdrawer-exec-btn"
                              disabled={isBusyRow}
                              onClick={() => void handleDispatchSelected(entry)}
                            >
                              按所选立即执行
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}
