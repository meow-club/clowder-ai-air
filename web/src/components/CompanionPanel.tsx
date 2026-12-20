import { RefreshSpinner } from "./WorkingIndicator";
import {
  AlertCircle,
  ChevronDown,
  Check,
  ChevronLeft,
  ExternalLink,
  Lock,
  MessageCircle,
  Plus,
  SlidersHorizontal,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  type Agent,
  type CompanionMemory,
  type CompanionOpenLoop,
  type CompanionSnapshot,
  type Locale,
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { NumberField } from "./NumberField";
import { tr, useI18n } from "../lib/i18n";
import "./CompanionPanel.css";

const ALL_TOKEN = "*";
type LoopPresetKey = "soon" | "tomorrow" | "in3days" | "weekend";
interface LoopDueOption {
  key: LoopPresetKey;
  label: string;
  dueISO: string;
}

function buildLoopDueOptions(now: Date, locale: Locale): LoopDueOption[] {
  const y = now.getFullYear();
  const mo = now.getMonth();
  const d = now.getDate();
  const options: LoopDueOption[] = [];

  // Option 1: today afternoon (15:00) only while 15:00 is still in the future;
  // otherwise "+2h" only if it stays on the same calendar day (never silently spills to 01:00 tomorrow).
  const todayAfternoon = new Date(y, mo, d, 15, 0, 0, 0);
  if (todayAfternoon.getTime() > now.getTime()) {
    options.push({
      key: "soon",
      label: tr("今天下午", "Today 15:00", locale),
      dueISO: todayAfternoon.toISOString(),
    });
  } else {
    const plus2h = new Date(now.getTime() + 2 * 3600 * 1000);
    if (plus2h.getDate() === d) {
      const hh = String(plus2h.getHours()).padStart(2, "0");
      const mm = String(plus2h.getMinutes()).padStart(2, "0");
      options.push({
        key: "soon",
        label: tr("2 小时后", `Today ${hh}:${mm}`, locale),
        dueISO: plus2h.toISOString(),
      });
    }
  }

  // Option 2: tomorrow morning 09:30 (always valid).
  options.push({
    key: "tomorrow",
    label: tr("明天上午", "Tomorrow 09:30", locale),
    dueISO: new Date(y, mo, d + 1, 9, 30, 0, 0).toISOString(),
  });

  // Option 3: in 3 days 10:00.
  options.push({
    key: "in3days",
    label: tr("3 天后", "In 3 days", locale),
    dueISO: new Date(y, mo, d + 3, 10, 0, 0, 0).toISOString(),
  });

  // Option 4: upcoming weekend slot — label ALWAYS matches the exact computed date.
  const wd = now.getDay(); // 0=Sun, 6=Sat
  if (wd === 6) {
    const satMorning = new Date(y, mo, d, 10, 0, 0, 0);
    if (satMorning.getTime() > now.getTime()) {
      options.push({
        key: "weekend",
        label: tr("今天上午", "Today 10:00", locale),
        dueISO: satMorning.toISOString(),
      });
    } else {
      options.push({
        key: "weekend",
        label: tr("明天周日", "Sun 10:00", locale),
        dueISO: new Date(y, mo, d + 1, 10, 0, 0, 0).toISOString(),
      });
    }
  } else if (wd === 0) {
    options.push({
      key: "weekend",
      label: tr("下周六", "Next Sat", locale),
      dueISO: new Date(y, mo, d + 6, 10, 0, 0, 0).toISOString(),
    });
  } else {
    const delta = 6 - wd;
    options.push({
      key: "weekend",
      label: tr("本周六", "This Sat", locale),
      dueISO: new Date(y, mo, d + delta, 10, 0, 0, 0).toISOString(),
    });
  }
  return options;
}

function formatLoopDueLabel(lp: CompanionOpenLoop, locale: Locale): string {
  if (lp.dueAt) {
    const dt = new Date(lp.dueAt);
    if (Number.isFinite(dt.getTime())) {
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      const startOfTarget = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime();
      const dayDiff = Math.round((startOfTarget - startOfToday) / 86400000);
      const hh = String(dt.getHours()).padStart(2, "0");
      const mm = String(dt.getMinutes()).padStart(2, "0");
      const hm = `${hh}:${mm}`;
      if (dayDiff === 0) return tr(`今天 ${hm}`, `Today ${hm}`, locale);
      if (dayDiff === 1) return tr(`明天 ${hm}`, `Tomorrow ${hm}`, locale);
      if (dayDiff === 2) return tr(`后天 ${hm}`, `In 2 days ${hm}`, locale);
      const mon = String(dt.getMonth() + 1).padStart(2, "0");
      const day = String(dt.getDate()).padStart(2, "0");
      return `${mon}-${day} ${hm}`;
    }
  }
  return lp.whenLabel || "";
}

function getMemoryMaxCharsPresets(locale: Locale) {
  return [
    { value: 100, label: tr("100 字", "100 chars", locale), sub: tr("精简", "Brief", locale) },
    { value: 150, label: tr("150 字", "150 chars", locale), sub: tr("标准", "Standard", locale) },
    { value: 300, label: tr("300 字", "300 chars", locale), sub: tr("详尽", "Detailed", locale) },
    { value: 600, label: tr("600 字", "600 chars", locale), sub: tr("长文", "Long", locale) },
  ];
}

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

function formatRelativeTime(iso: string | undefined, locale: Locale): string {
  if (!iso) return tr("尚未整理", "Not organized yet", locale);
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return tr("尚未整理", "Not organized yet", locale);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return tr("刚刚", "Just now", locale);
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60);
    return tr(`${mins} 分钟前`, `${mins}m ago`, locale);
  }
  if (diffSec < 86400) {
    const hrs = Math.floor(diffSec / 3600);
    return tr(`${hrs} 小时前`, `${hrs}h ago`, locale);
  }
  const days = Math.floor(diffSec / 86400);
  return tr(`${days} 天前`, `${days}d ago`, locale);
}

function resolveVisibleIds(mem: CompanionMemory, agents: Agent[]): string[] {
  if (mem.visibleAgents.includes(ALL_TOKEN)) {
    return agents.map((a) => a.id);
  }
  const known = new Set(agents.map((a) => a.id));
  return mem.visibleAgents.filter((id) => known.has(id));
}

function memoryVisibleTo(mem: CompanionMemory, agentId: string): boolean {
  return mem.visibleAgents.includes(ALL_TOKEN) || mem.visibleAgents.includes(agentId);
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
  const { L, resolvedLocale } = useI18n();
  const memoryMaxCharsPresets = useMemo(
    () => getMemoryMaxCharsPresets(resolvedLocale),
    [resolvedLocale],
  );
  const [tab, setTab] = useState<"memories" | "loops">("memories");
  const [showReason, setShowReason] = useState(false);
  const organizeError = snapshot.config.lastOrganizeError?.trim();
  const missingMembers = agents.length === 0;
  useEffect(() => setShowReason(false), [snapshot.organizing, organizeError]);
  const [catFilter, setCatFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [rhythmOpen, setRhythmOpen] = useState(false);
  const [visPopMemId, setVisPopMemId] = useState<string | null>(null);
  const [newMemOpen, setNewMemOpen] = useState(false);
  const [addingLoop, setAddingLoop] = useState(false);
  const [highlightedLoopId, setHighlightedLoopId] = useState<string | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  // Subpage draft fields (save on blur / toggle)
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const [draftMaxChars, setDraftMaxChars] = useState(160);

  // New memory modal state
  const [nmTitle, setNmTitle] = useState("");
  const [nmPrompt, setNmPrompt] = useState("");
  const [nmMax, setNmMax] = useState(160);
  const [nmCats, setNmCats] = useState<string[]>([]);

  // Quick loop add state
  const [qlTitle, setQlTitle] = useState("");
  const [qlPreset, setQlPreset] = useState<LoopPresetKey>("tomorrow");

  const panelRef = useRef<HTMLElement | null>(null);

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
    if (!editingMem) return;
    setDraftTitle(editingMem.title);
    setDraftContent(editingMem.content);
    setDraftPrompt(editingMem.prompt);
    setDraftMaxChars(editingMem.maxChars);
  }, [editingMem?.id, editingMem?.updatedAt]);

  // Close popovers on outside click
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

  const handleOpenNewMemory = () => {
    setNmTitle("");
    setNmPrompt("");
    setNmMax(160);
    setNmCats(mainAgent ? [mainAgent.id] : []);
    setRhythmOpen(false);
    setVisPopMemId(null);
    setNewMemOpen(true);
  };

  const handleCreateMemory = async () => {
    const title = nmTitle.trim();
    if (!title) return;
    const visibleAgents =
      agents.length > 0 && nmCats.length === agents.length ? [ALL_TOKEN] : nmCats;
    const created = await api.createCompanionMemory({
      title,
      prompt:
        nmPrompt.trim() ||
        L(
          "从平时聊天中自然提炼关键规律，无依据时保持留空。",
          "Distill key patterns naturally from chats; leave blank if there is no evidence.",
        ),
      maxChars: Math.max(60, Math.min(1200, Number(nmMax) || 160)),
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

  const loopDueOptions = useMemo(
    () => buildLoopDueOptions(new Date(), resolvedLocale),
    // Recompute whenever opening the add-loop form or switching locale
    [addingLoop, resolvedLocale],
  );

  const handleCreateLoop = async () => {
    const title = qlTitle.trim();
    if (!title) return;
    const freshOptions = buildLoopDueOptions(new Date(), resolvedLocale);
    const picked =
      freshOptions.find((o) => o.key === qlPreset) ??
      freshOptions.find((o) => o.key === "tomorrow") ??
      freshOptions[0];
    const created = await api.createCompanionLoop({
      title,
      desc: L("手动记下，到点顺嘴提醒并跟进", "Manually noted for a timely follow-up"),
      dueAt: picked.dueISO,
    });
    setQlTitle("");
    setAddingLoop(false);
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

  const filterStatusLabel =
    catFilter === "all"
      ? L(`全部 · ${snapshot.memories.length}`, `All · ${snapshot.memories.length}`)
      : L(
          `${agentById.get(catFilter)?.displayName ?? catFilter}可见 ${filteredMemories.length} / ${snapshot.memories.length}`,
          `Visible to ${agentById.get(catFilter)?.displayName ?? catFilter}: ${filteredMemories.length} / ${snapshot.memories.length}`,
        );

  const renderAvatarMultiPicker = (
    selectedIds: string[],
    onToggle: (agentId: string) => void,
  ) => (
    <div className="comp-ava-picker">
      {agents.map((ag) => {
        const on = selectedIds.includes(ag.id);
        return (
          <button
            key={ag.id}
            type="button"
            className={`comp-ava-toggle${on ? "" : " is-off"}`}
            title={
              on
                ? L(`${ag.displayName}（可见，点击取消）`, `${ag.displayName} (Visible, click to hide)`)
                : L(`${ag.displayName}（不可见，点击开放）`, `${ag.displayName} (Hidden, click to share)`)
            }
            aria-label={
              on
                ? L(`${ag.displayName}可见`, `Visible to ${ag.displayName}`)
                : L(`${ag.displayName}不可见`, `Hidden from ${ag.displayName}`)
            }
            aria-pressed={on}
            onClick={() => onToggle(ag.id)}
          >
            <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
            {on && (
              <span className="comp-ava-check" aria-hidden="true">
                <Check size={9} strokeWidth={3} />
              </span>
            )}
          </button>
        );
      })}
    </div>
  );

  return (
    <aside
      ref={panelRef}
      className="comp-col"
      style={width ? { width: `${width}px` } : undefined}
      aria-label={L("主猫记忆与挂念", "Main Cat Living Memory & Follow-ups")}
    >
      {resizer}

      {editingMem ? (
        <div className="comp-subpage">
          <div className="comp-sub-head">
            <button
              type="button"
              className="comp-back-btn"
              onClick={() => setEditingId(null)}
            >
              <ChevronLeft size={15} />
              <span>{L(`记忆 / ${editingMem.title}`, `Living Memory / ${editingMem.title}`)}</span>
            </button>
            <div style={{ display: "flex", gap: 2 }}>
              <button
                type="button"
                className="comp-tiny-btn"
                onClick={() => {
                  setDraftContent("");
                  void handlePatchMemory(editingMem.id, { content: "" });
                }}
              >
                {L("清空", "Clear")}
              </button>
              <button
                type="button"
                className="comp-tiny-btn is-danger"
                title={L("删除这条记忆", "Delete this memory")}
                aria-label={L("删除这条记忆", "Delete this memory")}
                onClick={() => void handleDeleteMemory(editingMem.id)}
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>

          <div className="comp-sub-body">
            <div>
              <input
                className="comp-title-input"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                onBlur={() => {
                  const trimmed = draftTitle.trim();
                  if (trimmed && trimmed !== editingMem.title) {
                    void handlePatchMemory(editingMem.id, { title: trimmed });
                  }
                }}
              />
              <div className="comp-sub-meta">
                {L(
                  `更新于 ${formatRelativeTime(editingMem.updatedAt, resolvedLocale)}`,
                  `Updated ${formatRelativeTime(editingMem.updatedAt, resolvedLocale)}`,
                )}
              </div>
            </div>

            <div>
              <div className="comp-field-label">
                <span>{L("哪些猫可见", "Visible to")}</span>
                <div style={{ display: "flex", gap: 4 }}>
                  <button
                    type="button"
                    className="comp-tiny-btn"
                    onClick={() =>
                      void handlePatchMemory(editingMem.id, { visibleAgents: [ALL_TOKEN] })
                    }
                  >
                    {L("全猫", "All")}
                  </button>
                  {mainAgent && (
                    <button
                      type="button"
                      className="comp-tiny-btn"
                      onClick={() =>
                        void handlePatchMemory(editingMem.id, {
                          visibleAgents: [mainAgent.id],
                        })
                      }
                    >
                      {L("仅主猫", "Main Cat only")}
                    </button>
                  )}
                </div>
              </div>
              {renderAvatarMultiPicker(
                resolveVisibleIds(editingMem, agents),
                (aid) => void handleToggleMemoryAgent(editingMem, aid),
              )}
            </div>

            <div>
              <div className="comp-field-label">
                <span>{L("记忆内容", "Memory content")}</span>
                <span className="comp-char-stat">
                  {L(
                    `${Array.from(draftContent).length} / ${draftMaxChars} 字`,
                    `${Array.from(draftContent).length} / ${draftMaxChars} chars`,
                  )}
                </span>
              </div>
              <textarea
                className="comp-textarea"
                value={draftContent}
                placeholder={L(
                  "暂无记录，等聊天中自然浮现",
                  "No notes yet — will fill in naturally as you chat",
                )}
                onChange={(e) => setDraftContent(e.target.value)}
                onBlur={() => {
                  if (draftContent !== editingMem.content) {
                    void handlePatchMemory(editingMem.id, { content: draftContent });
                  }
                }}
              />
              <div className="comp-prog-track">
                <div
                  className="comp-prog-fill"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.round(
                        (Array.from(draftContent).length / Math.max(1, draftMaxChars)) * 100,
                      ),
                    )}%`,
                  }}
                />
              </div>
            </div>

            <div>
              <div className="comp-field-label">
                <span>{L("整理要求", "Organize prompt")}</span>
                <span>{L("字数上限", "Character limit")}</span>
              </div>
              <div style={{ display: "flex", gap: 7 }}>
                <input
                  className="comp-input"
                  style={{ flex: 1 }}
                  value={draftPrompt}
                  onChange={(e) => setDraftPrompt(e.target.value)}
                  onBlur={() => {
                    if (draftPrompt !== editingMem.prompt) {
                      void handlePatchMemory(editingMem.id, { prompt: draftPrompt });
                    }
                  }}
                />
                <NumberField
                  value={draftMaxChars}
                  min={60}
                  max={1200}
                  step={20}
                  unit={L("字", "chars")}
                  variant="card"
                  popTitle={L("常用字数上限", "Common length limits")}
                  rangeHint={L("60 – 1200 字", "60 – 1200 chars")}
                  presets={memoryMaxCharsPresets}
                  slider={{ min: 60, max: 800, step: 20 }}
                  ariaLabel={L("字数上限", "Character limit")}
                  onChange={setDraftMaxChars}
                  onCommit={(next) => {
                    if (next !== editingMem.maxChars) {
                      void handlePatchMemory(editingMem.id, { maxChars: next });
                    }
                  }}
                />
              </div>
            </div>

            <div className="comp-inset-group">
              <div className="comp-inset-row">
                <div className="comp-inset-text">
                  <span className="comp-inset-title">{L("允许主猫自动更新", "Allow Main Cat auto-updates")}</span>
                  <span className="comp-inset-sub">
                    {L("关闭后仅手动编辑，主猫只读不改", "Manual edits only when off; Main Cat reads without modifying")}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={editingMem.autoUpdate}
                  className={`toggle-switch${editingMem.autoUpdate ? " is-on" : ""}`}
                  onClick={() =>
                    void handlePatchMemory(editingMem.id, {
                      autoUpdate: !editingMem.autoUpdate,
                    })
                  }
                />
              </div>
              <div className="comp-inset-row">
                <div className="comp-inset-text">
                  <span className="comp-inset-title">{L("同步到外部 CLI", "Sync to external CLIs")}</span>
                  <span className="comp-inset-sub">
                    {L("经资源库同步给本机终端 CLI", "Syncs to local terminal CLIs via Library")}
                  </span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={editingMem.syncCli}
                  className={`toggle-switch${editingMem.syncCli ? " is-on" : ""}`}
                  onClick={() =>
                    void handlePatchMemory(editingMem.id, { syncCli: !editingMem.syncCli })
                  }
                />
              </div>
            </div>

            {editingMem.sources.length > 0 && (
              <div>
                <div className="comp-field-label">
                  <span>{L("线索来源", "Sources")}</span>
                </div>
                <div className="comp-ev-wrap">
                  {editingMem.sources.map((src) => (
                    <span key={src} className="comp-ev-pill">
                      <ExternalLink size={11} />
                      <span>{src}</span>
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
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
                  title={snapshot.organizing ? L("正在整理记忆…", "Organizing Living Memory…") : L("立刻整理记忆", "Organize now")}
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
                  if (tab === "memories") handleOpenNewMemory();
                  else setAddingLoop((v) => !v);
                }}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>

          {missingMembers ? (
            <div className="comp-reflect-strip" role="status">
              <span>{L("还没有成员，暂无法整理", "Add a member to organize memory")}</span>
              <button type="button" className="comp-tiny-btn is-accent" onClick={onOpenMemberSettings}>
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
              <span><AlertCircle size={13} />{L("上次整理失败", "Organization failed")}</span>
              <button type="button" aria-expanded={showReason} onClick={() => setShowReason((open) => !open)}>
                {showReason ? L("收起", "Hide") : L("原因", "Details")}
                <ChevronDown size={12} />
              </button>
              <button type="button" onClick={() => void handleOrganizeNow()}>{L("重试", "Retry")}</button>
              {showReason && <div className="comp-error-detail">{organizeError}</div>}
            </div>
          ) : null}

          {tab === "memories" ? (
            <>
              <div className="comp-catbar">
                <div className="comp-catbar-avas">
                  <button
                    type="button"
                    className={`comp-all-pill${catFilter === "all" ? " is-active" : ""}`}
                    onClick={() => setCatFilter("all")}
                  >
                    {L("全部", "All")}
                  </button>
                  {agents.map((ag) => (
                    <button
                      key={ag.id}
                      type="button"
                      className={`comp-cat-filter${catFilter === ag.id ? " is-active" : ""}`}
                      title={L(`查看 ${ag.displayName} 可见的记忆`, `Show memories visible to ${ag.displayName}`)}
                      aria-label={L(`查看 ${ag.displayName} 可见的记忆`, `Show memories visible to ${ag.displayName}`)}
                      onClick={() => setCatFilter((prev) => (prev === ag.id ? "all" : ag.id))}
                    >
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                    </button>
                  ))}
                </div>
                <div className="comp-catbar-status">
                  <span>{filterStatusLabel}</span>
                  {catFilter !== "all" && (
                    <button
                      type="button"
                      className="comp-tiny-btn"
                      onClick={() => setCatFilter("all")}
                    >
                      {L("重置", "Reset")}
                    </button>
                  )}
                </div>
              </div>

              <div className="comp-body">
                {filteredMemories.map((mem) => {
                  const visIds = resolveVisibleIds(mem, agents);
                  const shown = visIds.slice(0, 4);
                  const rest = visIds.length - shown.length;
                  const len = Array.from(mem.content).length;
                  const isFresh = recentSet.has(mem.id);
                  return (
                    <div
                      key={mem.id}
                      className="comp-mem-row"
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        setVisPopMemId(null);
                        setRhythmOpen(false);
                        setEditingId(mem.id);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setEditingId(mem.id);
                        }
                      }}
                    >
                      <div className="comp-mem-top">
                        <div className="comp-mem-left">
                          <span className="comp-mem-title">{mem.title}</span>
                          {isFresh && <span className="comp-fresh-pill">{L("刚更新", "Updated")}</span>}
                          {mem.syncCli && (
                            <span className="comp-meta-ico" title={L("已同步到外部 CLI", "Synced to external CLIs")}>
                              <Terminal size={11} />
                            </span>
                          )}
                          {!mem.autoUpdate && (
                            <span className="comp-meta-ico" title={L("已锁定（主猫只读不改）", "Locked (read-only for Main Cat)")}>
                              <Lock size={11} />
                            </span>
                          )}
                        </div>
                        <div
                          className="comp-mem-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <span className="comp-char-stat">
                            {len}/{mem.maxChars}
                          </span>
                          <button
                            type="button"
                            className="comp-ava-stack"
                            title={L("点击调整可见成员", "Click to adjust visible members")}
                            onClick={() => {
                              setRhythmOpen(false);
                              setVisPopMemId((prev) => (prev === mem.id ? null : mem.id));
                            }}
                          >
                            {shown.map((id) => {
                              const ag = agentById.get(id);
                              if (!ag) return null;
                              return (
                                <span key={id} className="comp-ava-slot">
                                  <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                                </span>
                              );
                            })}
                            {rest > 0 && <span className="comp-ava-more">+{rest}</span>}
                            {visIds.length === 0 && (
                              <span className="comp-ava-more">{L("未开放", "Private")}</span>
                            )}
                          </button>
                        </div>
                      </div>
                      <div className={`comp-mem-preview${len === 0 ? " is-empty" : ""}`}>
                        {len === 0
                          ? L("暂无记录，等聊天中自然浮现", "No notes yet — will fill in naturally as you chat")
                          : mem.content}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              {!missingMembers && !snapshot.organizing && !organizeError && (
                <div className="comp-reflect-strip">
                  <span>
                    {snapshot.config.lastOrganizeSummary
                      ? `${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)} · ${snapshot.config.lastOrganizeSummary}`
                      : snapshot.config.lastOrganizedAt
                        ? L(
                            `${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)}整理`,
                            `Organized ${formatRelativeTime(snapshot.config.lastOrganizedAt, resolvedLocale)}`,
                          )
                        : L("尚未整理", "Not organized yet")}
                  </span>
                  <button
                    type="button"
                    className="comp-tiny-btn is-accent"
                    onClick={() => setAddingLoop((v) => !v)}
                  >
                    <Plus size={12} />
                    <span>{L("记一条", "Add")}</span>
                  </button>
                </div>
              )}

              {addingLoop && (
                <div className="comp-quick-loop">
                  <input
                    className="comp-input"
                    autoFocus
                    value={qlTitle}
                    placeholder={L(
                      `想让${mainAgent?.displayName ?? "主猫"}惦记什么？例如：周五问我体检报告`,
                      `What should ${mainAgent?.displayName ?? "Main Cat"} follow up on? e.g. Ask about checkup results Friday`,
                    )}
                    onChange={(e) => setQlTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleCreateLoop();
                      }
                    }}
                  />
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 6,
                    }}
                  >
                    <div style={{ display: "flex", gap: 3, flexWrap: "wrap" }}>
                      {loopDueOptions.map((opt) => (
                        <button
                          key={opt.key}
                          type="button"
                          className={`comp-tiny-btn${qlPreset === opt.key ? " is-accent" : ""}`}
                          style={
                            qlPreset === opt.key ? { background: "var(--blue-tint)" } : undefined
                          }
                          onClick={() => setQlPreset(opt.key)}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: 4 }}>
                      <button
                        type="button"
                        className="comp-tiny-btn"
                        onClick={() => setAddingLoop(false)}
                      >
                        {L("取消", "Cancel")}
                      </button>
                      <button
                        type="button"
                        className="comp-tiny-btn is-primary"
                        onClick={() => void handleCreateLoop()}
                      >
                        {L("记下", "Save")}
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="comp-body">
                {pendingLoops.length === 0 ? (
                  <div className="comp-empty-note">
                    {L(
                      `暂无待跟进的挂念。平时聊到身体不适、卡壳的目标或悬着的事，${mainAgent?.displayName ?? "主猫"}会自动记在这里并在合适时机回访。`,
                      `No pending follow-ups. When you mention something unresolved or worth checking back on, ${mainAgent?.displayName ?? "Main Cat"} will track it here and follow up at the right time.`,
                    )}
                  </div>
                ) : (
                  pendingLoops.map((lp) => (
                    <div
                      key={lp.id}
                      data-loop-id={lp.id}
                      className={`comp-loop-row${highlightedLoopId === lp.id ? " is-highlighted" : ""}`}
                    >
                      <button
                        type="button"
                        className="comp-loop-check"
                        title={L("标记已闭环", "Mark done")}
                        aria-label={L(`标记 ${lp.title} 已闭环`, `Mark ${lp.title} as done`)}
                        onClick={() => void handlePatchLoop(lp, { status: "done" })}
                      >
                        <Check size={10} strokeWidth={3} />
                      </button>
                      <div className="comp-loop-main">
                        <div className="comp-loop-top">
                          <span className="comp-loop-title">{lp.title}</span>
                          {formatLoopDueLabel(lp, resolvedLocale) && (
                            <span className="comp-loop-when">
                              {formatLoopDueLabel(lp, resolvedLocale)}
                            </span>
                          )}
                        </div>
                        {lp.desc && <div className="comp-loop-desc">{lp.desc}</div>}
                        {lp.sourceTopicId && onOpenTopic && (
                          <button
                            type="button"
                            className="comp-loop-source"
                            title={L(
                              `前往来源话题：${lp.sourceTopicTitle || lp.sourceTopicId}`,
                              `Open source topic: ${lp.sourceTopicTitle || lp.sourceTopicId}`,
                            )}
                            onClick={() => onOpenTopic(lp.sourceTopicId!)}
                          >
                            <ExternalLink size={11} />
                            <span>{lp.sourceTopicTitle || L("来源话题", "Source topic")}</span>
                          </button>
                        )}
                        <div className="comp-loop-foot">
                          <button
                            type="button"
                            className="comp-tiny-btn is-accent"
                            title={L(
                              "引用到输入框继续聊",
                              "Insert into composer to chat",
                            )}
                            onClick={() => onQuoteLoop(lp)}
                          >
                            <MessageCircle size={11} />
                            <span>{L("现在聊", "Chat now")}</span>
                          </button>
                          <button
                            type="button"
                            className="comp-tiny-btn"
                            onClick={() => {
                              const snoozeDate = new Date();
                              snoozeDate.setDate(snoozeDate.getDate() + 2);
                              snoozeDate.setHours(9, 30, 0, 0);
                              void handlePatchLoop(lp, {
                                dueAt: snoozeDate.toISOString(),
                                whenLabel: "",
                              });
                            }}
                          >
                            {L("推迟", "Snooze")}
                          </button>
                          <button
                            type="button"
                            className="comp-tiny-btn is-danger"
                            onClick={() => void handleDeleteLoop(lp.id)}
                          >
                            {L("删除", "Delete")}
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}

                {doneLoops.length > 0 && (
                  <>
                    <div className="comp-done-head">
                      {L(`已闭环 (${doneLoops.length})`, `Done (${doneLoops.length})`)}
                    </div>
                    {doneLoops.map((lp) => (
                      <div
                        key={lp.id}
                        data-loop-id={lp.id}
                        className={`comp-loop-row is-done${highlightedLoopId === lp.id ? " is-highlighted" : ""}`}
                      >
                        <button
                          type="button"
                          className="comp-loop-check"
                          title={L("恢复挂念", "Reopen follow-up")}
                          onClick={() => void handlePatchLoop(lp, { status: "pending" })}
                        >
                          <Check size={10} strokeWidth={3} />
                        </button>
                        <div className="comp-loop-main">
                          <div className="comp-loop-top">
                            <span className="comp-loop-title">{lp.title}</span>
                          </div>
                          {lp.sourceTopicId && onOpenTopic && (
                            <button
                              type="button"
                              className="comp-loop-source"
                              title={L(
                                `前往来源话题：${lp.sourceTopicTitle || lp.sourceTopicId}`,
                                `Open source topic: ${lp.sourceTopicTitle || lp.sourceTopicId}`,
                              )}
                              onClick={() => onOpenTopic(lp.sourceTopicId!)}
                            >
                              <ExternalLink size={11} />
                              <span>{lp.sourceTopicTitle || L("来源话题", "Source topic")}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </>
                )}
              </div>
            </>
          )}
        </>
      )}

      {rhythmOpen && (
        <div className="comp-popover" role="dialog" aria-label={L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}>
          <div className="comp-pop-title">{L("自动整理与主动节奏", "Auto-organize & proactive rhythm")}</div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span style={{ fontSize: "0.89286rem", color: "var(--ink)" }}>{L("后台自动整理", "Auto-organize in background")}</span>
            <button
              type="button"
              role="switch"
              aria-checked={snapshot.config.autoOrganize}
              className={`toggle-switch${snapshot.config.autoOrganize ? " is-on" : ""}`}
              onClick={() =>
                void handlePatchConfig({ autoOrganize: !snapshot.config.autoOrganize })
              }
            />
          </div>
          <div>
            <div className="comp-field-label">
              <span>{L("自动整理频率", "Organize frequency")}</span>
            </div>
            <div className="seg seg-sm seg-full">
              {[
                { label: L("每 2 小时", "Every 2h"), hours: 2 },
                { label: L("每 4 小时", "Every 4h"), hours: 4 },
                { label: L("每日 1 次", "Daily"), hours: 24 },
              ].map((opt) => (
                <button
                  key={opt.hours}
                  type="button"
                  className={`seg-btn${snapshot.config.intervalHours === opt.hours ? " is-active" : ""}`}
                  onClick={() => void handlePatchConfig({ intervalHours: opt.hours })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: "0.78571rem", color: "var(--ink-3)", marginTop: 4 }}>
              {L(
                "仅在有新对话或挂念到期时触发，无动静不耗额度。",
                "Only runs when there are new chats or due follow-ups — zero idle quota usage.",
              )}
            </div>
          </div>
          <div>
            <div className="comp-field-label">
              <span>{L("每日主动开口上限", "Daily proactive check-in limit")}</span>
            </div>
            <div className="seg seg-sm seg-full">
              {[
                { label: L("关闭", "Off"), val: 0 },
                { label: L("1 次", "1 / day"), val: 1 },
                { label: L("2 次", "2 / day"), val: 2 },
                { label: L("3 次", "3 / day"), val: 3 },
              ].map((opt) => (
                <button
                  key={opt.val}
                  type="button"
                  className={`seg-btn${snapshot.config.maxProactivePerDay === opt.val ? " is-active" : ""}`}
                  onClick={() => void handlePatchConfig({ maxProactivePerDay: opt.val })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: "0.78571rem", color: "var(--ink-3)", marginTop: 4 }}>
              {L(
                `默认安静，且两次主动开口至少间隔 ${snapshot.config.proactiveCooldownHours} 小时。`,
                `Quiet by default, with at least ${snapshot.config.proactiveCooldownHours}h between proactive check-ins.`,
              )}
            </div>
          </div>
        </div>
      )}

      {visPopMem && (
        <div
          className="comp-popover"
          style={{ top: 102 }}
          role="dialog"
          aria-label={L("调整可见成员", "Adjust visible members")}
        >
          <div className="comp-pop-title">
            {L(`「${visPopMem.title}」哪些猫可见`, `Who can see “${visPopMem.title}”`)}
          </div>
          {renderAvatarMultiPicker(
            resolveVisibleIds(visPopMem, agents),
            (aid) => void handleToggleMemoryAgent(visPopMem, aid),
          )}
          <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
            <button
              type="button"
              className="comp-tiny-btn"
              onClick={() =>
                void handlePatchMemory(visPopMem.id, { visibleAgents: [ALL_TOKEN] })
              }
            >
              {L("全猫可见", "All")}
            </button>
            {mainAgent && (
              <button
                type="button"
                className="comp-tiny-btn"
                onClick={() =>
                  void handlePatchMemory(visPopMem.id, { visibleAgents: [mainAgent.id] })
                }
              >
                {L("仅主猫", "Main Cat only")}
              </button>
            )}
            <button
              type="button"
              className="comp-tiny-btn is-accent"
              style={{ marginLeft: "auto" }}
              onClick={() => setVisPopMemId(null)}
            >
              {L("完成", "Done")}
            </button>
          </div>
        </div>
      )}

      {newMemOpen &&
        createPortal(
          <div
            className="comp-modal-scrim"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setNewMemOpen(false);
            }}
          >
            <div className="comp-modal" role="dialog" aria-label={L("新增记忆主题", "New memory topic")}>
              <div className="comp-modal-head">
                <span>{L("新增记忆主题", "New Memory Topic")}</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={L("关闭", "Close")}
                  onClick={() => setNewMemOpen(false)}
                >
                  <X size={15} />
                </button>
              </div>
              <div>
                <div className="comp-field-label">
                  <span>{L("名称", "Name")}</span>
                </div>
                <input
                  className="comp-input"
                  autoFocus
                  value={nmTitle}
                  placeholder={L("例如：消费与财务观 / 亲子陪伴 / 咖啡习惯", "e.g. Spending habits / Family time / Coffee preferences")}
                  onChange={(e) => setNmTitle(e.target.value)}
                />
              </div>
              <div>
                <div className="comp-field-label">
                  <span>{L("整理要求", "Organize prompt")}</span>
                </div>
                <textarea
                  className="comp-textarea"
                  style={{ minHeight: 68 }}
                  value={nmPrompt}
                  placeholder={L(
                    "告诉主猫平时聊天里重点帮你沉淀什么，无依据时留空。",
                    "Tell Main Cat what to distill from everyday chats; leave blank when there's no evidence.",
                  )}
                  onChange={(e) => setNmPrompt(e.target.value)}
                />
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <div>
                  <div className="comp-field-label">
                    <span>{L("哪些猫可见", "Visible to")}</span>
                  </div>
                  {renderAvatarMultiPicker(nmCats, (aid) =>
                    setNmCats((prev) =>
                      prev.includes(aid) ? prev.filter((x) => x !== aid) : [...prev, aid],
                    ),
                  )}
                </div>
                <div>
                  <div className="comp-field-label">
                    <span>{L("字数上限", "Character limit")}</span>
                  </div>
                  <NumberField
                    value={nmMax}
                    min={60}
                    max={1200}
                    step={20}
                    unit={L("字", "chars")}
                    variant="card"
                    popTitle={L("常用字数上限", "Common length limits")}
                    rangeHint={L("60 – 1200 字", "60 – 1200 chars")}
                    presets={memoryMaxCharsPresets}
                    slider={{ min: 60, max: 800, step: 20 }}
                    ariaLabel={L("字数上限", "Character limit")}
                    onChange={setNmMax}
                  />
                </div>
              </div>
              <div className="comp-modal-foot">
                <button
                  type="button"
                  className="btn subtle"
                  onClick={() => setNewMemOpen(false)}
                >
                  {L("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="btn primary"
                  disabled={!nmTitle.trim()}
                  onClick={() => void handleCreateMemory()}
                >
                  {L("创建记忆", "Create Memory")}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
}
