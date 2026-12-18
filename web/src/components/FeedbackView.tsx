import {
  AlertCircle,
  Bug,
  Check,
  Copy,
  ExternalLink,
  Github,
  Globe,
  Lightbulb,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Sparkles,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, isAgentReady, type Agent } from "../lib/api";
import { openExternalLink } from "../lib/externalLink";
import {
  appendAdoptedAnalysis,
  buildAnalysisInstruction,
  buildAnalysisTopicTitle,
  buildFeedbackMarkdown,
  buildPrefilledIssueURL,
  feedbackOSLabel,
  feedbackTypeLabel,
  feedbackVersionLabel,
  FEEDBACK_TYPE_OPTIONS,
  findLatestCompleteAgentReply,
  loadFeedbackDraft,
  redactFeedbackText,
  saveFeedbackDraft,
  validateFeedbackInput,
  type FeedbackDraft,
  type FeedbackRecord,
  type FeedbackStatus,
  type FeedbackType,
} from "../lib/feedback.ts";
import { writeTextToClipboard } from "../lib/messageCopy";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import "./FeedbackView.css";

interface FeedbackViewProps {
  agents: Agent[];
  onOpenTopic: (topicId: string) => void;
  onOpenMemberSettings: () => void;
  onCreateAnalysisTopic: (input: {
    agentId: string;
    title: string;
    prompt: string;
  }) => Promise<{ id: string; title: string }>;
}

interface FallbackResult {
  openOk: boolean;
  copyOk: boolean;
  bodyIncluded: boolean;
  url: string;
  markdown: string;
}

function ResultLine({
  ok,
  text,
  children,
}: {
  ok: boolean;
  text: string;
  children?: ReactNode;
}) {
  return (
    <div className="feedback-result-line">
      {ok ? (
        <Check size={14} className="feedback-ok" aria-hidden="true" />
      ) : (
        <AlertCircle size={14} className="feedback-danger" aria-hidden="true" />
      )}
      <span>{text}</span>
      {children}
    </div>
  );
}

const TYPE_TONE_CLASS: Record<FeedbackType, string> = {
  bug: "is-tone-bug",
  feature: "is-tone-feature",
  ux: "is-tone-ux",
};

function formatRecordTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function errText(e: unknown, fallback: string): string {
  return e instanceof Error && e.message ? e.message : fallback;
}

export function FeedbackView({
  agents,
  onOpenTopic,
  onOpenMemberSettings,
  onCreateAnalysisTopic,
}: FeedbackViewProps) {
  const [draft, setDraft] = useState<FeedbackDraft>(() => loadFeedbackDraft());
  const [status, setStatus] = useState<FeedbackStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState("");
  const [records, setRecords] = useState<FeedbackRecord[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [busy, setBusy] = useState<"" | "submit" | "fallback" | "analysis" | "adopt">("");
  const [error, setError] = useState("");
  const [analysisError, setAnalysisError] = useState("");
  const [recordError, setRecordError] = useState("");
  const [notice, setNotice] = useState("");
  const [submitSuccess, setSubmitSuccess] = useState<{
    record: FeedbackRecord;
    historySaved: boolean;
  } | null>(null);
  const [fallbackResult, setFallbackResult] = useState<FallbackResult | null>(null);
  const [submitFailed, setSubmitFailed] = useState(false);
  const [copiedLogin, setCopiedLogin] = useState(false);
  const busyRef = useRef(false);
  const statusPromiseRef = useRef<Promise<FeedbackStatus | null> | null>(null);

  useEffect(() => {
    saveFeedbackDraft(draft);
  }, [draft]);

  const refreshStatus = useCallback(async () => {
    setStatusLoading(true);
    setStatusError("");
    const task = (async (): Promise<FeedbackStatus | null> => {
      try {
        const next = await api.getFeedbackStatus();
        setStatus(next);
        if (Array.isArray(next.records)) setRecords(next.records);
        return next;
      } catch (e) {
        setStatus(null);
        setStatusError(errText(e, "检测 gh 状态失败"));
        return null;
      } finally {
        setStatusLoading(false);
      }
    })();
    statusPromiseRef.current = task;
    return task;
  }, []);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const ghReady = Boolean(status?.ghInstalled && status?.ghLoggedIn && !statusError);
  const version = status?.version?.trim() || "";
  const osName = status?.os?.trim() || "";
  const hasVersion = Boolean(version);
  const hasOS = Boolean(osName);
  const inputLocked = busy === "submit" || busy === "fallback" || busy === "analysis";
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const selectedAgent = useMemo(
    () => readyAgents.find((a) => a.id === selectedAgentId) ?? readyAgents[0] ?? null,
    [readyAgents, selectedAgentId],
  );

  const patchDraft = useCallback((patch: Partial<FeedbackDraft>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setError("");
    setAnalysisError("");
    setNotice("");
    setSubmitSuccess(null);
    setFallbackResult(null);
    setSubmitFailed(false);
  }, []);

  const copyLoginCommand = useCallback(async () => {
    setSubmitFailed(false);
    if (!(await writeTextToClipboard("gh auth login"))) {
      setCopiedLogin(false);
      setError("未能复制登录命令，请手动运行 gh auth login");
      return;
    }
    setError("");
    setCopiedLogin(true);
  }, []);

  const openRecord = useCallback(async (rec: FeedbackRecord) => {
    setRecordError("");
    if (!(await openExternalLink(rec.url).catch(() => false))) {
      setRecordError(`未能打开 #${rec.number}，请重试或检查系统默认浏览器。`);
    }
  }, []);

  const submitDirect = useCallback(async () => {
    if (busyRef.current) return;
    const invalid = validateFeedbackInput(draft);
    if (invalid) {
      setError(invalid);
      return;
    }
    busyRef.current = true;
    setBusy("submit");
    setError("");
    setSubmitFailed(false);
    setSubmitSuccess(null);
    try {
      const res = await api.submitFeedback({
        type: draft.type,
        title: draft.title,
        description: draft.description,
        includeVersion: draft.includeVersion,
        includeOS: draft.includeOS,
        analysisTopicId: draft.analysisTopicId || undefined,
        analysisTopicTitle: draft.analysisTopicTitle || undefined,
      });
      if (res.historySaved) setRecords((prev) => [res.record, ...prev].slice(0, 50));
      setSubmitSuccess({ record: res.record, historySaved: res.historySaved });
      const nextDraft: FeedbackDraft = {
        ...draft,
        title: "",
        description: "",
        analysisTopicId: "",
        analysisTopicTitle: "",
        adoptedMessageId: "",
      };
      setDraft(nextDraft);
      saveFeedbackDraft(nextDraft);
    } catch (e) {
      setError(errText(e, "提交失败，请重试"));
      setSubmitFailed(true);
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [draft]);

  const submitBrowser = useCallback(async () => {
    if (busyRef.current) return;
    const invalid = validateFeedbackInput(draft);
    if (invalid) {
      setError(invalid);
      return;
    }
    busyRef.current = true;
    setBusy("fallback");
    setError("");
    setSubmitFailed(false);
    try {
      const markdown = buildFeedbackMarkdown({
        type: draft.type,
        title: draft.title,
        description: draft.description,
        includeVersion: hasVersion && draft.includeVersion,
        includeOS: hasOS && draft.includeOS,
        version,
        os: osName,
      });
      const { url, bodyIncluded } = buildPrefilledIssueURL(draft.title, markdown);
      // Queue clipboard first while the click still has focus, then open the URL.
      const copyPromise = writeTextToClipboard(markdown);
      const openPromise = openExternalLink(url).catch(() => false);
      const [copyOk, openOk] = await Promise.all([copyPromise, openPromise]);
      setFallbackResult({ openOk, copyOk, bodyIncluded, url, markdown });
    } catch (e) {
      setError(errText(e, "无法打开浏览器或复制 Markdown，请重试"));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [draft, hasOS, hasVersion, osName, version]);

  const startAnalysis = useCallback(async () => {
    if (busyRef.current || !selectedAgent) return;
    const invalid = validateFeedbackInput(draft);
    if (invalid) {
      setError(invalid);
      return;
    }
    busyRef.current = true;
    setBusy("analysis");
    setError("");
    setAnalysisError("");
    setNotice("");
    setSubmitFailed(false);
    let created: { id: string; title: string };
    try {
      let activeStatus = status;
      if (statusLoading && statusPromiseRef.current) {
        activeStatus = await statusPromiseRef.current;
      }
      const activeVersion = activeStatus?.version?.trim() || "";
      const activeOS = activeStatus?.os?.trim() || "";
      let logSummary = "";
      try {
        logSummary = (await api.getFeedbackLogSummary()).logSummary || "";
      } catch {
        // Log tail is optional analysis context.
      }
      created = await onCreateAnalysisTopic({
        agentId: selectedAgent.id,
        title: buildAnalysisTopicTitle(draft.title),
        prompt: buildAnalysisInstruction({
          type: draft.type,
          title: draft.title,
          description: draft.description,
          includeVersion: Boolean(activeVersion) && draft.includeVersion,
          includeOS: Boolean(activeOS) && draft.includeOS,
          version: activeVersion,
          os: activeOS,
          logSummary,
        }),
      });
      const nextDraft: FeedbackDraft = {
        ...draft,
        analysisTopicId: created.id,
        analysisTopicTitle: created.title,
        adoptedMessageId: "",
      };
      setDraft(nextDraft);
      saveFeedbackDraft(nextDraft);
    } catch (e) {
      setAnalysisError(errText(e, "创建分析话题失败，请重试"));
      return;
    } finally {
      busyRef.current = false;
      setBusy("");
    }
    onOpenTopic(created.id);
  }, [draft, onCreateAnalysisTopic, onOpenTopic, selectedAgent, status, statusLoading]);

  const adoptAnalysis = useCallback(async () => {
    const topicId = draft.analysisTopicId;
    if (!topicId || busyRef.current) return;
    busyRef.current = true;
    setBusy("adopt");
    setError("");
    setNotice("");
    setSubmitFailed(false);
    try {
      const res = await api.listMessages(topicId, { limit: 100 });
      const reply = findLatestCompleteAgentReply(res.messages ?? []);
      if (!reply) {
        setError("关联话题里还没有已完成的猫回复。");
        return;
      }
      const clean = redactFeedbackText(reply.content.trim());
      if (!clean) {
        setError("最新回复没有可采用的文本内容。");
        return;
      }
      if (draft.adoptedMessageId === reply.id) {
        setNotice("已采用这条最新回复，未重复加入。");
        return;
      }
      if (draft.description.includes(clean)) {
        setDraft((prev) => ({ ...prev, adoptedMessageId: reply.id }));
        setNotice("分析结果已在描述中，未重复加入。");
        return;
      }
      setDraft((prev) => ({
        ...prev,
        description: appendAdoptedAnalysis(prev.description, clean),
        adoptedMessageId: reply.id,
      }));
      setSubmitSuccess(null);
      setFallbackResult(null);
      setNotice("已把最新猫回复脱敏追加到描述，请修改确认后再提交。");
    } catch (e) {
      setError(errText(e, "读取分析结果失败，请重试"));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [draft.adoptedMessageId, draft.analysisTopicId, draft.description]);

  const retryFallbackOpen = useCallback(async () => {
    if (!fallbackResult) return;
    const openOk = await openExternalLink(fallbackResult.url).catch(() => false);
    setFallbackResult((prev) => (prev ? { ...prev, openOk } : prev));
  }, [fallbackResult]);

  const retryFallbackCopy = useCallback(async () => {
    if (!fallbackResult) return;
    const copyOk = await writeTextToClipboard(fallbackResult.markdown);
    setFallbackResult((prev) => (prev ? { ...prev, copyOk } : prev));
  }, [fallbackResult]);

  const statusHint = statusLoading
    ? "正在检测 gh 状态…"
    : statusError
      ? "gh 状态检测失败，将在浏览器中预填 Issue"
      : ghReady
        ? "将公开提交到 GitHub"
        : !status?.ghInstalled
          ? "未安装 gh，将在浏览器中预填 Issue"
          : "gh 未登录，将在浏览器中预填 Issue";
  const statusAction =
    statusLoading || statusError
      ? null
      : !status?.ghInstalled
        ? {
            label: "安装 GitHub CLI",
            run: () => void openExternalLink("https://cli.github.com/").catch(() => false),
          }
        : status.ghInstalled && !status.ghLoggedIn
          ? {
              label: copiedLogin ? "已复制 gh auth login" : "复制 gh auth login",
              run: () => void copyLoginCommand(),
            }
          : null;

  return (
    <div className="settings-body feedback-body">
      <div className="inset-group feedback-card">
        <div className="feedback-public-note" role="note">
          <Globe size={13} aria-hidden="true" />
          <span>内容会公开提交到 GitHub，发送前自动脱敏密钥与本机路径。</span>
        </div>

        <div className="feedback-field" role="group" aria-label="问题类型">
          <span className="feedback-label">问题类型</span>
          <div className="feedback-type-group">
            {FEEDBACK_TYPE_OPTIONS.map((opt) => {
              const Icon = opt.value === "bug" ? Bug : opt.value === "feature" ? Lightbulb : Sparkles;
              return (
                <button key={opt.value} type="button"
                  className={`feedback-type-btn${draft.type === opt.value ? " is-active" : ""}`}
                  aria-pressed={draft.type === opt.value}
                  disabled={inputLocked}
                  onClick={() => patchDraft({ type: opt.value })}>
                  <Icon size={14} strokeWidth={1.8} aria-hidden="true" />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="field">
          <label htmlFor="feedback-title">标题</label>
          <input id="feedback-title" value={draft.title} maxLength={256}
            disabled={inputLocked}
            placeholder="一句话概括问题或建议"
            onChange={(e) => patchDraft({ title: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="feedback-description">问题描述</label>
          <textarea id="feedback-description" rows={3} value={draft.description}
            disabled={inputLocked}
            placeholder="描述发生了什么、如何复现、期望结果或改进建议…"
            onChange={(e) => patchDraft({ description: e.target.value })} />
        </div>

        <div className="feedback-env-opts" aria-label="环境信息">
          <label className="feedback-check">
            <input type="checkbox" checked={hasVersion && draft.includeVersion}
              disabled={!hasVersion}
              onChange={(e) => patchDraft({ includeVersion: e.target.checked })} />
            <span>猫咖版本 <strong>{statusLoading ? "检测中…" : hasVersion ? feedbackVersionLabel(version) : "暂不可用"}</strong></span>
          </label>
          <label className="feedback-check">
            <input type="checkbox" checked={hasOS && draft.includeOS}
              disabled={!hasOS}
              onChange={(e) => patchDraft({ includeOS: e.target.checked })} />
            <span>操作系统 <strong>{statusLoading ? "检测中…" : hasOS ? feedbackOSLabel(osName) : "暂不可用"}</strong></span>
          </label>
        </div>

        {draft.analysisTopicId && (
          <div className="feedback-linked">
            <div className="feedback-linked-info">
              <MessageSquarePlus size={14} aria-hidden="true" />
              <span>分析话题：</span>
              <strong title={draft.analysisTopicTitle || draft.analysisTopicId}>
                {draft.analysisTopicTitle || draft.analysisTopicId}
              </strong>
            </div>
            <div className="feedback-linked-actions">
              <button type="button" className="btn btn-sm" onClick={() => onOpenTopic(draft.analysisTopicId)}>
                <ExternalLink size={12} aria-hidden="true" />
                <span>打开分析话题</span>
              </button>
              <button type="button" className="btn btn-sm feedback-adopt-btn"
                disabled={Boolean(busy)} onClick={() => void adoptAnalysis()}>
                {busy === "adopt" ? (
                  <Loader2 size={12} className="is-spinning" aria-hidden="true" />
                ) : (
                  <Sparkles size={12} aria-hidden="true" />
                )}
                <span>{busy === "adopt" ? "正在读取…" : "采用分析结果"}</span>
              </button>
              <button type="button" className="feedback-link-btn"
                onClick={() => patchDraft({ analysisTopicId: "", analysisTopicTitle: "", adoptedMessageId: "" })}>
                取消关联
              </button>
            </div>
            {notice && <div className="feedback-notice" role="status">{notice}</div>}
          </div>
        )}

        <div className="feedback-submit-row">
          <button type="button" className="btn primary feedback-primary-btn"
            disabled={Boolean(busy) || statusLoading}
            aria-busy={busy === "submit" || busy === "fallback"}
            onClick={() => void (ghReady ? submitDirect() : submitBrowser())}>
            {busy === "submit" || busy === "fallback" ? (
              <Loader2 size={14} className="is-spinning" aria-hidden="true" />
            ) : ghReady ? (
              <Github size={14} aria-hidden="true" />
            ) : (
              <ExternalLink size={14} aria-hidden="true" />
            )}
            <span>
              {busy === "submit"
                ? "正在提交到 GitHub…"
                : busy === "fallback"
                  ? "正在打开并复制…"
                  : ghReady
                    ? "一键提交到 GitHub"
                    : "打开浏览器并复制正文"}
            </span>
          </button>
        </div>

        <div className="feedback-hint">
          <span>{statusHint}</span>
          <div className="feedback-hint-actions">
            {statusAction && (
              <button type="button" className="feedback-link-btn" onClick={statusAction.run}>{statusAction.label}</button>
            )}
            {!statusLoading && (
              <button type="button" className="feedback-link-btn" onClick={() => void refreshStatus()}>
                <RefreshCw size={11} aria-hidden="true" />
                <span>重新检测</span>
              </button>
            )}
          </div>
        </div>

        {error && (
          <div className="msg-error" role="alert">
            <span>{error}</span>
            {submitFailed && ghReady && (
              <button type="button" className="feedback-error-action" onClick={() => void submitBrowser()}>
                <ExternalLink size={12} aria-hidden="true" />
                <span>改用浏览器打开并复制 Markdown</span>
              </button>
            )}
          </div>
        )}
        {submitSuccess && (
          <div className={`feedback-result${submitSuccess.historySaved ? " is-success" : ""}`} role="status">
            <div className="feedback-result-line">
              <Check size={14} className="feedback-ok" aria-hidden="true" />
              <span>已创建 GitHub Issue #{submitSuccess.record.number}</span>
              <button type="button" className="btn btn-sm" onClick={() => void openRecord(submitSuccess.record)}>
                <ExternalLink size={12} aria-hidden="true" />
                <span>在浏览器打开 #{submitSuccess.record.number}</span>
              </button>
            </div>
            {!submitSuccess.historySaved && (
              <div className="feedback-result-warn" role="alert">
                Issue 已成功创建，但本地已提交记录未保存；请用上面的链接浏览或留存，勿重复提交。
              </div>
            )}
          </div>
        )}
        {fallbackResult && (
          <div className="feedback-result" role="status">
            <ResultLine
              ok={fallbackResult.openOk}
              text={
                fallbackResult.openOk
                  ? "已在系统默认浏览器打开预填的 GitHub Issue 页面"
                  : "未能打开系统默认浏览器"
              }>
              {!fallbackResult.openOk && (
                <button type="button" className="btn btn-sm" onClick={() => void retryFallbackOpen()}>重试打开</button>
              )}
            </ResultLine>
            <ResultLine ok={fallbackResult.copyOk}
              text={fallbackResult.copyOk ? "已复制完整脱敏 Markdown" : "未能复制 Markdown"}>
              {!fallbackResult.copyOk && (
                <button type="button" className="btn btn-sm" onClick={() => void retryFallbackCopy()}>
                  <Copy size={12} aria-hidden="true" />
                  <span>重试复制</span>
                </button>
              )}
            </ResultLine>
            {!fallbackResult.bodyIncluded && (
              <div className="feedback-result-hint">
                正文较长，链接已保留标题；请把
                {fallbackResult.copyOk ? "已复制" : "完整"} Markdown 粘贴到打开的 Issue 正文框。
              </div>
            )}
            {!fallbackResult.copyOk && (
              <textarea className="feedback-manual-copy" readOnly rows={5}
                value={fallbackResult.markdown}
                aria-label="手动复制完整脱敏 Markdown"
                onFocus={(e) => e.currentTarget.select()} />
            )}
          </div>
        )}
      </div>

      <div className="inset-group feedback-card feedback-analysis-card" aria-label="让本地猫猫先分析">
        {readyAgents.length > 0 ? (
          <>
            <div className="feedback-agent-row">
              <div className="feedback-agent-picker" role="group" aria-label="选择本地猫">
                {readyAgents.map((agent) => {
                  const name = agent.displayName || agent.name;
                  const active = selectedAgent?.id === agent.id;
                  return (
                    <button key={agent.id} type="button"
                      className={`feedback-agent-btn${active ? " is-active" : ""}`}
                      disabled={Boolean(busy)} aria-pressed={active}
                      title={`选择 ${name} 先分析`}
                      aria-label={`选择 ${name} 先分析`}
                      onClick={() => setSelectedAgentId(agent.id)}>
                      <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
                    </button>
                  );
                })}
              </div>
              {selectedAgent && (
                <span className="feedback-agent-selected">已选 {selectedAgent.displayName || selectedAgent.name}</span>
              )}
              <button type="button" className="btn btn-sm feedback-analysis-btn"
                disabled={Boolean(busy) || statusLoading || !selectedAgent}
                aria-busy={busy === "analysis"}
                onClick={() => void startAnalysis()}>
                {busy === "analysis" ? (
                  <Loader2 size={14} className="is-spinning" aria-hidden="true" />
                ) : (
                  <Sparkles size={14} aria-hidden="true" />
                )}
                <span>{busy === "analysis" ? "正在创建分析话题…" : "让本地猫猫先分析"}</span>
              </button>
            </div>
            <div className="feedback-section-sub">
              标题、描述、勾选环境与脱敏日志仅发给本地猫猫分析，不会自动提交
            </div>
          </>
        ) : (
          <div className="feedback-no-agent">
            <span>当前团队还没有可用的本地猫</span>
            <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
              <Users size={13} aria-hidden="true" />
              <span>去设置添加成员</span>
            </button>
          </div>
        )}
        {analysisError && <div className="msg-error" role="alert">{analysisError}</div>}
      </div>

      <div className="inset-group feedback-card" aria-label="提交记录">
        <div className="feedback-section-title">
          <Github size={14} aria-hidden="true" />
          <span>提交记录</span>
        </div>
        {recordError && <div className="msg-error" role="alert">{recordError}</div>}
        {records.length === 0 ? (
          <div className="feedback-empty">暂无提交记录</div>
        ) : (
          <div className="feedback-records">
            {records.map((rec) => (
              <div className="feedback-record-row" key={`${rec.number}-${rec.url}-${rec.createdAt}`}>
                <div className="feedback-record-main">
                  <span className="feedback-record-title" title={redactFeedbackText(rec.title)}>
                    {redactFeedbackText(rec.title)}
                  </span>
                  <div className="feedback-record-meta">
                    <span className={`feedback-record-type ${TYPE_TONE_CLASS[rec.type] ?? "is-tone-bug"}`}>
                      {feedbackTypeLabel(rec.type)}
                    </span>
                    <button type="button" className="feedback-record-number"
                      title={`在系统浏览器打开 #${rec.number}`}
                      onClick={() => void openRecord(rec)}>
                      <ExternalLink size={12} aria-hidden="true" />
                      <span>#{rec.number}</span>
                    </button>
                    <span className="feedback-record-time">{formatRecordTime(rec.createdAt)}</span>
                  </div>
                </div>
                {rec.analysisTopicId && (
                  <div className="feedback-record-actions">
                    <button type="button" className="btn btn-sm"
                      title={rec.analysisTopicTitle || "打开关联分析话题"}
                      onClick={() => onOpenTopic(rec.analysisTopicId!)}>
                      <MessageSquarePlus size={12} aria-hidden="true" />
                      <span>分析话题</span>
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
