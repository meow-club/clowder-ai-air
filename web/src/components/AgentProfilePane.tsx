import { WorkingIndicator, RefreshSpinner } from "./WorkingIndicator";
import { AlertCircle, Eye, Pencil, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  api,
  type Agent,
  type AgentProfile,
  type AgentProfilePatch,
  type CompanionSnapshot,
} from "../lib/api";
import { useI18n, tr } from "../lib/i18n";
import {
  AGENT_PROFILE_CAUTIONS_MAX as CAUTIONS_MAX,
  AGENT_PROFILE_MOMENTS_MAX as MOMENTS_MAX,
  AGENT_PROFILE_PERSONALITY_MAX as PERSONALITY_MAX,
  AGENT_PROFILE_STRENGTHS_MAX as STRENGTHS_MAX,
  AGENT_PROFILE_SUMMARY_MAX as SUMMARY_MAX,
  formatAgentProfilePromptPreview,
  formatAgentProfileUpdatedAt,
  formatCompanionCadence,
  formatCompanionLastOrganized,
  hasAgentProfileContent,
  normalizeAgentProfile,
  resolveCompanionMainAgentName,
} from "../lib/agentProfile";
import "./AgentProfilePane.css";

export { formatAgentProfilePromptPreview, hasAgentProfileContent, normalizeAgentProfile };

const AUTOSAVE_DELAY_MS = 420;

export interface AgentProfileSaveFeedback {
  saving: boolean;
  notice: string;
  error: string;
}

interface AgentProfilePaneProps {
  agent: Agent;
  agents?: Agent[];
  companion?: CompanionSnapshot | null;
  onProfileSaved: (updated: Agent) => Promise<void> | void;
  onFeedback?: (fb: AgentProfileSaveFeedback) => void;
  onOrganizeNow?: () => Promise<void> | void;
  onEnableAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
}

export function AgentProfilePane({
  agent,
  agents,
  companion,
  onProfileSaved,
  onFeedback,
  onOrganizeNow,
  onEnableAutoOrganize,
  onOpenCompanionSettings,
}: AgentProfilePaneProps) {
  const { L, resolvedLocale } = useI18n();
  const initial = normalizeAgentProfile(agent.profile);
  const [summary, setSummary] = useState(initial.summary);
  const [strengths, setStrengths] = useState(initial.strengths);
  const [cautions, setCautions] = useState(initial.cautions);
  const [personality, setPersonality] = useState(initial.personality);
  const [moments, setMoments] = useState(initial.moments);
  const [autoUpdate, setAutoUpdate] = useState(initial.autoUpdate);
  const [sources, setSources] = useState<string[]>(initial.sources);
  const [updatedAt, setUpdatedAt] = useState(initial.updatedAt ?? "");
  const [editingEmpty, setEditingEmpty] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [triggeringOrganize, setTriggeringOrganize] = useState(false);
  const [enablingAuto, setEnablingAuto] = useState(false);
  const pendingOrganizeRef = useRef<{ beforeAt: string; agentId: string } | null>(null);
  const prevOrganizingRef = useRef(Boolean(companion?.organizing));

  const summaryInputRef = useRef<HTMLInputElement | null>(null);
  const strengthsRef = useRef<HTMLTextAreaElement | null>(null);
  const cautionsRef = useRef<HTMLTextAreaElement | null>(null);
  const personalityRef = useRef<HTMLTextAreaElement | null>(null);
  const momentsRef = useRef<HTMLTextAreaElement | null>(null);

  const mountedRef = useRef(true);
  const isComposingRef = useRef(false);
  const activeAgentIdRef = useRef(agent.id);
  const saveTimerRef = useRef<number | null>(null);
  const clearTimerRef = useRef<number | null>(null);
  const savedTextRef = useRef({
    agentId: agent.id,
    summary: initial.summary,
    strengths: initial.strengths,
    cautions: initial.cautions,
    personality: initial.personality,
    moments: initial.moments,
  });
  const latestTextRef = useRef({
    agentId: agent.id,
    summary: initial.summary,
    strengths: initial.strengths,
    cautions: initial.cautions,
    personality: initial.personality,
    moments: initial.moments,
  });

  const onProfileSavedRef = useRef(onProfileSaved);
  onProfileSavedRef.current = onProfileSaved;
  const onFeedbackRef = useRef(onFeedback);
  onFeedbackRef.current = onFeedback;

  const cancelSaveTimer = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const persistPatch = useCallback(
    async (targetId: string, patch: AgentProfilePatch, successNotice: string) => {
      if (mountedRef.current && activeAgentIdRef.current === targetId) {
        onFeedbackRef.current?.({ saving: true, notice: "", error: "" });
      }
      try {
        const updated = await api.updateAgentProfile(targetId, patch);
        const norm = normalizeAgentProfile(updated.profile);
        if (savedTextRef.current.agentId === targetId) {
          savedTextRef.current = {
            agentId: targetId,
            summary: norm.summary,
            strengths: norm.strengths,
            cautions: norm.cautions,
            personality: norm.personality,
            moments: norm.moments,
          };
        }
        await onProfileSavedRef.current(updated);
        if (mountedRef.current && activeAgentIdRef.current === targetId) {
          setAutoUpdate(norm.autoUpdate);
          setSources(norm.sources);
          setUpdatedAt(norm.updatedAt ?? "");
          if (patch.clear) {
            setSummary("");
            setStrengths("");
            setCautions("");
            setPersonality("");
            setMoments("");
            setEditingEmpty(false);
            setPreviewOpen(false);
            latestTextRef.current = {
              agentId: targetId,
              summary: "",
              strengths: "",
              cautions: "",
              personality: "",
              moments: "",
            };
          }
          onFeedbackRef.current?.({ saving: false, notice: successNotice, error: "" });
        }
      } catch (e) {
        if (mountedRef.current && activeAgentIdRef.current === targetId) {
          onFeedbackRef.current?.({
            saving: false,
            notice: "",
            error: e instanceof Error ? e.message : String(e),
          });
        }
      }
    },
    [],
  );

  const flushTextChanges = useCallback(() => {
    cancelSaveTimer();
    const cur = latestTextRef.current;
    const saved = savedTextRef.current;
    if (cur.agentId !== saved.agentId) return;
    if (
      cur.summary === saved.summary &&
      cur.strengths === saved.strengths &&
      cur.cautions === saved.cautions &&
      cur.personality === saved.personality &&
      cur.moments === saved.moments
    ) {
      return;
    }
    const targetId = cur.agentId;
    const patch: AgentProfilePatch = {
      summary: cur.summary,
      strengths: cur.strengths,
      cautions: cur.cautions,
      personality: cur.personality,
      moments: cur.moments,
    };
    savedTextRef.current = { ...cur };
    void persistPatch(targetId, patch, tr("画像已保存", "Profile saved"));
  }, [cancelSaveTimer, persistPatch]);

  // Sync local state when switching agent or receiving fresh server updates.
  const serverSig = JSON.stringify(normalizeAgentProfile(agent.profile));
  const syncedSigRef = useRef(`${agent.id}|${serverSig}`);

  useEffect(() => {
    const switching = activeAgentIdRef.current !== agent.id;
    if (switching) {
      flushTextChanges();
      activeAgentIdRef.current = agent.id;
      setEditingEmpty(false);
      setPreviewOpen(false);
      setConfirmClear(false);
    }
    const nextSig = `${agent.id}|${serverSig}`;
    if (!switching && nextSig === syncedSigRef.current) return;
    syncedSigRef.current = nextSig;

    const norm = normalizeAgentProfile(agent.profile);
    savedTextRef.current = {
      agentId: agent.id,
      summary: norm.summary,
      strengths: norm.strengths,
      cautions: norm.cautions,
      personality: norm.personality,
      moments: norm.moments,
    };
    latestTextRef.current = { ...savedTextRef.current };
    setSummary(norm.summary);
    setStrengths(norm.strengths);
    setCautions(norm.cautions);
    setPersonality(norm.personality);
    setMoments(norm.moments);
    setAutoUpdate(norm.autoUpdate);
    setSources(norm.sources);
    setUpdatedAt(norm.updatedAt ?? "");
  }, [agent.id, agent.profile, serverSig, flushTextChanges]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      flushTextChanges();
      mountedRef.current = false;
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
    };
  }, [flushTextChanges]);

  const resizeTextarea = (el: HTMLTextAreaElement | null) => {
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.max(24, el.scrollHeight)}px`;
  };

  useLayoutEffect(() => {
    resizeTextarea(strengthsRef.current);
    resizeTextarea(cautionsRef.current);
    resizeTextarea(personalityRef.current);
    resizeTextarea(momentsRef.current);
  }, [strengths, cautions, personality, moments, editingEmpty, agent.id]);

  const scheduleTextSave = (
    nextSummary: string,
    nextStrengths: string,
    nextCautions: string,
    nextPersonality: string,
    nextMoments: string,
  ) => {
    latestTextRef.current = {
      agentId: agent.id,
      summary: nextSummary,
      strengths: nextStrengths,
      cautions: nextCautions,
      personality: nextPersonality,
      moments: nextMoments,
    };
    cancelSaveTimer();
    if (isComposingRef.current) return;
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      flushTextChanges();
    }, AUTOSAVE_DELAY_MS);
  };

  const handleToggleAutoUpdate = () => {
    flushTextChanges();
    const next = !autoUpdate;
    setAutoUpdate(next);
    void persistPatch(
      agent.id,
      { autoUpdate: next },
      next
        ? L("已开启自动更新", "Auto-update enabled")
        : L("已锁定，主猫不再覆盖", "Locked — Main Cat won't overwrite"),
    );
  };

  const handleOrganizeNow = async () => {
    if (!onOrganizeNow || organizing || triggeringOrganize) return;
    setTriggeringOrganize(true);
    pendingOrganizeRef.current = {
      beforeAt: companion?.config.lastOrganizedAt ?? "",
      agentId: agent.id,
    };
    onFeedbackRef.current?.({ saving: false, notice: "", error: "" });
    try {
      await onOrganizeNow();
    } catch (e) {
      pendingOrganizeRef.current = null;
      if (mountedRef.current) {
        onFeedbackRef.current?.({
          saving: false,
          notice: "",
          error: e instanceof Error ? e.message : String(e),
        });
      }
    } finally {
      if (mountedRef.current) setTriggeringOrganize(false);
    }
  };

  const handleEnableAutoOrganize = async () => {
    if (!onEnableAutoOrganize || enablingAuto) return;
    setEnablingAuto(true);
    try {
      await onEnableAutoOrganize();
      if (mountedRef.current) {
        onFeedbackRef.current?.({
          saving: false,
          notice: L("已开启主猫自动整理", "Auto-organize enabled"),
          error: "",
        });
      }
    } catch (e) {
      if (mountedRef.current) {
        onFeedbackRef.current?.({
          saving: false,
          notice: "",
          error: e instanceof Error ? e.message : String(e),
        });
      }
    } finally {
      if (mountedRef.current) setEnablingAuto(false);
    }
  };

  const handleClearClick = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => setConfirmClear(false), 2600);
      return;
    }
    if (clearTimerRef.current !== null) {
      window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = null;
    }
    setConfirmClear(false);
    cancelSaveTimer();
    void persistPatch(agent.id, { clear: true }, L("已清空画像", "Profile cleared"));
  };

  const currentProfile: AgentProfile = {
    summary,
    strengths,
    cautions,
    personality,
    moments,
    autoUpdate,
    sources,
    updatedAt,
  };
  const filled = hasAgentProfileContent(currentProfile);
  const showEditor = filled || editingEmpty;

  const organizing = Boolean(companion?.organizing);
  const globalAutoOrganize = companion ? companion.config.autoOrganize : true;
  const lastOrganizedAt = companion?.config.lastOrganizedAt ?? "";
  const lastOrganizeSummary = companion?.config.lastOrganizeSummary?.trim() ?? "";
  const lastOrganizeError = companion?.config.lastOrganizeError?.trim() ?? "";
  const mainCatName = resolveCompanionMainAgentName(
    agents ?? [],
    companion?.config.mainAgentId,
    resolvedLocale,
  );
  const cadenceLabel = formatCompanionCadence(companion?.config.intervalHours, resolvedLocale);
  const lastOrgLabel = formatCompanionLastOrganized(
    companion?.config.lastOrganizedAt,
    resolvedLocale,
  );
  const organizeDisabled = organizing || triggeringOrganize;

  useEffect(() => {
    const wasOrganizing = prevOrganizingRef.current;
    prevOrganizingRef.current = organizing;
    if (!wasOrganizing || organizing || !pendingOrganizeRef.current) return;
    const pending = pendingOrganizeRef.current;
    pendingOrganizeRef.current = null;
    if (lastOrganizeError) return;
    if (lastOrganizedAt === pending.beforeAt && !lastOrganizeSummary) {
      onFeedbackRef.current?.({
        saving: false,
        notice: L("暂无可整理的对话记录", "No conversations to organize yet"),
        error: "",
      });
      return;
    }
    if (!filled && pending.agentId === agent.id) {
      onFeedbackRef.current?.({
        saving: false,
        notice: L(
          `整理完成，暂无 ${agent.displayName} 的协作实证`,
          `Organize finished — no evidence for ${agent.displayName} yet`,
        ),
        error: "",
      });
      return;
    }
    onFeedbackRef.current?.({
      saving: false,
      notice: L("整理完成", "Organize finished"),
      error: "",
    });
  }, [
    organizing,
    lastOrganizedAt,
    lastOrganizeError,
    lastOrganizeSummary,
    filled,
    agent.id,
    agent.displayName,
    L,
  ]);

  let syncNotice: React.ReactNode = null;
  if (autoUpdate) {
    if (organizing) {
      syncNotice = (
        <div className="agent-profile-notice is-busy">
          <span className="agent-profile-notice-text">
            <WorkingIndicator tone="inherit" size={12} />
            <span>
              {L(
                `${mainCatName} 正在扫描近期跨话题对话并提炼画像…`,
                `${mainCatName} is scanning recent conversations…`,
              )}
            </span>
          </span>
        </div>
      );
    } else if (lastOrganizeError) {
      syncNotice = (
        <div className="agent-profile-notice is-error">
          <span className="agent-profile-notice-text">
            <AlertCircle size={12.5} />
            <span>
              {L(
                `上次整理失败：${lastOrganizeError}`,
                `Last organize failed: ${lastOrganizeError}`,
              )}
            </span>
          </span>
          {onOrganizeNow && (
            <button
              type="button"
              className="agent-profile-notice-action"
              disabled={organizeDisabled}
              onClick={() => void handleOrganizeNow()}
            >
              {L("重试", "Retry")}
            </button>
          )}
        </div>
      );
    } else if (!globalAutoOrganize) {
      syncNotice = (
        <div className="agent-profile-notice is-warn">
          <span className="agent-profile-notice-text">
            <AlertCircle size={12.5} />
            <span>
              {L(
                "主猫自动整理已暂停，不会定期提炼",
                "Background auto-organize is paused",
              )}
            </span>
          </span>
          {onEnableAutoOrganize && (
            <button
              type="button"
              className="agent-profile-notice-action"
              disabled={enablingAuto}
              onClick={() => void handleEnableAutoOrganize()}
            >
              {L("开启自动整理", "Turn on")}
            </button>
          )}
        </div>
      );
    } else if (lastOrganizeSummary) {
      syncNotice = (
        <div className="agent-profile-notice">
          <span className="agent-profile-sync-summary">
            {lastOrganizeSummary}
          </span>
        </div>
      );
    }
  }

  return (
    <div className="agent-profile-pane">
      <div className="inset-group">
        <div className="agent-profile-sync-card">
          <div className="agent-profile-sync-row">
            <div className="agent-profile-sync-left">
              <div className="agent-profile-sync-title">
                {L("允许主猫自动更新", "Allow Main Cat auto-updates")}
              </div>
              <div className="agent-profile-sync-sub">
                {autoUpdate ? (
                  <span>
                    {companion ? (
                      <>
                        {`${mainCatName} · ${cadenceLabel} · `}
                        <span style={{ whiteSpace: "nowrap" }}>{lastOrgLabel}</span>
                      </>
                    ) : (
                      L("由主猫定期从跨话题对话提炼", "Distilled periodically by Main Cat")
                    )}
                  </span>
                ) : (
                  <span>
                    {L("已锁定 · 仅手动维护", "Locked · manual edits only")}
                  </span>
                )}
                {onOpenCompanionSettings && (
                  <button
                    type="button"
                    className="agent-profile-inline-link"
                    onClick={onOpenCompanionSettings}
                  >
                    {autoUpdate
                      ? L("整理设置 →", "Settings →")
                      : L("主猫设置 →", "Main Cat →")}
                  </button>
                )}
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoUpdate}
              aria-label={L("允许主猫自动更新", "Allow Main Cat auto-updates")}
              className={`toggle-switch${autoUpdate ? " is-on" : ""}`}
              onClick={handleToggleAutoUpdate}
            />
          </div>
          {syncNotice}
        </div>
      </div>

      {showEditor && (
        <div className="agent-profile-toolbar">
          <span className="agent-profile-meta">
            {filled
              ? formatAgentProfileUpdatedAt(updatedAt, resolvedLocale)
              : L("手动编辑中（失焦自动保存）", "Editing (auto-saves on blur)")}
          </span>
          <div className="agent-profile-actions">
            {autoUpdate && onOrganizeNow && (
              <button
                type="button"
                className="agent-profile-pill"
                disabled={organizeDisabled}
                title={L("立刻触发一次主猫整理", "Run a Main Cat organize pass now")}
                onClick={() => void handleOrganizeNow()}
              >
                <RefreshSpinner active={organizing} size={11.5} />
                <span>
                  {organizing ? L("整理中…", "Organizing…") : L("立即整理", "Organize now")}
                </span>
              </button>
            )}
            {filled && (
              <>
                <button
                  type="button"
                  className={`agent-profile-pill${previewOpen ? " is-active" : ""}`}
                  title={L("查看协作提示词里实际注入的内容", "Preview the exact snippet injected into collaboration prompts")}
                  onClick={() => setPreviewOpen((v) => !v)}
                >
                  <Eye size={12} />
                  <span>{previewOpen ? L("收起预览", "Hide preview") : L("注入预览", "Prompt preview")}</span>
                </button>
                <button
                  type="button"
                  className={`agent-profile-pill${confirmClear ? " is-danger" : ""}`}
                  title={confirmClear ? L("再次点击确认清空画像内容", "Click again to confirm clearing profile") : L("清空画像内容", "Clear profile")}
                  onClick={handleClearClick}
                >
                  <RotateCcw size={11.5} />
                  <span>{confirmClear ? L("确认清空", "Confirm clear") : L("清空", "Clear")}</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {showEditor ? (
        <div className="inset-group">
          <div className="agent-profile-field">
            <div className="agent-profile-field-head">
              <label htmlFor={`prof-sum-${agent.id}`} className="agent-profile-label">
                {L("一句话分工", "Role summary")}
              </label>
              <span className="agent-profile-count">
                {Array.from(summary).length}/{SUMMARY_MAX}
              </span>
            </div>
            <input
              ref={summaryInputRef}
              id={`prof-sum-${agent.id}`}
              type="text"
              className="agent-profile-input"
              maxLength={SUMMARY_MAX}
              value={summary}
              placeholder={L("例：前端交互原型与全栈快速落地主力", "e.g., UI prototyping and rapid full-stack delivery")}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                const val = e.currentTarget.value;
                setSummary(val);
                scheduleTextSave(val, strengths, cautions, personality, moments);
              }}
              onChange={(e) => {
                const val = e.target.value;
                setSummary(val);
                scheduleTextSave(val, strengths, cautions, personality, moments);
              }}
              onBlur={() => flushTextChanges()}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !isComposingRef.current) {
                  e.currentTarget.blur();
                }
              }}
            />
          </div>

          <div className="inset-div" />

          <div className="agent-profile-field">
            <div className="agent-profile-field-head">
              <label htmlFor={`prof-str-${agent.id}`} className="agent-profile-label">
                {L("擅长方向", "Strengths")}
              </label>
              <span className="agent-profile-count">
                {Array.from(strengths).length}/{STRENGTHS_MAX}
              </span>
            </div>
            <textarea
              ref={strengthsRef}
              id={`prof-str-${agent.id}`}
              className="agent-profile-textarea"
              maxLength={STRENGTHS_MAX}
              rows={2}
              value={strengths}
              placeholder={L(
                "记录真实协作里最稳的强项，供队友交接或拆分任务时参考",
                "Note proven strengths from real work so teammates can hand off or divide tasks effectively",
              )}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                const val = e.currentTarget.value;
                setStrengths(val);
                scheduleTextSave(summary, val, cautions, personality, moments);
              }}
              onChange={(e) => {
                const val = e.target.value;
                setStrengths(val);
                scheduleTextSave(summary, val, cautions, personality, moments);
              }}
              onBlur={() => flushTextChanges()}
            />
          </div>

          <div className="inset-div" />

          <div className="agent-profile-field">
            <div className="agent-profile-field-head">
              <label htmlFor={`prof-cau-${agent.id}`} className="agent-profile-label">
                {L("短板与避坑", "Cautions")}
              </label>
              <span className="agent-profile-count">
                {Array.from(cautions).length}/{CAUTIONS_MAX}
              </span>
            </div>
            <textarea
              ref={cautionsRef}
              id={`prof-cau-${agent.id}`}
              className="agent-profile-textarea"
              maxLength={CAUTIONS_MAX}
              rows={2}
              value={cautions}
              placeholder={L(
                "容易踩什么坑、什么活更适合交给别的成员",
                "Common pitfalls or tasks better handled by another member",
              )}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                const val = e.currentTarget.value;
                setCautions(val);
                scheduleTextSave(summary, strengths, val, personality, moments);
              }}
              onChange={(e) => {
                const val = e.target.value;
                setCautions(val);
                scheduleTextSave(summary, strengths, val, personality, moments);
              }}
              onBlur={() => flushTextChanges()}
            />
          </div>

          <div className="inset-div" />

          <div className="agent-profile-field">
            <div className="agent-profile-field-head">
              <label htmlFor={`prof-per-${agent.id}`} className="agent-profile-label">
                {L("性格与口吻", "Personality & voice")}
              </label>
              <span className="agent-profile-count">
                {Array.from(personality).length}/{PERSONALITY_MAX}
              </span>
            </div>
            <textarea
              ref={personalityRef}
              id={`prof-per-${agent.id}`}
              className="agent-profile-textarea"
              maxLength={PERSONALITY_MAX}
              rows={2}
              value={personality}
              placeholder={L(
                "这只猫的性格底色、说话风格与称呼习惯（仅注入给它自己）",
                "This member's personality, tone, and how it addresses you (injected only for itself)",
              )}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                const val = e.currentTarget.value;
                setPersonality(val);
                scheduleTextSave(summary, strengths, cautions, val, moments);
              }}
              onChange={(e) => {
                const val = e.target.value;
                setPersonality(val);
                scheduleTextSave(summary, strengths, cautions, val, moments);
              }}
              onBlur={() => flushTextChanges()}
            />
          </div>

          <div className="inset-div" />

          <div className="agent-profile-field">
            <div className="agent-profile-field-head">
              <label htmlFor={`prof-mom-${agent.id}`} className="agent-profile-label">
                {L("相处片段与共同梗", "Shared moments & inside jokes")}
              </label>
              <span className="agent-profile-count">
                {Array.from(moments).length}/{MOMENTS_MAX}
              </span>
            </div>
            <textarea
              ref={momentsRef}
              id={`prof-mom-${agent.id}`}
              className="agent-profile-textarea"
              maxLength={MOMENTS_MAX}
              rows={2}
              value={moments}
              placeholder={L(
                "保留 2–3 条带原话体温的真实相处片段或共同梗，每行一条（仅注入给它自己）",
                "Keep 2–3 real shared moments or inside jokes, one per line (injected only for itself)",
              )}
              onCompositionStart={() => {
                isComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                isComposingRef.current = false;
                const val = e.currentTarget.value;
                setMoments(val);
                scheduleTextSave(summary, strengths, cautions, personality, val);
              }}
              onChange={(e) => {
                const val = e.target.value;
                setMoments(val);
                scheduleTextSave(summary, strengths, cautions, personality, val);
              }}
              onBlur={() => flushTextChanges()}
            />
          </div>
        </div>
      ) : (
        <div className="inset-group">
          <div className="agent-profile-empty">
            <div className="agent-profile-empty-title">
              {L(`还没有 ${agent.displayName} 的协作画像`, `No collaboration profile for ${agent.displayName} yet`)}
            </div>
            <div className="agent-profile-empty-desc">
              {autoUpdate
                ? L(
                    "保持留空，不做猜测。主猫整理跨话题对话时会自动提炼；也可以现在立刻整理一次，或先手动写下分工预期。",
                    "Left blank instead of guessing. Main Cat distills it while organizing conversations — or organize once now, or write expectations manually.",
                  )
                : L(
                    "你可以手动写下它的分工预期、擅长方向与注意事项。",
                    "Write its expected role, strengths, and cautions manually.",
                  )}
            </div>
            <div className="agent-profile-empty-actions">
              {autoUpdate && onOrganizeNow && (
                <button
                  type="button"
                  className="agent-profile-empty-btn-primary"
                  disabled={organizeDisabled}
                  onClick={() => void handleOrganizeNow()}
                >
                  <RefreshSpinner active={organizing} size={12} />
                  <span>
                    {organizing
                      ? L("正在整理…", "Organizing…")
                      : L("立即整理一次", "Organize now")}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="agent-profile-empty-btn"
                onClick={() => {
                  setEditingEmpty(true);
                  window.requestAnimationFrame(() => summaryInputRef.current?.focus());
                }}
              >
                <Pencil size={12} />
                <span>{L("手动填写", "Write notes")}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {previewOpen && filled && (
        <div className="inset-group agent-profile-preview-card">
          <div className="agent-profile-preview-label">
            {L("协作提示词实际注入片段", "Injected collaboration prompt snippet")}
          </div>
          <pre className="agent-profile-preview-code">
            {formatAgentProfilePromptPreview(agent, currentProfile)}
          </pre>
        </div>
      )}

      {sources.length > 0 && (
        <div className="agent-profile-sources">
          {L(`依据话题：${sources.join(" · ")}`, `Based on topics: ${sources.join(" · ")}`)}
        </div>
      )}
    </div>
  );
}
