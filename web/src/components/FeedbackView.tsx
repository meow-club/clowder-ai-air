import {
  AlertCircle,
  Bug,
  Check,
  Copy,
  ExternalLink,
  Github,
  Lightbulb,
  Loader2,
  MessageSquarePlus,
  RefreshCw,
  Sparkles,
  Users,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, isAgentReady, type Agent } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { openExternalLink } from "../lib/openRouter";
import { useUIStyle } from "../lib/uiStyle";
import {
  appendAdoptedAnalysis,
  buildAnalysisInstruction,
  buildAnalysisTopicTitle,
  buildFeedbackIssue,
  feedbackOSLabel,
  feedbackTypeLabel,
  feedbackVersionLabel,
  FEEDBACK_TYPE_OPTIONS,
  findLatestCompleteAgentReply,
  loadFeedbackDraft,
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

function IssueLink({
  rec,
  className,
  label,
  ariaLabel,
}: {
  rec: FeedbackRecord;
  className: string;
  label: string;
  ariaLabel?: string;
}) {
  const { L } = useI18n();
  const [copyState, setCopyState] = useState<"idle" | "ok" | "failed" | null>(null);
  return (
    <>
      <a href={rec.url} target="_blank" rel="noopener noreferrer"
        className={className} style={{ textDecoration: "none" }}
        aria-label={ariaLabel}
        onClick={(e) => {
          e.preventDefault();
          setCopyState(null);
          void openExternalLink(rec.url)
            .catch(() => false)
            .then((ok) => {
              if (!ok) setCopyState("idle");
            });
        }}>
        <ExternalLink size={12} aria-hidden="true" />
        <span>{label}</span>
      </a>
      {copyState && (
        <div className="msg-error" role="alert">
          <span>
            {L(
              `未能打开 #${rec.number}，请重试或检查系统默认浏览器。`,
              `Failed to open #${rec.number}. Please retry or check your default browser.`,
            )}
          </span>
          {copyState === "ok" ? (
            <span role="status">{L("已复制链接", "Link copied")}</span>
          ) : (
            <button type="button" className="feedback-error-action"
              onClick={() => void writeTextToClipboard(rec.url).then((ok) => setCopyState(ok ? "ok" : "failed"))}>
              <Copy size={12} aria-hidden="true" />
              <span>
                {copyState === "failed"
                  ? L("复制失败，点此重试", "Copy failed — click to retry")
                  : L("复制链接", "Copy link")}
              </span>
            </button>
          )}
        </div>
      )}
    </>
  );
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

const FEEDBACK_STATUS_TIMEOUT_MS = 6_000;

export function FeedbackView({
  agents,
  onOpenTopic,
  onOpenMemberSettings,
  onCreateAnalysisTopic,
}: FeedbackViewProps) {
  const { L } = useI18n();
  const { presets } = useUIStyle();
  const [draft, setDraft] = useState<FeedbackDraft>(() => loadFeedbackDraft());
  const [status, setStatus] = useState<FeedbackStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState("");
  const [records, setRecords] = useState<FeedbackRecord[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [busy, setBusy] = useState<"" | "submit" | "fallback" | "analysis" | "adopt">("");
  const [error, setError] = useState("");
  const [analysisError, setAnalysisError] = useState("");
  const [notice, setNotice] = useState("");
  const [submitSuccess, setSubmitSuccess] = useState<{
    record: FeedbackRecord;
    historySaved: boolean;
  } | null>(null);
  const [fallbackResult, setFallbackResult] = useState<FallbackResult | null>(null);
  const [submitFailed, setSubmitFailed] = useState(false);
  const [copiedLogin, setCopiedLogin] = useState(false);
  const busyRef = useRef(false);
  const statusReqSeqRef = useRef(0);

  useEffect(() => {
    saveFeedbackDraft(draft);
  }, [draft]);

  const refreshStatus = useCallback(async () => {
    const seq = ++statusReqSeqRef.current;
    setStatusLoading(true);
    setStatusError("");
    try {
      const next = await api.getFeedbackStatus({ timeoutMs: FEEDBACK_STATUS_TIMEOUT_MS });
      if (seq !== statusReqSeqRef.current) return;
      setStatus(next);
      if (Array.isArray(next.records)) setRecords(next.records);
    } catch (e) {
      if (seq !== statusReqSeqRef.current) return;
      setStatus(null);
      setStatusError(errText(e, L("检测 gh 状态失败", "Failed to check gh CLI status")));
    } finally {
      if (seq === statusReqSeqRef.current) setStatusLoading(false);
    }
  }, [L]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const ghReady = Boolean(status?.ghInstalled && status?.ghLoggedIn && !statusError);
  const version = status?.version?.trim() || "";
  const osName = status?.os?.trim() || "";
  const hasVersion = Boolean(version);
  const hasOS = Boolean(osName);
  const inputLocked = Boolean(busy);
  const feedbackInput = useMemo(
    () => ({
      type: draft.type,
      title: draft.title,
      description: draft.description,
      includeVersion: hasVersion && draft.includeVersion,
      includeOS: hasOS && draft.includeOS,
      version,
      os: osName,
    }),
    [draft, hasOS, hasVersion, osName, version],
  );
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

  const ensureDraftValid = useCallback((): boolean => {
    const invalid = validateFeedbackInput(draft);
    if (!invalid) return true;
    setError(invalid);
    return false;
  }, [draft]);

  const copyLoginCommand = useCallback(async () => {
    setSubmitFailed(false);
    if (!(await writeTextToClipboard("gh auth login"))) {
      setCopiedLogin(false);
      setError(L("未能复制登录命令，请手动运行 gh auth login", "Could not copy command. Please run `gh auth login` manually."));
      return;
    }
    setError("");
    setCopiedLogin(true);
  }, [L]);

  const submitDirect = useCallback(async () => {
    if (busyRef.current || !ensureDraftValid()) return;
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
      setError(errText(e, L("提交失败，请重试", "Submission failed. Please try again.")));
      setSubmitFailed(true);
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [L, draft, ensureDraftValid]);

  const submitBrowser = useCallback(async () => {
    if (busyRef.current || !ensureDraftValid()) return;
    busyRef.current = true;
    setBusy("fallback");
    setError("");
    setSubmitFailed(false);
    try {
      const { markdown, url, bodyIncluded } = buildFeedbackIssue(feedbackInput);
      // Queue clipboard first while the click still has focus, then open the URL.
      const copyPromise = writeTextToClipboard(markdown);
      const openPromise = openExternalLink(url, { silent: true }).catch(() => false);
      const [copyOk, openOk] = await Promise.all([copyPromise, openPromise]);
      setFallbackResult({ openOk, copyOk, bodyIncluded, url, markdown });
    } catch (e) {
      setError(errText(e, L("无法打开浏览器或复制 Markdown，请重试", "Could not open browser or copy Markdown. Please try again.")));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [L, ensureDraftValid, feedbackInput]);

  const startAnalysis = useCallback(async () => {
    if (busyRef.current || !selectedAgent || !ensureDraftValid()) return;
    busyRef.current = true;
    setBusy("analysis");
    setError("");
    setAnalysisError("");
    setNotice("");
    setSubmitFailed(false);
    let created: { id: string; title: string };
    try {
      let logSummary = "";
      try {
        logSummary = (await api.getFeedbackLogSummary()).logSummary || "";
      } catch {
        // Log tail is optional analysis context.
      }
      created = await onCreateAnalysisTopic({
        agentId: selectedAgent.id,
        title: buildAnalysisTopicTitle(feedbackInput.title, agents, presets),
        prompt: buildAnalysisInstruction({
          ...feedbackInput,
          logSummary,
          agents,
          presets,
        }),
      });
      saveFeedbackDraft({
        ...draft,
        analysisTopicId: created.id,
        analysisTopicTitle: created.title,
        adoptedMessageId: "",
      });
    } catch (e) {
      setAnalysisError(errText(e, L("创建分析话题失败，请重试", "Failed to create analysis topic. Please try again.")));
      return;
    } finally {
      busyRef.current = false;
      setBusy("");
    }
    onOpenTopic(created.id);
  }, [L, agents, draft, ensureDraftValid, feedbackInput, onCreateAnalysisTopic, onOpenTopic, presets, selectedAgent]);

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
        setError(L("关联话题里还没有已完成的猫回复。", "No completed agent reply in the linked topic yet."));
        return;
      }
      if (draft.adoptedMessageId === reply.id) {
        setNotice(L("已采用这条最新回复，未重复加入。", "This reply was already applied."));
        return;
      }
      const nextDescription = appendAdoptedAnalysis(draft.description, reply.content);
      if (nextDescription === draft.description) {
        setDraft((prev) => ({ ...prev, adoptedMessageId: reply.id }));
        setNotice(L("分析结果已在描述中，未重复加入。", "Analysis is already included in the description."));
        return;
      }
      setDraft((prev) => ({
        ...prev,
        description: nextDescription,
        adoptedMessageId: reply.id,
      }));
      setSubmitSuccess(null);
      setFallbackResult(null);
      setNotice(
        L(
          "已把最新猫回复脱敏追加到描述，请修改确认后再提交。",
          "Sanitized reply appended to description. Review and edit before submitting.",
        ),
      );
    } catch (e) {
      setError(errText(e, L("读取分析结果失败，请重试", "Failed to load analysis. Please try again.")));
    } finally {
      busyRef.current = false;
      setBusy("");
    }
  }, [L, draft.adoptedMessageId, draft.analysisTopicId, draft.description]);

  const retryFallbackOpen = useCallback(async () => {
    if (!fallbackResult) return;
    const openOk = await openExternalLink(fallbackResult.url, { silent: true }).catch(() => false);
    setFallbackResult((prev) => (prev ? { ...prev, openOk } : prev));
  }, [fallbackResult]);

  const retryFallbackCopy = useCallback(async () => {
    if (!fallbackResult) return;
    const copyOk = await writeTextToClipboard(fallbackResult.markdown);
    setFallbackResult((prev) => (prev ? { ...prev, copyOk } : prev));
  }, [fallbackResult]);

  const statusHint = statusLoading
    ? ""
    : statusError
      ? L("gh 状态检测失败，将在浏览器中预填 Issue", "Could not check gh CLI — will open a prefilled GitHub issue in your browser")
      : ghReady
        ? ""
        : !status?.ghInstalled
          ? L("未安装 gh，将在浏览器中预填 Issue", "gh CLI not installed — will open a prefilled GitHub issue in your browser")
          : L("gh 未登录，将在浏览器中预填 Issue", "gh CLI not signed in — will open a prefilled GitHub issue in your browser");
  const statusAction =
    statusLoading || statusError
      ? null
      : !status?.ghInstalled
        ? {
            label: L("安装 GitHub CLI", "Install GitHub CLI"),
            run: () => void openExternalLink("https://cli.github.com/").catch(() => false),
          }
        : status.ghInstalled && !status.ghLoggedIn
          ? {
              label: copiedLogin
                ? L("已复制 gh auth login", "Copied `gh auth login`")
                : L("复制 gh auth login", "Copy `gh auth login`"),
              run: () => void copyLoginCommand(),
            }
          : null;

  return (
    <div className="settings-body feedback-body">
      <div className="inset-group feedback-card">
        <div className="feedback-field" role="group" aria-label={L("问题类型", "Category")}>
          <span className="feedback-label">{L("问题类型", "Category")}</span>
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
          <label htmlFor="feedback-title">{L("标题", "Title")}</label>
          <input id="feedback-title" value={draft.title} maxLength={256}
            disabled={inputLocked}
            placeholder={L("一句话概括问题或建议", "Short summary of the issue or idea")}
            onChange={(e) => patchDraft({ title: e.target.value })} />
        </div>
        <div className="field">
          <label htmlFor="feedback-description">{L("问题描述", "Description")}</label>
          <textarea id="feedback-description" rows={3} value={draft.description}
            disabled={inputLocked}
            placeholder={L("描述发生了什么、如何复现、期望结果或改进建议…", "Describe what happened, steps to reproduce, expected behavior, or suggestions…")}
            onChange={(e) => patchDraft({ description: e.target.value })} />
        </div>

        <div className="feedback-env-opts" aria-label={L("环境信息", "Environment")}>
          <label className="feedback-check">
            <input type="checkbox" checked={hasVersion && draft.includeVersion}
              disabled={!hasVersion || inputLocked}
              onChange={(e) => patchDraft({ includeVersion: e.target.checked })} />
            <span>
              {L("猫咖版本", "Clowder version")}{" "}
              <strong>
                {hasVersion
                  ? feedbackVersionLabel(version)
                  : statusLoading
                    ? L("检测中…", "Detecting…")
                    : L("暂不可用", "Unavailable")}
              </strong>
            </span>
          </label>
          <label className="feedback-check">
            <input type="checkbox" checked={hasOS && draft.includeOS}
              disabled={!hasOS || inputLocked}
              onChange={(e) => patchDraft({ includeOS: e.target.checked })} />
            <span>
              {L("操作系统", "OS")}{" "}
              <strong>
                {hasOS
                  ? feedbackOSLabel(osName)
                  : statusLoading
                    ? L("检测中…", "Detecting…")
                    : L("暂不可用", "Unavailable")}
              </strong>
            </span>
          </label>
        </div>

        {draft.analysisTopicId && (
          <div className="feedback-linked">
            <div className="feedback-linked-info">
              <MessageSquarePlus size={14} aria-hidden="true" />
              <span>{L("分析话题：", "Analysis topic:")}</span>
              <strong title={draft.analysisTopicTitle || draft.analysisTopicId}>
                {draft.analysisTopicTitle || draft.analysisTopicId}
              </strong>
            </div>
            <div className="feedback-linked-actions">
              <button type="button" className="btn btn-sm" onClick={() => onOpenTopic(draft.analysisTopicId)}>
                <ExternalLink size={12} aria-hidden="true" />
                <span>{L("打开分析话题", "Open topic")}</span>
              </button>
              <button type="button" className="btn btn-sm feedback-adopt-btn"
                disabled={Boolean(busy)} onClick={() => void adoptAnalysis()}>
                {busy === "adopt" ? (
                  <Loader2 size={12} className="is-spinning" aria-hidden="true" />
                ) : (
                  <Sparkles size={12} aria-hidden="true" />
                )}
                <span>{busy === "adopt" ? L("正在读取…", "Loading…") : L("采用分析结果", "Use analysis")}</span>
              </button>
              <button type="button" className="feedback-link-btn"
                disabled={Boolean(busy)}
                onClick={() => patchDraft({ analysisTopicId: "", analysisTopicTitle: "", adoptedMessageId: "" })}>
                {L("取消关联", "Unlink")}
              </button>
            </div>
            {notice && <div className="feedback-notice" role="status">{notice}</div>}
          </div>
        )}

        <div className="feedback-submit-row">
          <button type="button" className="btn primary feedback-primary-btn"
            disabled={Boolean(busy) || statusLoading}
            aria-busy={busy === "submit" || busy === "fallback" || statusLoading}
            onClick={() => void (ghReady ? submitDirect() : submitBrowser())}>
            {busy === "submit" || busy === "fallback" || statusLoading ? (
              <Loader2 size={14} className="is-spinning" aria-hidden="true" />
            ) : ghReady ? (
              <Github size={14} aria-hidden="true" />
            ) : (
              <ExternalLink size={14} aria-hidden="true" />
            )}
            <span>
              {busy === "submit"
                ? L("正在提交到 GitHub…", "Submitting to GitHub…")
                : busy === "fallback"
                  ? L("正在打开并复制…", "Opening and copying…")
                  : statusLoading
                    ? L("检测中…", "Checking…")
                    : ghReady
                      ? L("一键提交到 GitHub", "Submit to GitHub")
                      : L("打开浏览器并复制正文", "Open in browser & copy body")}
            </span>
          </button>
          <button type="button" className="feedback-link-btn feedback-refresh-btn"
            disabled={statusLoading || Boolean(busy)}
            onClick={() => void refreshStatus()}>
            <RefreshCw size={11} className={statusLoading ? "is-spinning" : undefined} aria-hidden="true" />
            <span>{L("重新检测", "Re-check")}</span>
          </button>
        </div>

        {(statusHint || statusAction) && (
          <div className="feedback-hint">
            {statusHint && <span>{statusHint}</span>}
            {statusAction && (
              <div className="feedback-hint-actions">
                <button type="button" className="feedback-link-btn" onClick={statusAction.run}>{statusAction.label}</button>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="msg-error" role="alert">
            <span>{error}</span>
            {submitFailed && ghReady && (
              <button type="button" className="feedback-error-action" onClick={() => void submitBrowser()}>
                <ExternalLink size={12} aria-hidden="true" />
                <span>{L("改用浏览器打开并复制 Markdown", "Open in browser & copy Markdown instead")}</span>
              </button>
            )}
          </div>
        )}
        {submitSuccess && (
          <div className={`feedback-result${submitSuccess.historySaved ? " is-success" : ""}`} role="status">
            <div className="feedback-result-line">
              <Check size={14} className="feedback-ok" aria-hidden="true" />
              <span>
                {L(
                  `已创建 GitHub Issue #${submitSuccess.record.number}`,
                  `Created GitHub Issue #${submitSuccess.record.number}`,
                )}
              </span>
              <IssueLink
                key={submitSuccess.record.url}
                rec={submitSuccess.record}
                className="btn btn-sm"
                label={L(
                  `在浏览器打开 #${submitSuccess.record.number}`,
                  `Open #${submitSuccess.record.number} in browser`,
                )}
              />
            </div>
            {!submitSuccess.historySaved && (
              <div className="feedback-result-warn" role="alert">
                {L(
                  "Issue 已成功创建，但本地已提交记录未保存；请用上面的链接浏览或留存，勿重复提交。",
                  "The issue was created, but local history could not be saved. Use the link above and avoid submitting again.",
                )}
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
                  ? L("已在系统默认浏览器打开预填的 GitHub Issue 页面", "Opened prefilled GitHub issue page in your browser")
                  : L("未能打开系统默认浏览器", "Could not open default browser")
              }>
              {!fallbackResult.openOk && (
                <button type="button" className="btn btn-sm" onClick={() => void retryFallbackOpen()}>
                  {L("重试打开", "Retry open")}
                </button>
              )}
            </ResultLine>
            <ResultLine ok={fallbackResult.copyOk}
              text={
                fallbackResult.copyOk
                  ? L("已复制完整脱敏 Markdown", "Copied sanitized Markdown")
                  : L("未能复制 Markdown", "Could not copy Markdown")
              }>
              {!fallbackResult.copyOk && (
                <button type="button" className="btn btn-sm" onClick={() => void retryFallbackCopy()}>
                  <Copy size={12} aria-hidden="true" />
                  <span>{L("重试复制", "Retry copy")}</span>
                </button>
              )}
            </ResultLine>
            {!fallbackResult.bodyIncluded && (
              <div className="feedback-result-hint">
                {fallbackResult.copyOk
                  ? L(
                      "正文较长，链接已保留标题；请把已复制 Markdown 粘贴到打开的 Issue 正文框。",
                      "Body is long, so the link only includes the title. Paste the copied Markdown into the issue body.",
                    )
                  : L(
                      "正文较长，链接已保留标题；请把完整 Markdown 粘贴到打开的 Issue 正文框。",
                      "Body is long, so the link only includes the title. Paste the full Markdown below into the issue body.",
                    )}
              </div>
            )}
            {!fallbackResult.copyOk && (
              <textarea className="feedback-manual-copy" readOnly rows={5}
                value={fallbackResult.markdown}
                aria-label={L("手动复制完整脱敏 Markdown", "Copy full sanitized Markdown manually")}
                onFocus={(e) => e.currentTarget.select()} />
            )}
          </div>
        )}
      </div>

      <div className="inset-group feedback-card feedback-analysis-card" aria-label={L("让本地猫猫先分析", "Analyze with a local agent first")}>
        {readyAgents.length > 0 ? (
          <>
            <div className="feedback-agent-row">
              <div className="feedback-agent-picker" role="group" aria-label={L("选择本地猫", "Choose a local agent")}>
                {readyAgents.map((agent) => {
                  const name = agent.displayName || agent.name;
                  const active = selectedAgent?.id === agent.id;
                  return (
                    <button key={agent.id} type="button"
                      className={`feedback-agent-btn${active ? " is-active" : ""}`}
                      disabled={Boolean(busy)} aria-pressed={active}
                      title={L(`选择 ${name} 先分析`, `Analyze with ${name}`)}
                      aria-label={L(`选择 ${name} 先分析`, `Analyze with ${name}`)}
                      onClick={() => setSelectedAgentId(agent.id)}>
                      <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
                    </button>
                  );
                })}
              </div>
              {selectedAgent && (
                <span className="feedback-agent-selected">
                  {L(
                    `已选 ${selectedAgent.displayName || selectedAgent.name}`,
                    `Selected: ${selectedAgent.displayName || selectedAgent.name}`,
                  )}
                </span>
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
                <span>
                  {busy === "analysis"
                    ? L("正在创建分析话题…", "Creating analysis topic…")
                    : L("让本地猫猫先分析", "Analyze with local agent")}
                </span>
              </button>
            </div>
            <div className="feedback-section-sub">
              {L(
                "标题、描述、勾选环境与脱敏日志仅发给本地猫猫分析，不会自动提交",
                "Title, description, selected environment info, and sanitized logs are sent only to the local agent — nothing is submitted automatically.",
              )}
            </div>
          </>
        ) : (
          <div className="feedback-no-agent">
            <span>{L("当前团队还没有可用的本地猫", "No ready local agents in your team yet")}</span>
            <button type="button" className="btn btn-sm" onClick={onOpenMemberSettings}>
              <Users size={13} aria-hidden="true" />
              <span>{L("去设置添加成员", "Add members in Settings")}</span>
            </button>
          </div>
        )}
        {analysisError && <div className="msg-error" role="alert">{analysisError}</div>}
      </div>

      <div className="inset-group feedback-card" aria-label={L("提交记录", "Submitted history")}>
        <div className="feedback-section-title">
          <Github size={14} aria-hidden="true" />
          <span>{L("提交记录", "Submitted history")}</span>
        </div>
        {records.length === 0 ? (
          <div className="feedback-empty">{L("暂无提交记录", "No submissions yet")}</div>
        ) : (
          <div className="feedback-records">
            {records.map((rec) => (
              <div className="feedback-record-row" key={`${rec.number}-${rec.url}-${rec.createdAt}`}>
                <div className="feedback-record-main">
                  <span className="feedback-record-title" title={rec.title}>
                    {rec.title}
                  </span>
                  <div className="feedback-record-meta">
                    <span className={`feedback-record-type ${TYPE_TONE_CLASS[rec.type] ?? "is-tone-bug"}`}>
                      {feedbackTypeLabel(rec.type)}
                    </span>
                    <IssueLink
                      rec={rec}
                      className="feedback-record-number"
                      label={`#${rec.number}`}
                      ariaLabel={L(`在浏览器打开 #${rec.number}`, `Open #${rec.number} in browser`)}
                    />
                    <span className="feedback-record-time">{formatRecordTime(rec.createdAt)}</span>
                  </div>
                </div>
                {rec.analysisTopicId && (
                  <div className="feedback-record-actions">
                    <button type="button" className="btn btn-sm"
                      title={rec.analysisTopicTitle || L("打开关联分析话题", "Open linked analysis topic")}
                      onClick={() => onOpenTopic(rec.analysisTopicId!)}>
                      <MessageSquarePlus size={12} aria-hidden="true" />
                      <span>{L("分析话题", "Analysis topic")}</span>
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
