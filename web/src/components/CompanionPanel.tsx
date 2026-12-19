import {
  Check,
  ChevronLeft,
  ExternalLink,
  Lock,
  MessageCircle,
  Plus,
  RefreshCw,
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
} from "../lib/api";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { NumberField } from "./NumberField";
import { useI18n } from "../lib/i18n";
import "./CompanionPanel.css";

const ALL_TOKEN = "*";
type LoopPresetKey = "soon" | "tomorrow" | "in3days" | "weekend";
interface LoopDueOption {
  key: LoopPresetKey;
  label: string;
  dueISO: string;
}

function buildLoopDueOptions(now: Date, isEn: boolean): LoopDueOption[] {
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
      label: isEn ? "Today 15:00" : "今天下午",
      dueISO: todayAfternoon.toISOString(),
    });
  } else {
    const plus2h = new Date(now.getTime() + 2 * 3600 * 1000);
    if (plus2h.getDate() === d) {
      const hh = String(plus2h.getHours()).padStart(2, "0");
      const mm = String(plus2h.getMinutes()).padStart(2, "0");
      options.push({
        key: "soon",
        label: isEn ? `Today ${hh}:${mm}` : `2 小时后`,
        dueISO: plus2h.toISOString(),
      });
    }
  }

  // Option 2: tomorrow morning 09:30 (always valid).
  options.push({
    key: "tomorrow",
    label: isEn ? "Tomorrow 09:30" : "明天上午",
    dueISO: new Date(y, mo, d + 1, 9, 30, 0, 0).toISOString(),
  });

  // Option 3: in 3 days 10:00.
  options.push({
    key: "in3days",
    label: isEn ? "In 3 days" : "3 天后",
    dueISO: new Date(y, mo, d + 3, 10, 0, 0, 0).toISOString(),
  });

  // Option 4: upcoming weekend slot — label ALWAYS matches the exact computed date.
  const wd = now.getDay(); // 0=Sun, 6=Sat
  if (wd === 6) {
    const satMorning = new Date(y, mo, d, 10, 0, 0, 0);
    if (satMorning.getTime() > now.getTime()) {
      options.push({
        key: "weekend",
        label: isEn ? "Today 10:00" : "今天上午",
        dueISO: satMorning.toISOString(),
      });
    } else {
      options.push({
        key: "weekend",
        label: isEn ? "Sun 10:00" : "明天周日",
        dueISO: new Date(y, mo, d + 1, 10, 0, 0, 0).toISOString(),
      });
    }
  } else if (wd === 0) {
    options.push({
      key: "weekend",
      label: isEn ? "Next Sat" : "下周六",
      dueISO: new Date(y, mo, d + 6, 10, 0, 0, 0).toISOString(),
    });
  } else {
    const delta = 6 - wd;
    options.push({
      key: "weekend",
      label: isEn ? "This Sat" : "本周六",
      dueISO: new Date(y, mo, d + delta, 10, 0, 0, 0).toISOString(),
    });
  }
  return options;
}

function formatLoopDueLabel(lp: CompanionOpenLoop, isEn: boolean): string {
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
      if (dayDiff === 0) return isEn ? `Today ${hm}` : `今天 ${hm}`;
      if (dayDiff === 1) return isEn ? `Tomorrow ${hm}` : `明天 ${hm}`;
      if (dayDiff === 2) return isEn ? `In 2 days ${hm}` : `后天 ${hm}`;
      const mon = String(dt.getMonth() + 1).padStart(2, "0");
      const day = String(dt.getDate()).padStart(2, "0");
      return `${mon}-${day} ${hm}`;
    }
  }
  return lp.whenLabel || "";
}
const MEMORY_MAX_CHARS_PRESETS = [
  { value: 100, label: "100 字", sub: "精简" },
  { value: 150, label: "150 字", sub: "标准" },
  { value: 300, label: "300 字", sub: "详尽" },
  { value: 600, label: "600 字", sub: "长文" },
];

interface CompanionPanelProps {
  snapshot: CompanionSnapshot;
  agents: Agent[];
  width?: number;
  resizer?: ReactNode;
  focusMemoryId?: string | null;
  onFocusMemoryHandled?: () => void;
  onSnapshotChange: (next: CompanionSnapshot) => void;
  onSendChatPrompt: (text: string) => void;
}

function formatRelativeTime(iso?: string): string {
  if (!iso) return "尚未整理";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "尚未整理";
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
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
  onSnapshotChange,
  onSendChatPrompt,
}: CompanionPanelProps) {
  const { isEn } = useI18n();
  const [tab, setTab] = useState<"memories" | "loops">("memories");
  const [catFilter, setCatFilter] = useState<string>("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [rhythmOpen, setRhythmOpen] = useState(false);
  const [visPopMemId, setVisPopMemId] = useState<string | null>(null);
  const [newMemOpen, setNewMemOpen] = useState(false);
  const [addingLoop, setAddingLoop] = useState(false);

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
      prompt: nmPrompt.trim() || "从平时聊天中自然提炼关键规律，无依据时保持留空。",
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
    () => buildLoopDueOptions(new Date(), isEn),
    // Recompute whenever opening the add-loop form or switching locale
    [addingLoop, isEn],
  );

  const handleCreateLoop = async () => {
    const title = qlTitle.trim();
    if (!title) return;
    const freshOptions = buildLoopDueOptions(new Date(), isEn);
    const picked =
      freshOptions.find((o) => o.key === qlPreset) ??
      freshOptions.find((o) => o.key === "tomorrow") ??
      freshOptions[0];
    const created = await api.createCompanionLoop({
      title,
      desc: isEn ? "Manually noted for a timely follow-up" : "手动记下，到点顺嘴提醒并跟进",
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
      ? `全部 · ${snapshot.memories.length}`
      : `${agentById.get(catFilter)?.displayName ?? catFilter}可见 ${filteredMemories.length} / ${snapshot.memories.length}`;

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
            title={`${ag.displayName}（${on ? "可见，点击取消" : "不可见，点击开放"}）`}
            aria-label={`${ag.displayName}${on ? "可见" : "不可见"}`}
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
      aria-label="主猫记忆与挂念"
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
              <span>记忆 / {editingMem.title}</span>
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
                清空
              </button>
              <button
                type="button"
                className="comp-tiny-btn is-danger"
                title="删除这条记忆"
                aria-label="删除这条记忆"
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
                更新于 {formatRelativeTime(editingMem.updatedAt)}
              </div>
            </div>

            <div>
              <div className="comp-field-label">
                <span>哪些猫可见</span>
                <div style={{ display: "flex", gap: 4 }}>
                  <button
                    type="button"
                    className="comp-tiny-btn"
                    onClick={() =>
                      void handlePatchMemory(editingMem.id, { visibleAgents: [ALL_TOKEN] })
                    }
                  >
                    全猫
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
                      仅主猫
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
                <span>记忆内容</span>
                <span className="comp-char-stat">
                  {Array.from(draftContent).length} / {draftMaxChars} 字
                </span>
              </div>
              <textarea
                className="comp-textarea"
                value={draftContent}
                placeholder="暂无记录，等聊天中自然浮现"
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
                <span>整理要求</span>
                <span>字数上限</span>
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
                  unit="字"
                  variant="card"
                  popTitle="常用字数上限"
                  rangeHint="60 – 1200 字"
                  presets={MEMORY_MAX_CHARS_PRESETS}
                  slider={{ min: 60, max: 800, step: 20 }}
                  ariaLabel="字数上限"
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
                  <span className="comp-inset-title">允许主猫自动更新</span>
                  <span className="comp-inset-sub">关闭后仅手动编辑，主猫只读不改</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={editingMem.autoUpdate}
                  className={`comp-switch${editingMem.autoUpdate ? " is-on" : ""}`}
                  onClick={() =>
                    void handlePatchMemory(editingMem.id, {
                      autoUpdate: !editingMem.autoUpdate,
                    })
                  }
                />
              </div>
              <div className="comp-inset-row">
                <div className="comp-inset-text">
                  <span className="comp-inset-title">同步到外部 CLI</span>
                  <span className="comp-inset-sub">经资源库同步给本机终端 CLI</span>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={editingMem.syncCli}
                  className={`comp-switch${editingMem.syncCli ? " is-on" : ""}`}
                  onClick={() =>
                    void handlePatchMemory(editingMem.id, { syncCli: !editingMem.syncCli })
                  }
                />
              </div>
            </div>

            {editingMem.sources.length > 0 && (
              <div>
                <div className="comp-field-label">
                  <span>线索来源</span>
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
                <span>记忆</span>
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
                <span>挂念</span>
                <span className="scene-tab-count">{pendingLoops.length}</span>
              </button>
            </div>
            <div className="comp-head-actions">
              <button
                type="button"
                className="icon-btn"
                title={snapshot.organizing ? "正在整理记忆…" : "立刻整理记忆"}
                aria-label="立刻整理记忆"
                disabled={snapshot.organizing}
                onClick={() => void handleOrganizeNow()}
              >
                <RefreshCw size={14} className={snapshot.organizing ? "comp-spin" : undefined} />
              </button>
              <button
                type="button"
                className={`icon-btn${rhythmOpen ? " is-active" : ""}`}
                title="自动整理与主动节奏"
                aria-label="自动整理与主动节奏"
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
                title={tab === "memories" ? "新增记忆" : "记一条挂念"}
                aria-label={tab === "memories" ? "新增记忆" : "记一条挂念"}
                onClick={() => {
                  if (tab === "memories") handleOpenNewMemory();
                  else setAddingLoop((v) => !v);
                }}
              >
                <Plus size={15} />
              </button>
            </div>
          </div>

          {tab === "memories" ? (
            <>
              <div className="comp-catbar">
                <div className="comp-catbar-avas">
                  <button
                    type="button"
                    className={`comp-all-pill${catFilter === "all" ? " is-active" : ""}`}
                    onClick={() => setCatFilter("all")}
                  >
                    全部
                  </button>
                  {agents.map((ag) => (
                    <button
                      key={ag.id}
                      type="button"
                      className={`comp-cat-filter${catFilter === ag.id ? " is-active" : ""}`}
                      title={`查看 ${ag.displayName} 可见的记忆`}
                      aria-label={`查看 ${ag.displayName} 可见的记忆`}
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
                      重置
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
                          {isFresh && <span className="comp-fresh-pill">刚更新</span>}
                          {mem.syncCli && (
                            <span className="comp-meta-ico" title="已同步到外部 CLI">
                              <Terminal size={11} />
                            </span>
                          )}
                          {!mem.autoUpdate && (
                            <span className="comp-meta-ico" title="已锁定（主猫只读不改）">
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
                            title="点击调整可见成员"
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
                              <span className="comp-ava-more">未开放</span>
                            )}
                          </button>
                        </div>
                      </div>
                      <div className={`comp-mem-preview${len === 0 ? " is-empty" : ""}`}>
                        {len === 0 ? "暂无记录，等聊天中自然浮现" : mem.content}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="comp-reflect-strip">
                <span>
                  {snapshot.config.lastOrganizeSummary
                    ? `${formatRelativeTime(snapshot.config.lastOrganizedAt)} · ${snapshot.config.lastOrganizeSummary}`
                    : snapshot.config.lastOrganizedAt
                      ? `${formatRelativeTime(snapshot.config.lastOrganizedAt)}整理`
                      : "尚未整理"}
                </span>
                <button
                  type="button"
                  className="comp-tiny-btn is-accent"
                  onClick={() => setAddingLoop((v) => !v)}
                >
                  <Plus size={12} />
                  <span>记一条</span>
                </button>
              </div>

              {addingLoop && (
                <div className="comp-quick-loop">
                  <input
                    className="comp-input"
                    autoFocus
                    value={qlTitle}
                    placeholder={`想让${mainAgent?.displayName ?? "主猫"}惦记什么？例如：周五问我体检报告`}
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
                        取消
                      </button>
                      <button
                        type="button"
                        className="comp-tiny-btn is-primary"
                        onClick={() => void handleCreateLoop()}
                      >
                        记下
                      </button>
                    </div>
                  </div>
                </div>
              )}

              <div className="comp-body">
                {pendingLoops.length === 0 ? (
                  <div className="comp-empty-note">
                    暂无待跟进的挂念。平时聊到身体不适、卡壳的目标或悬着的事，
                    {mainAgent?.displayName ?? "主猫"}会自动记在这里并在合适时机回访。
                  </div>
                ) : (
                  pendingLoops.map((lp) => (
                    <div key={lp.id} className="comp-loop-row">
                      <button
                        type="button"
                        className="comp-loop-check"
                        title="标记已闭环"
                        aria-label={`标记 ${lp.title} 已闭环`}
                        onClick={() => void handlePatchLoop(lp, { status: "done" })}
                      >
                        <Check size={10} strokeWidth={3} />
                      </button>
                      <div className="comp-loop-main">
                        <div className="comp-loop-top">
                          <span className="comp-loop-title">{lp.title}</span>
                          {formatLoopDueLabel(lp, isEn) && (
                            <span className="comp-loop-when">{formatLoopDueLabel(lp, isEn)}</span>
                          )}
                        </div>
                        {lp.desc && <div className="comp-loop-desc">{lp.desc}</div>}
                        <div className="comp-loop-foot">
                          <button
                            type="button"
                            className="comp-tiny-btn is-accent"
                            onClick={() =>
                              onSendChatPrompt(
                                isEn
                                  ? `Let's talk about "${lp.title}" now`
                                  : `我们现在聊聊「${lp.title}」吧`,
                              )
                            }
                          >
                            <MessageCircle size={11} />
                            <span>{isEn ? "Chat now" : "现在聊"}</span>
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
                            {isEn ? "Snooze" : "推迟"}
                          </button>
                          <button
                            type="button"
                            className="comp-tiny-btn is-danger"
                            onClick={() => void handleDeleteLoop(lp.id)}
                          >
                            删除
                          </button>
                        </div>
                      </div>
                    </div>
                  ))
                )}

                {doneLoops.length > 0 && (
                  <>
                    <div className="comp-done-head">已闭环 ({doneLoops.length})</div>
                    {doneLoops.map((lp) => (
                      <div key={lp.id} className="comp-loop-row is-done">
                        <button
                          type="button"
                          className="comp-loop-check"
                          title="恢复挂念"
                          onClick={() => void handlePatchLoop(lp, { status: "pending" })}
                        >
                          <Check size={10} strokeWidth={3} />
                        </button>
                        <div className="comp-loop-main">
                          <div className="comp-loop-top">
                            <span className="comp-loop-title">{lp.title}</span>
                          </div>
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
        <div className="comp-popover" role="dialog" aria-label="自动整理与主动节奏">
          <div className="comp-pop-title">自动整理与主动节奏</div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <span style={{ fontSize: 12.5, color: "var(--ink)" }}>后台自动整理</span>
            <button
              type="button"
              role="switch"
              aria-checked={snapshot.config.autoOrganize}
              className={`comp-switch${snapshot.config.autoOrganize ? " is-on" : ""}`}
              onClick={() =>
                void handlePatchConfig({ autoOrganize: !snapshot.config.autoOrganize })
              }
            />
          </div>
          <div>
            <div className="comp-field-label">
              <span>自动整理频率</span>
            </div>
            <div className="comp-seg">
              {[
                { label: "每 2 小时", hours: 2 },
                { label: "每 4 小时", hours: 4 },
                { label: "每日 1 次", hours: 24 },
              ].map((opt) => (
                <button
                  key={opt.hours}
                  type="button"
                  className={`comp-seg-btn${snapshot.config.intervalHours === opt.hours ? " is-active" : ""}`}
                  onClick={() => void handlePatchConfig({ intervalHours: opt.hours })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--ink-3)", marginTop: 4 }}>
              仅在有新对话或挂念到期时触发，无动静不耗额度。
            </div>
          </div>
          <div>
            <div className="comp-field-label">
              <span>每日主动开口上限</span>
            </div>
            <div className="comp-seg">
              {[
                { label: "关闭", val: 0 },
                { label: "1 次", val: 1 },
                { label: "2 次", val: 2 },
                { label: "3 次", val: 3 },
              ].map((opt) => (
                <button
                  key={opt.val}
                  type="button"
                  className={`comp-seg-btn${snapshot.config.maxProactivePerDay === opt.val ? " is-active" : ""}`}
                  onClick={() => void handlePatchConfig({ maxProactivePerDay: opt.val })}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <div style={{ fontSize: 11, color: "var(--ink-3)", marginTop: 4 }}>
              默认安静，且两次主动开口至少间隔 {snapshot.config.proactiveCooldownHours} 小时。
            </div>
          </div>
        </div>
      )}

      {visPopMem && (
        <div
          className="comp-popover"
          style={{ top: 102 }}
          role="dialog"
          aria-label="调整可见成员"
        >
          <div className="comp-pop-title">「{visPopMem.title}」哪些猫可见</div>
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
              全猫可见
            </button>
            {mainAgent && (
              <button
                type="button"
                className="comp-tiny-btn"
                onClick={() =>
                  void handlePatchMemory(visPopMem.id, { visibleAgents: [mainAgent.id] })
                }
              >
                仅主猫
              </button>
            )}
            <button
              type="button"
              className="comp-tiny-btn is-accent"
              style={{ marginLeft: "auto" }}
              onClick={() => setVisPopMemId(null)}
            >
              完成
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
            <div className="comp-modal" role="dialog" aria-label="新增记忆主题">
              <div className="comp-modal-head">
                <span>新增记忆主题</span>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="关闭"
                  onClick={() => setNewMemOpen(false)}
                >
                  <X size={15} />
                </button>
              </div>
              <div>
                <div className="comp-field-label">
                  <span>名称</span>
                </div>
                <input
                  className="comp-input"
                  autoFocus
                  value={nmTitle}
                  placeholder="例如：消费与财务观 / 亲子陪伴 / 咖啡习惯"
                  onChange={(e) => setNmTitle(e.target.value)}
                />
              </div>
              <div>
                <div className="comp-field-label">
                  <span>整理要求</span>
                </div>
                <textarea
                  className="comp-textarea"
                  style={{ minHeight: 68 }}
                  value={nmPrompt}
                  placeholder="告诉主猫平时聊天里重点帮你沉淀什么，无依据时留空。"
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
                    <span>哪些猫可见</span>
                  </div>
                  {renderAvatarMultiPicker(nmCats, (aid) =>
                    setNmCats((prev) =>
                      prev.includes(aid) ? prev.filter((x) => x !== aid) : [...prev, aid],
                    ),
                  )}
                </div>
                <div>
                  <div className="comp-field-label">
                    <span>字数上限</span>
                  </div>
                  <NumberField
                    value={nmMax}
                    min={60}
                    max={1200}
                    step={20}
                    unit="字"
                    variant="card"
                    popTitle="常用字数上限"
                    rangeHint="60 – 1200 字"
                    presets={MEMORY_MAX_CHARS_PRESETS}
                    slider={{ min: 60, max: 800, step: 20 }}
                    ariaLabel="字数上限"
                    onChange={setNmMax}
                  />
                </div>
              </div>
              <div className="comp-modal-foot">
                <button
                  type="button"
                  className="comp-btn-ghost"
                  onClick={() => setNewMemOpen(false)}
                >
                  取消
                </button>
                <button
                  type="button"
                  className="comp-btn-primary"
                  disabled={!nmTitle.trim()}
                  onClick={() => void handleCreateMemory()}
                >
                  创建记忆
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </aside>
  );
}
