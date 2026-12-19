import { Eye, Lock, RotateCcw, Sparkles } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type Agent, type AgentProfile, type AgentProfilePatch } from "../lib/api";
import {
  AGENT_PROFILE_CAUTIONS_MAX as CAUTIONS_MAX,
  AGENT_PROFILE_MOMENTS_MAX as MOMENTS_MAX,
  AGENT_PROFILE_PERSONALITY_MAX as PERSONALITY_MAX,
  AGENT_PROFILE_STRENGTHS_MAX as STRENGTHS_MAX,
  AGENT_PROFILE_SUMMARY_MAX as SUMMARY_MAX,
  formatAgentProfilePromptPreview,
  hasAgentProfileContent,
  normalizeAgentProfile,
} from "../lib/agentProfile";
import "./AgentProfilePane.css";

export { formatAgentProfilePromptPreview, hasAgentProfileContent, normalizeAgentProfile };

const AUTOSAVE_DELAY_MS = 420;

function formatProfileUpdatedAt(iso?: string): string {
  if (!iso) return "暂无实证沉淀";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "暂无实证沉淀";
  const d = new Date(ts);
  const now = new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return `更新于 今天 ${hh}:${mm}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate();
  if (isYesterday) return `更新于 昨天 ${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `更新于 ${mo}-${da} ${hh}:${mm}`;
}

export interface AgentProfileSaveFeedback {
  saving: boolean;
  notice: string;
  error: string;
}

interface AgentProfilePaneProps {
  agent: Agent;
  onProfileSaved: (updated: Agent) => Promise<void> | void;
  onFeedback?: (fb: AgentProfileSaveFeedback) => void;
}

export function AgentProfilePane({ agent, onProfileSaved, onFeedback }: AgentProfilePaneProps) {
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
    void persistPatch(targetId, patch, "画像已保存");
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
      next ? "已开启自动更新" : "已锁定，主猫不再覆盖",
    );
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
    void persistPatch(agent.id, { clear: true }, "已清空画像");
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

  return (
    <div className="agent-profile-pane">
      <div className="agent-profile-toolbar">
        <span className="agent-profile-meta">{formatProfileUpdatedAt(updatedAt)}</span>
        <div className="agent-profile-actions">
          {filled && (
            <>
              <button
                type="button"
                className={`agent-profile-pill${previewOpen ? " is-active" : ""}`}
                title="查看协作提示词里实际注入的内容"
                onClick={() => setPreviewOpen((v) => !v)}
              >
                <Eye size={12} />
                <span>{previewOpen ? "收起预览" : "注入预览"}</span>
              </button>
              <button
                type="button"
                className={`agent-profile-pill${confirmClear ? " is-danger" : ""}`}
                title={confirmClear ? "再次点击确认清空画像内容" : "清空画像内容"}
                onClick={handleClearClick}
              >
                <RotateCcw size={11.5} />
                <span>{confirmClear ? "确认清空" : "清空"}</span>
              </button>
            </>
          )}
          <button
            type="button"
            className={`agent-profile-pill${autoUpdate ? "" : " is-locked"}`}
            title={
              autoUpdate
                ? "已开启：主猫会在协作后自动提炼更新，点击锁定"
                : "已锁定：仅你可修改，点击恢复自动更新"
            }
            onClick={handleToggleAutoUpdate}
          >
            {autoUpdate ? <Sparkles size={12} /> : <Lock size={12} />}
            <span>{autoUpdate ? "自动更新" : "已锁定"}</span>
          </button>
        </div>
      </div>

      {showEditor ? (
        <div className="inset-group">
          <div className="agent-profile-field">
            <div className="agent-profile-field-head">
              <label htmlFor={`prof-sum-${agent.id}`} className="agent-profile-label">
                一句话分工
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
              placeholder="例：前端交互原型与全栈快速落地主力"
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
                擅长方向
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
              placeholder="记录真实协作里最稳的强项，供队友交接或拆分任务时参考"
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
                短板与避坑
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
              placeholder="容易踩什么坑、什么活更适合交给别的成员"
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
                性格与口吻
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
              placeholder="这只猫的性格底色、说话风格与称呼习惯（仅注入给它自己）"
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
                相处片段与共同梗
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
              placeholder="保留 2–3 条带原话体温的真实相处片段或共同梗，每行一条（仅注入给它自己）"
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
            <div className="agent-profile-empty-title">还没有 {agent.displayName} 的协作画像</div>
            <div className="agent-profile-empty-desc">
              保持留空，不做猜测。等一起协作几次后，主猫会自动提炼它的擅长方向与避坑提醒；你也可以现在先写下分工预期。
            </div>
            <button
              type="button"
              className="agent-profile-empty-btn"
              onClick={() => {
                setEditingEmpty(true);
                window.requestAnimationFrame(() => summaryInputRef.current?.focus());
              }}
            >
              手动填写几句
            </button>
          </div>
        </div>
      )}

      {previewOpen && filled && (
        <div className="inset-group agent-profile-preview-card">
          <div className="agent-profile-preview-label">协作提示词实际注入片段</div>
          <pre className="agent-profile-preview-code">
            {formatAgentProfilePromptPreview(agent, currentProfile)}
          </pre>
        </div>
      )}

      {sources.length > 0 && (
        <div className="agent-profile-sources">依据话题：{sources.join(" · ")}</div>
      )}
    </div>
  );
}
