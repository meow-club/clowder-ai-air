import { AlertCircle, ChevronDown, Plus, SlidersHorizontal } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type Agent,
  type CompanionMemory,
  type CompanionOpenLoop,
  type CompanionSnapshot,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { CompanionLoopsTab } from "./companion/CompanionLoopsTab";
import { CompanionMemoriesList } from "./companion/CompanionMemoriesList";
import { CompanionMemoryEditor } from "./companion/CompanionMemoryEditor";
import {
  CompanionNewMemoryModal,
  CompanionRhythmPopover,
  CompanionVisibilityPopover,
} from "./companion/CompanionPopovers";
import { ALL_TOKEN, memoryVisibleTo, resolveVisibleIds } from "./companion/companionUtils";
import { RefreshSpinner } from "./WorkingIndicator";
import "./CompanionPanel.css";

interface CompanionPanelProps {
  snapshot: CompanionSnapshot;
  agents: Agent[];
  width?: number;
  resizer?: ReactNode;
  focusMemoryId?: string | null;
  onFocusMemoryHandled?: () => void;
  focusLoopId?: string | null;
  onFocusLoopHandled?: () => void;
  focusRhythm?: boolean;
  onFocusRhythmHandled?: () => void;
  onOpenMemberSettings: () => void;
  onOrganizeNow?: () => Promise<void> | void;
  onSnapshotChange: (next: CompanionSnapshot) => void;
  onQuoteLoop: (loop: CompanionOpenLoop) => void;
  onOpenTopic?: (topicId: string) => void;
}

export function CompanionPanel({
  snapshot,
  agents,
  width,
  resizer,
  focusMemoryId,
  onFocusMemoryHandled,
  focusLoopId,
  onFocusLoopHandled,
  focusRhythm,
  onFocusRhythmHandled,
  onOpenMemberSettings,
  onOrganizeNow,
  onSnapshotChange,
  onQuoteLoop,
  onOpenTopic,
}: CompanionPanelProps) {
  const { L } = useI18n();
  const [tab, setTab] = useState<"memories" | "loops">("memories");
  const [showReason, setShowReason] = useState(false);
  const [catFilter, setCatFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [rhythmOpen, setRhythmOpen] = useState(false);
  const [visPopMemId, setVisPopMemId] = useState<string | null>(null);
  const [newMemOpen, setNewMemOpen] = useState(false);
  const [addingLoop, setAddingLoop] = useState(false);
  const [highlightedLoopId, setHighlightedLoopId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);

  const organizeError = snapshot.config.lastOrganizeError?.trim();
  const missingMembers = agents.length === 0;
  useEffect(() => setShowReason(false), [snapshot.organizing, organizeError]);

  const mainAgent = useMemo(
    () => agents.find((a) => a.id === snapshot.config.mainAgentId) ?? agents[0],
    [agents, snapshot.config.mainAgentId],
  );
  const agentById = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const recentSet = useMemo(
    () => new Set(snapshot.config.recentlyUpdatedIds ?? []),
    [snapshot.config.recentlyUpdatedIds],
  );

  const editingMem = useMemo(
    () => snapshot.memories.find((m) => m.id === editingId) ?? null,
    [snapshot.memories, editingId],
  );

  useEffect(() => {
    if (focusMemoryId) {
      setTab("memories");
      setEditingId(focusMemoryId);
      onFocusMemoryHandled?.();
    }
  }, [focusMemoryId, onFocusMemoryHandled]);

  useEffect(() => {
    if (!focusLoopId) return;
    setTab("loops");
    setEditingId(null);
    setHighlightedLoopId(focusLoopId);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightedLoopId(null);
    }, 1800);
    const rafId = window.requestAnimationFrame(() => {
      const target = panelRef.current?.querySelector<HTMLElement>(
        `[data-loop-id="${CSS.escape(focusLoopId)}"]`,
      );
      target?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    onFocusLoopHandled?.();
    return () => {
      window.cancelAnimationFrame(rafId);
    };
  }, [focusLoopId, onFocusLoopHandled]);

  useEffect(() => {
    if (!focusRhythm) return;
    setEditingId(null);
    setVisPopMemId(null);
    setRhythmOpen(true);
    onFocusRhythmHandled?.();
  }, [focusRhythm, onFocusRhythmHandled]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!rhythmOpen && !visPopMemId) return;
    const onDown = (e: MouseEvent) => {
      if (panelRef.current && !panelRef.current.contains(e.target as Node)) {
        setRhythmOpen(false);
        setVisPopMemId(null);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [rhythmOpen, visPopMemId]);

  const refreshSnapshot = async () => {
    const next = await api.getCompanion();
    onSnapshotChange(next);
  };

  const handleOrganizeNow = async () => {
    if (snapshot.organizing) return;
    if (onOrganizeNow) {
      try {
        await onOrganizeNow();
      } catch {
        // App-level handler refreshes companion state on failure.
      }
      return;
    }
    onSnapshotChange({ ...snapshot, organizing: true });
    try {
      await api.organizeCompanion(true);
    } catch {
      await refreshSnapshot();
    }
  };

  const handlePatchConfig = async (patch: Parameters<typeof api.updateCompanionConfig>[0]) => {
    const next = await api.updateCompanionConfig(patch);
    onSnapshotChange(next);
  };

  const handlePatchMemory = async (
    id: string,
    patch: Parameters<typeof api.updateCompanionMemory>[1],
  ) => {
    const updated = await api.updateCompanionMemory(id, patch);
    onSnapshotChange({
      ...snapshot,
      memories: snapshot.memories.map((m) => (m.id === id ? updated : m)),
    });
  };

  const handleToggleMemoryAgent = async (mem: CompanionMemory, agentId: string) => {
    const current = resolveVisibleIds(mem, agents);
    const nextIds = current.includes(agentId)
      ? current.filter((id) => id !== agentId)
      : [...current, agentId];
    const normalized =
      agents.length > 0 && nextIds.length === agents.length ? [ALL_TOKEN] : nextIds;
    await handlePatchMemory(mem.id, { visibleAgents: normalized });
  };

  const handleDeleteMemory = async (id: string) => {
    await api.deleteCompanionMemory(id);
    setEditingId(null);
    onSnapshotChange({
      ...snapshot,
      memories: snapshot.memories.filter((m) => m.id !== id),
    });
  };

  const handleCreateMemory = async (draft: {
    title: string;
    prompt: string;
    maxChars: number;
    visibleAgentIds: string[];
  }) => {
    const visibleAgents =
      agents.length > 0 && draft.visibleAgentIds.length === agents.length
        ? [ALL_TOKEN]
        : draft.visibleAgentIds;
    const created = await api.createCompanionMemory({
      title: draft.title,
      prompt:
        draft.prompt ||
        L(
          "从平时聊天中自然提炼关键规律，无依据时保持留空。",
          "Distill key patterns naturally from chats; leave blank if there is no evidence.",
        ),
      maxChars: Math.max(60, Math.min(1200, Number(draft.maxChars) || 160)),
      visibleAgents,
      autoUpdate: true,
      syncCli: false,
    });
    setNewMemOpen(false);
    setTab("memories");
    setEditingId(created.id);
    onSnapshotChange({
      ...snapshot,
      memories: [...snapshot.memories, created],
    });
  };

  const handleCreateLoop = async (title: string, dueAt: string) => {
    const created = await api.createCompanionLoop({
      title,
      desc: L("手动记下，到点顺嘴提醒并跟进", "Manually noted for a timely follow-up"),
      dueAt,
    });
    onSnapshotChange({
      ...snapshot,
      loops: [created, ...snapshot.loops],
    });
  };

  const handlePatchLoop = async (
    loop: CompanionOpenLoop,
    patch: Parameters<typeof api.updateCompanionLoop>[1],
  ) => {
    const updated = await api.updateCompanionLoop(loop.id, patch);
    onSnapshotChange({
      ...snapshot,
      loops: snapshot.loops.map((l) => (l.id === loop.id ? updated : l)),
    });
  };

  const handleDeleteLoop = async (id: string) => {
    await api.deleteCompanionLoop(id);
    onSnapshotChange({
      ...snapshot,
      loops: snapshot.loops.filter((l) => l.id !== id),
    });
  };

  const filteredMemories = useMemo(() => {
    if (catFilter === "all") return snapshot.memories;
    return snapshot.memories.filter((m) => memoryVisibleTo(m, catFilter));
  }, [snapshot.memories, catFilter]);

  const pendingLoops = useMemo(
    () => snapshot.loops.filter((l) => l.status !== "done"),
    [snapshot.loops],
  );
  const doneLoops = useMemo(
    () => snapshot.loops.filter((l) => l.status === "done"),
    [snapshot.loops],
  );

  const visPopMem = visPopMemId
    ? snapshot.memories.find((m) => m.id === visPopMemId) ?? null
    : null;

  return (
    <aside
      ref={panelRef}
      className="comp-col"
      style={width ? { width: `${width}px` } : undefined}
      aria-label={L("主猫记忆与挂念", "Main Cat Living Memory & Follow-ups")}
    >
      {resizer}

      {editingMem ? (
        <CompanionMemoryEditor
          memory={editingMem}
          agents={agents}
          mainAgent={mainAgent}
          onBack={() => setEditingId(null)}
          onPatchMemory={handlePatchMemory}
          onToggleMemoryAgent={handleToggleMemoryAgent}
          onDeleteMemory={handleDeleteMemory}
        />
      ) : (
        <>
          <div className="comp-head">
            <div className="scene-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "memories"}
                className={`scene-tab${tab === "memories" ? " is-active" : ""}`}
                onClick={() => {
                  setTab("memories");
                  setAddingLoop(false);
                  setVisPopMemId(null);
                }}
              >
                <span>{L("记忆", "Living Memory")}</span>
                <span className="scene-tab-count">{snapshot.memories.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "loops"}
                className={`scene-tab${tab === "loops" ? " is-active" : ""}`}
                onClick={() => {
                  setTab("loops");
                  setVisPopMemId(null);
                }}
              >
                <span>{L("挂念", "Follow-ups")}</span>
                <span className="scene-tab-count">{pendingLoops.length}</span>
              </button>
            </div>
            <div className="comp-head-actions">
              {!missingMembers && (
                <button
                  type="button"
                  className="icon-btn"
                  title={
                    snapshot.organizing
                      ? L("正在整理记忆…", "Organizing Living Memory…")
                      : L("立刻整理记忆", "Organize now")
                  }
                  aria-label={L("立刻整理记忆", "Organize now")}
                  disabled={snapshot.organizing}
                  onClick={() => void handleOrganizeNow()}
                >
                  <RefreshSpinner active={snapshot.organizing} size={14} />
                </button>
              )}
              <button
                type="button"
                className={`icon-btn${rhythmOpen ? " is-active" : ""}`}
                title={L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}
                aria-label={L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}
                onClick={() => {
                  setVisPopMemId(null);
                  setRhythmOpen((v) => !v);
                }}
              >
                <SlidersHorizontal size={14} />
              </button>
              <button
                type="button"
                className="icon-btn"
                title={tab === "memories" ? L("新增记忆", "Add memory") : L("记一条挂念", "Add follow-up")}
                aria-label={tab === "memories" ? L("新增记忆", "Add memory") : L("记一条挂念", "Add follow-up")}
                onClick={() => {
                  if (tab === "memories") {
                    setRhythmOpen(false);
                    setVisPopMemId(null);
                    setNewMemOpen(true);
                  } else {
                    setAddingLoop((v) => !v);
                  }
                }}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>

          {missingMembers ? (
            <div className="comp-reflect-strip" role="status">
              <span>{L("还没有成员，暂无法整理", "Add a member to organize memory")}</span>
              <button
                type="button"
                className="comp-tiny-btn is-accent"
                onClick={onOpenMemberSettings}
              >
                {L("添加成员", "Add member")}
              </button>
            </div>
          ) : snapshot.organizing ? (
            <div className="comp-reflect-strip comp-busy" role="status">
              <RefreshSpinner active size={13} />
              {L("正在整理记忆…", "Organizing memory…")}
            </div>
          ) : organizeError ? (
            <div className="comp-reflect-strip comp-failure" role="status">
              <span>
                <AlertCircle size={13} />
                {L("上次整理失败", "Organization failed")}
              </span>
              <button
                type="button"
                aria-expanded={showReason}
                onClick={() => setShowReason((open) => !open)}
              >
                {showReason ? L("收起", "Hide") : L("原因", "Details")}
                <ChevronDown size={12} />
              </button>
              <button type="button" onClick={() => void handleOrganizeNow()}>
                {L("重试", "Retry")}
              </button>
              {showReason && <div className="comp-error-detail">{organizeError}</div>}
            </div>
          ) : null}

          {tab === "memories" ? (
            <CompanionMemoriesList
              agents={agents}
              agentById={agentById}
              totalCount={snapshot.memories.length}
              memories={filteredMemories}
              recentSet={recentSet}
              catFilter={catFilter}
              onCatFilterChange={setCatFilter}
              onSelectMemory={(id) => {
                setVisPopMemId(null);
                setRhythmOpen(false);
                setEditingId(id);
              }}
              onToggleVisPopover={(id) => {
                setRhythmOpen(false);
                setVisPopMemId((prev) => (prev === id ? null : id));
              }}
            />
          ) : (
            <CompanionLoopsTab
              snapshot={snapshot}
              mainAgent={mainAgent}
              missingMembers={missingMembers}
              organizeError={organizeError}
              pendingLoops={pendingLoops}
              doneLoops={doneLoops}
              addingLoop={addingLoop}
              onSetAddingLoop={setAddingLoop}
              highlightedLoopId={highlightedLoopId}
              onCreateLoop={handleCreateLoop}
              onPatchLoop={handlePatchLoop}
              onDeleteLoop={handleDeleteLoop}
              onQuoteLoop={onQuoteLoop}
              onOpenTopic={onOpenTopic}
            />
          )}
        </>
      )}

      {rhythmOpen && (
        <CompanionRhythmPopover
          config={snapshot.config}
          onPatchConfig={handlePatchConfig}
        />
      )}

      {visPopMem && (
        <CompanionVisibilityPopover
          memory={visPopMem}
          agents={agents}
          mainAgent={mainAgent}
          onToggleAgent={handleToggleMemoryAgent}
          onPatchMemory={handlePatchMemory}
          onClose={() => setVisPopMemId(null)}
        />
      )}

      <CompanionNewMemoryModal
        open={newMemOpen}
        agents={agents}
        mainAgentId={mainAgent?.id}
        onClose={() => setNewMemOpen(false)}
        onCreate={handleCreateMemory}
      />
    </aside>
  );
}
