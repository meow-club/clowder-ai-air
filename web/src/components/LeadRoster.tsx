import { Check, Compass, Infinity as InfinityIcon, Lock, Target, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { isAgentReady, type Agent, type DetectedHarness } from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { AVATAR_SIZE, AgentAvatar, resolveFormattedAgentRuntime } from "./AgentAvatar";
import "./LeadRoster.css";

interface LeadRosterProps {
  topicId?: string;
  agents: Agent[];
  harnesses?: DetectedHarness[];
  agentEfforts?: Record<string, string>;
  leadAgentId: string;
  endlessMode?: boolean;
  endlessRounds?: number;
  endlessRetrying?: boolean;
  endlessGoal?: string;
  endlessGoalSource?: "agent" | "manual" | "";
  placement: "hero" | "topbar";
  popUp?: boolean;
  onSelect: (agentId: string) => void | Promise<void>;
  onToggleEndless?: (enabled: boolean) => void | Promise<void>;
  onSaveEndlessGoal?: (goal: string) => void | Promise<void>;
}

const MAX_INLINE_OTHERS = 5;
const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/**
 * Scheme B direct member-avatar roster for topic coordinator ("统筹"):
 * - Unset: quiet Compass icon + equal-weight member avatars (1-click sets coordinator).
 * - Set: selected member expands into a subtle pill with Compass icon + clear button,
 *   remaining members step back cleanly beside it (stacked and fanning on hover in topbar).
 * - Zero "统筹" text badge clutter; role is communicated via the Compass icon and tooltips.
 */
export function LeadRoster({
  topicId,
  agents,
  harnesses = [],
  agentEfforts,
  leadAgentId,
  endlessMode = false,
  endlessRounds = 0,
  endlessRetrying = false,
  endlessGoal = "",
  endlessGoalSource = "",
  placement,
  popUp = false,
  onSelect,
  onToggleEndless,
  onSaveEndlessGoal,
}: LeadRosterProps) {
  const [busy, setBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [goalOpen, setGoalOpen] = useState(false);
  const [goalEditing, setGoalEditing] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [goalSaving, setGoalSaving] = useState(false);
  const [goalError, setGoalError] = useState("");
  const [goalSavedFlash, setGoalSavedFlash] = useState(false);
  const [goalPos, setGoalPos] = useState<{ top: number; right: number; width: number } | null>(null);
  const moreRef = useRef<HTMLDivElement>(null);
  const endlessBtnRef = useRef<HTMLButtonElement>(null);
  const goalPopRef = useRef<HTMLDivElement>(null);
  const goalTextareaRef = useRef<HTMLTextAreaElement>(null);
  const savedTimerRef = useRef<number | null>(null);

  const isTopbar = placement === "topbar";
  const hasGoalPopover = isTopbar && endlessMode && Boolean(onSaveEndlessGoal);

  useEffect(() => {
    setGoalOpen(false);
    setGoalEditing(false);
    setGoalError("");
    setGoalSavedFlash(false);
  }, [topicId, endlessMode]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
    };
  }, []);

  const updateGoalPos = useCallback(() => {
    const btn = endlessBtnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const width = Math.min(392, Math.max(260, vw - 24));
    const right = Math.max(12, Math.min(vw - width - 12, vw - rect.right));
    const top = Math.min(window.innerHeight - 120, rect.bottom + 8);
    setGoalPos({ top, right, width });
  }, []);

  useLayoutEffect(() => {
    if (!goalOpen) return;
    updateGoalPos();
    window.addEventListener("resize", updateGoalPos);
    window.addEventListener("scroll", updateGoalPos, true);
    return () => {
      window.removeEventListener("resize", updateGoalPos);
      window.removeEventListener("scroll", updateGoalPos, true);
    };
  }, [goalOpen, updateGoalPos]);

  useEffect(() => {
    if (!goalOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (goalPopRef.current && goalPopRef.current.contains(target)) ||
        (endlessBtnRef.current && endlessBtnRef.current.contains(target))
      ) {
        return;
      }
      setGoalOpen(false);
      setGoalEditing(false);
      setGoalError("");
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (goalEditing) {
          e.stopPropagation();
          setGoalEditing(false);
          setGoalError("");
        } else {
          setGoalOpen(false);
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [goalOpen, goalEditing]);

  useEffect(() => {
    if (!goalEditing) return;
    const ta = goalTextareaRef.current;
    if (!ta) return;
    ta.focus();
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }, [goalEditing]);

  const availAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const leadAgent = useMemo(
    () => (leadAgentId ? agents.find((a) => a.id === leadAgentId) ?? null : null),
    [agents, leadAgentId],
  );

  const others = useMemo(
    () => (leadAgent ? availAgents.filter((a) => a.id !== leadAgent.id) : availAgents),
    [availAgents, leadAgent],
  );

  const hasOverflow = others.length > MAX_INLINE_OTHERS;
  const visibleOthers = hasOverflow ? others.slice(0, MAX_INLINE_OTHERS - 1) : others;
  const overflowOthers = hasOverflow ? others.slice(MAX_INLINE_OTHERS - 1) : [];

  useEffect(() => {
    if (!moreOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [moreOpen]);

  if (availAgents.length === 0 && !leadAgent) return null;

  const handlePick = async (nextId: string) => {
    if (busy) return;
    setMoreOpen(false);
    const resolved = nextId === leadAgentId ? "" : nextId;
    try {
      const result = onSelect(resolved);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        await result;
      }
    } finally {
      setBusy(false);
    }
  };

  const handleToggleEndless = async (nextEnabled?: boolean) => {
    if (busy || !onToggleEndless) return;
    const target = typeof nextEnabled === "boolean" ? nextEnabled : !endlessMode;
    try {
      const result = onToggleEndless(target);
      if (result && typeof (result as Promise<void>).then === "function") {
        setBusy(true);
        await result;
      }
      if (!target) {
        setGoalOpen(false);
        setGoalEditing(false);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleEndlessBtnClick = () => {
    if (hasGoalPopover) {
      setGoalOpen((v) => {
        const next = !v;
        if (!next) {
          setGoalEditing(false);
          setGoalError("");
        }
        return next;
      });
      return;
    }
    void handleToggleEndless();
  };

  const handleStartEditGoal = () => {
    setGoalDraft(endlessGoal);
    setGoalError("");
    setGoalEditing(true);
  };

  const handleSaveGoal = async () => {
    if (goalSaving || !onSaveEndlessGoal) return;
    setGoalSaving(true);
    setGoalError("");
    try {
      await onSaveEndlessGoal(goalDraft);
      setGoalEditing(false);
      setGoalSavedFlash(true);
      if (savedTimerRef.current !== null) {
        window.clearTimeout(savedTimerRef.current);
      }
      savedTimerRef.current = window.setTimeout(() => {
        setGoalSavedFlash(false);
      }, 2200);
    } catch (err) {
      setGoalError(err instanceof Error ? err.message : "保存失败，请重试");
    } finally {
      setGoalSaving(false);
    }
  };

  const trimmedGoal = endlessGoal.trim();
  const goalBadge =
    !trimmedGoal
      ? { kind: "empty", label: "待首轮起草" }
      : endlessGoalSource === "manual"
        ? { kind: "human", label: "你已修订 · 只读锁定" }
        : { kind: "agent", label: "Agent 首轮起草 · 仅你可改" };

  return (
    <div
      className={`lead-roster${isTopbar ? " is-topbar" : " is-hero"}${busy ? " is-busy" : ""}`}
      role="group"
      aria-label="本话题统筹成员"
    >
      {leadAgent ? (
        <div
          className={`lead-pill${endlessMode ? " is-endless" : ""}${endlessMode && endlessRetrying ? " is-retrying" : ""}`}
          title={`${leadAgent.displayName} 为本话题统筹（平时平等讨论，方案由其统一收口）`}
        >
          <span className={`lead-pill-av${endlessMode ? " is-endless-ring" : ""}${endlessMode && endlessRetrying ? " is-retrying" : ""}`}>
            <AgentAvatar agent={leadAgent} size={AVATAR_SIZE.compact} />
          </span>
          <span className="lead-pill-name">{leadAgent.displayName}</span>
          <span className="lead-icon-mark" aria-label="统筹">
            <Compass size={13} />
          </span>
          {onToggleEndless && (
            <button
              ref={endlessBtnRef}
              type="button"
              className={`lead-endless-btn${endlessMode ? " is-on" : ""}${endlessMode && endlessRetrying ? " is-retrying" : ""}${goalOpen ? " is-open" : ""}`}
              disabled={busy}
              aria-pressed={!hasGoalPopover ? endlessMode : undefined}
              aria-expanded={hasGoalPopover ? goalOpen : undefined}
              aria-haspopup={hasGoalPopover ? "dialog" : undefined}
              title={
                hasGoalPopover
                  ? `无穷死磕中${endlessRounds > 0 ? `（第 ${endlessRounds} 轮）` : ""} · 点击查看/修改话题目标或关闭无穷`
                  : endlessMode
                    ? `无穷死磕中${endlessRounds > 0 ? `（第 ${endlessRounds} 轮）` : ""} · 仅人可控，禁 ping / 提问；点击关闭`
                    : "开启无穷模式：统筹汇报后不收工，持续推进直到手动停止"
              }
              aria-label={
                hasGoalPopover
                  ? "查看无穷模式目标与控制"
                  : endlessMode
                    ? "关闭无穷模式"
                    : "开启无穷模式"
              }
              onClick={handleEndlessBtnClick}
            >
              <InfinityIcon size={12.5} strokeWidth={endlessMode ? 2.2 : 1.85} />
              {endlessMode ? (
                <span className="lead-endless-label">
                  {endlessRetrying ? "重试" : endlessRounds > 0 ? `第${endlessRounds}轮` : "无穷"}
                </span>
              ) : (
                placement === "hero" && <span className="lead-endless-label">无穷</span>
              )}
              {hasGoalPopover && <span className="lead-endless-dot" aria-hidden="true" />}
            </button>
          )}
          <button
            type="button"
            className="lead-pill-clear"
            disabled={busy}
            title="取消统筹（恢复全员平等）"
            aria-label={`取消 ${leadAgent.displayName} 的统筹`}
            onClick={() => void handlePick("")}
          >
            <X size={11} />
          </button>
        </div>
      ) : (
        <span
          className="lead-roster-hint"
          title="点击右侧头像指定本话题统筹（可选）"
          aria-hidden="true"
        >
          <Compass size={14} />
        </span>
      )}

      {visibleOthers.length > 0 && (
        <div className={isTopbar ? "lead-avatar-stack" : "lead-avatar-row"}>
          {visibleOthers.map((a) => (
            <button
              key={a.id}
              type="button"
              disabled={busy}
              className={`lead-av-btn${leadAgent ? " is-dim" : ""}`}
              title={`设 ${a.displayName} 为本话题统筹`}
              aria-label={`设 ${a.displayName} 为本话题统筹`}
              onClick={() => void handlePick(a.id)}
            >
              <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
            </button>
          ))}

          {overflowOthers.length > 0 && (
            <div className="proj-add-wrap" ref={moreRef}>
              <button
                type="button"
                disabled={busy}
                className={`lead-av-btn lead-av-more${leadAgent ? " is-dim" : ""}`}
                title="更多成员"
                aria-label="更多可选统筹成员"
                aria-expanded={moreOpen}
                onClick={() => setMoreOpen((v) => !v)}
              >
                +{overflowOthers.length}
              </button>
              {moreOpen && (
                <div className={`proj-popover${popUp ? " is-up" : ""}`} style={{ left: "auto", right: 0, width: 296 }}>
                  {overflowOthers.map((a) => {
                    const spec = resolveFormattedAgentRuntime(a, harnesses, agentEfforts?.[a.id]);
                    return (
                    <button
                      key={a.id}
                      type="button"
                      className="proj-pop-item"
                      title={spec.fullText}
                      onClick={() => void handlePick(a.id)}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
                        <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                        <span style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0, flex: 1, textAlign: "left" }}>
                          <span style={{ fontWeight: 500, color: "var(--ink-strong)", whiteSpace: "nowrap" }}>
                            {a.displayName}
                          </span>
                          <span
                            style={{
                              fontSize: 11,
                              color: "var(--ink-3)",
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              minWidth: 0,
                            }}
                          >
                            {spec.shortModelPart}
                          </span>
                        </span>
                        {spec.effortPart && (
                          <span
                            className={`runtime-effort-kbd is-compact${spec.effortSource === "topic" ? " is-overridden" : ""}`}
                            data-effort-tier={spec.effortTier ?? undefined}
                          >
                            {spec.effortPart}
                          </span>
                        )}
                      </span>
                    </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {hasGoalPopover &&
        goalOpen &&
        goalPos &&
        createPortal(
          <div
            ref={goalPopRef}
            className="endless-goal-popover"
            role="dialog"
            aria-label="无穷模式与话题目标"
            style={{ top: goalPos.top, right: goalPos.right, width: goalPos.width }}
          >
            <div className="endless-goal-head">
              <div className="endless-goal-head-title">
                <Target size={14} strokeWidth={2} className="endless-goal-ico" />
                <span>
                  无穷模式
                  {endlessRetrying
                    ? " · 重试中"
                    : endlessRounds > 0
                      ? ` · 第 ${endlessRounds} 轮`
                      : ""}
                </span>
              </div>
              <button
                type="button"
                className="endless-goal-stop-btn"
                disabled={busy || goalSaving}
                onClick={() => void handleToggleEndless(false)}
              >
                关闭无穷
              </button>
            </div>

            <div className="endless-goal-body">
              <div className="endless-goal-label-row">
                <span className="endless-goal-label">本话题唯一目标</span>
                <span
                  className={
                    goalBadge.kind === "human"
                      ? "endless-goal-badge is-human"
                      : goalBadge.kind === "agent"
                        ? "endless-goal-badge is-agent"
                        : "endless-goal-badge is-empty"
                  }
                >
                  {goalBadge.kind === "human" && <Lock size={10.5} strokeWidth={2.2} />}
                  {goalBadge.label}
                </span>
              </div>

              {goalEditing ? (
                <div className="endless-goal-editor">
                  <textarea
                    ref={goalTextareaRef}
                    className="endless-goal-ta"
                    value={goalDraft}
                    disabled={goalSaving}
                    placeholder="写下本话题的终极目标、禁止滑向的红线与检验标准…"
                    onChange={(e) => setGoalDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void handleSaveGoal();
                      }
                    }}
                  />
                  {goalError && <div className="endless-goal-err">{goalError}</div>}
                  <div className="endless-goal-actions">
                    <span className="endless-goal-foot">
                      {goalDraft.trim()
                        ? `保存后锁定为你的口径 · ${isMac ? "⌘↵" : "Ctrl+↵"}`
                        : "留空保存将由统筹重新起草"}
                    </span>
                    <div className="endless-goal-btn-row">
                      <button
                        type="button"
                        className="endless-goal-btn-ghost"
                        disabled={goalSaving}
                        onClick={() => {
                          setGoalEditing(false);
                          setGoalError("");
                        }}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="endless-goal-btn-primary"
                        disabled={goalSaving}
                        onClick={() => void handleSaveGoal()}
                      >
                        {goalSaving ? "保存中…" : "保存目标"}
                      </button>
                    </div>
                  </div>
                </div>
              ) : (
                <>
                  <button
                    type="button"
                    className={`endless-goal-read${!trimmedGoal ? " is-empty" : ""}`}
                    onClick={handleStartEditGoal}
                    title="点击直接修改本话题唯一目标"
                  >
                    {trimmedGoal ? (
                      trimmedGoal
                    ) : (
                      "当前尚未设定目标。开启无穷模式后，统筹 Agent 会在首轮自动起草初稿；你也可以现在点击这里提前写下目标与红线。"
                    )}
                    <span className="endless-goal-read-hint">
                      {trimmedGoal
                        ? "点击正文直接修改 · 保存后锁定为你的口径（Agent 仅只读）"
                        : "点击直接输入，或等待统筹在下一轮起草初稿"}
                    </span>
                  </button>
                  <div className="endless-goal-actions">
                    {goalSavedFlash ? (
                      <span className="endless-goal-saved">
                        <Check size={12} strokeWidth={2.3} />
                        已保存，下轮开头自动注入
                      </span>
                    ) : (
                      <span className="endless-goal-foot">每轮开头自动注入全员 · 每 15 轮换气自检</span>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
