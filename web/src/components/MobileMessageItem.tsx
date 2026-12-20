import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Clock,
  Compass,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  ExternalLink,
  FileText,
  Info,
  MessageSquare,
  Webhook,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { api, type ActiveAgentState, type Agent, type Approval, type Attachment, type Message, type Work } from "../lib/api";
import { formatLocaleTag, useI18n } from "../lib/i18n";
import { resolveAgentLastEventMs } from "../lib/agentSilence";
import { useAgentSilenceHint } from "../lib/useAgentSilenceHint";
import {
  copyUserMessageToClipboard,
  getUserPrimaryCopyMode,
  writeTextToClipboard,
} from "../lib/messageCopy";
import { buildMessageTimeline } from "../lib/messageTimeline";
import type { EffortTier } from "../lib/topicEffort";
import { collectMessageWorkRefs, workQuote } from "../lib/works";
import {
  AVATAR_SIZE,
  AgentAvatar,
  resolveFormattedAgentRuntime,
  resolveMessageRuntime,
} from "./AgentAvatar";
import { InlineApprovalCard } from "./InlineApprovalCard";
import { LightboxShell } from "./markdown/MediaLightbox";
import { WorkPreviewSurface } from "./WorkPreviewSurface";
import { MessageWorkCard, type OpenWork } from "./MessageWorkCard";
import { ProcessSteps } from "./ProcessSteps";
import { RelayImage } from "./RelayImage";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { WorkingIndicator } from "./WorkingIndicator";
import "./MobileMessageItem.css";

export type MobileTimelineItem =
  | { kind: "message"; message: Message }
  | { kind: "dm_group"; id: string; messages: Message[] };

export function groupMobileTimelineItems(messages: Message[]): MobileTimelineItem[] {
  const items: MobileTimelineItem[] = [];
  for (const m of messages) {
    if (m.channel === "dm") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "dm_group") {
        prev.messages.push(m);
      } else {
        items.push({ kind: "dm_group", id: `dm-${m.id}`, messages: [m] });
      }
    } else {
      items.push({ kind: "message", message: m });
    }
  }
  return items;
}

function formatMsgTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString(formatLocaleTag(), { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

function formatAttSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function summarizeDMPreview(text: string): string {
  const first = text.replace(/\s+/g, " ").trim();
  if (first.length <= 32) return first;
  return `${first.slice(0, 32)}…`;
}

export interface AgentRuntimeBadgeMeta {
  line: string;
  modelBadge: string;
  effortBadge: string;
  effortTier: EffortTier | null;
  effortOverridden: boolean;
}

export interface MobileMessageItemProps {
  msg: Message;
  agent?: Agent;
  isLead: boolean;
  runtimeMeta?: AgentRuntimeBadgeMeta;
  agentRuntimeState?: ActiveAgentState;
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  worksById?: Map<string, Work>;
  approval?: Approval;
  onResolveApproval: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onResolveDecision: (msgId: string, option: string) => Promise<void>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onToast: (msg: string) => void;
}

export const MobileMessageItem = memo(function MobileMessageItem({
  msg,
  agent,
  isLead,
  runtimeMeta,
  agentRuntimeState,
  topicId,
  agents,
  agentById,
  worksById,
  approval,
  onResolveApproval,
  onResolveDecision,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
  onToast,
}: MobileMessageItemProps) {
  const { L } = useI18n();
  const [copied, setCopied] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [preview, setPreview] = useState<{ id: string; version?: number; title: string } | null>(null);
  const isAgentStreaming = msg.senderType === "agent" && msg.status === "streaming";
  const agentLastEventMs = isAgentStreaming
    ? resolveAgentLastEventMs(agentRuntimeState, msg)
    : null;
  const silentHint = useAgentSilenceHint(isAgentStreaming, agentLastEventMs);
  const worksList = useMemo(
    () => (worksById ? Array.from(worksById.values()) : undefined),
    [worksById],
  );
  const openWork: OpenWork = (id, version, ref) => {
    const matched =
      worksById?.get(id) ??
      (worksList ? worksList.find((w) => w.slug === id) : undefined);
    setPreview({
      id: matched?.id ?? id,
      version,
      title: matched?.title || ref?.title || L("作品", "Work"),
    });
  };
  const workPreview = preview && (
    <LightboxShell title={preview.title} onClose={() => setPreview(null)}>
      <WorkPreviewSurface
        embedded allowWindowFullscreen={false}
        key={preview.id}
        agents={agents}
        workId={preview.id}
        initialVersion={preview.version}
        initialWork={worksById?.get(preview.id)}
        onOpenWork={openWork}
        onQuoteWork={(work, version) => {
          const tok = workQuote(work, version.version);
          if (tok) onFillComposer(`${tok} `);
          setPreview(null);
        }}
      />
    </LightboxShell>
  );

  const handleCopyText = async (text: string) => {
    const ok = await writeTextToClipboard(text);
    if (ok) {
      setCopied(true);
      onToast(L("已复制", "Copied"));
      window.setTimeout(() => setCopied(false), 1400);
    } else {
      onToast(L("复制失败", "Copy failed"));
    }
  };

  // --- User Message ---
  if (msg.senderType === "user") {
    const atts: Attachment[] = msg.attachments ?? [];
    const imageAtts = atts.filter((a) => a.isImage && a.url);
    const fileAtts = atts.filter((a) => !a.isImage || !a.url);
    const canCopyUserMessage = getUserPrimaryCopyMode(msg.content, atts) !== "none";
    const handleCopyUserMsg = async () => {
      const ok = await copyUserMessageToClipboard(msg.content, atts, {
        fetcher: api.fetchAttachment,
      });
      if (ok) {
        setCopied(true);
        onToast(L("已复制", "Copied"));
        window.setTimeout(() => setCopied(false), 1400);
      } else {
        onToast(L("复制失败", "Copy failed"));
      }
    };

    return (
      <div className="m-msg-user-wrap" id={`msg-${msg.id}`}>
        <div className="m-msg-user">
          {imageAtts.length > 0 && (
            <div className={`m-user-att-imgs${imageAtts.length === 1 ? " is-single" : ""}`}>
              {imageAtts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="m-user-att-img-btn"
                  onClick={() => {
                    if (a.url) {
                      onOpenLightbox({
                        src: a.url,
                        alt: a.name,
                        fileRef: a.path,
                      });
                    }
                  }}
                >
                  <RelayImage src={a.url} alt={a.name} className="m-user-att-img" />
                </button>
              ))}
            </div>
          )}
          {fileAtts.length > 0 && (
            <div className="m-user-att-files">
              {fileAtts.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="m-user-att-chip"
                  onClick={() => {
                    if (a.path) onOpenFile(a.path);
                    else void handleCopyText(a.name);
                  }}
                >
                  <FileText size={12.5} />
                  <span className="m-user-att-chip-name">{a.name}</span>
                  <span className="m-user-att-chip-meta">
                    {a.lines && a.lines > 0
                      ? L(`${a.lines} 行`, `${a.lines} ${a.lines === 1 ? "line" : "lines"}`)
                      : formatAttSize(a.size)}
                  </span>
                </button>
              ))}
            </div>
          )}
          {msg.content && (
            <div className="m-user-md">
              <MarkdownContent
                content={msg.content}
                topicId={topicId}
                agents={agents}
                works={worksList}
                compact
                onOpenFile={onOpenFile}
                onOpenWork={openWork}
                onOpenLightbox={onOpenLightbox}
              />
            </div>
          )}
        </div>
        {workPreview}
        <div className="m-msg-user-foot">
          {msg.routingNote && <span className="m-msg-route-note">{msg.routingNote}</span>}
          <span className="m-msg-user-time">{formatMsgTime(msg.createdAt)}</span>
          {msg.content && (
            <button
              type="button"
              className="m-msg-foot-btn"
              title={L("重新编辑", "Edit again")}
              aria-label={L("重新编辑", "Edit again")}
              onClick={() => onFillComposer(msg.content)}
            >
              <CornerUpLeft size={12} />
            </button>
          )}
          {canCopyUserMessage && (
            <button
              type="button"
              className={`m-msg-foot-btn${copied ? " is-copied" : ""}`}
              title={L("复制", "Copy")}
              aria-label={L("复制", "Copy")}
              onClick={() => void handleCopyUserMsg()}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </button>
          )}
        </div>
      </div>
    );
  }

  // --- External Event Message ---
  if (msg.senderType === "event") {
    const srcLabel =
      msg.eventMeta?.sourceName ||
      msg.eventMeta?.sourceId ||
      msg.senderName ||
      L("外部事件", "External Event");
    const evType = msg.eventMeta?.eventType;
    const evUrl = msg.eventMeta?.url;
    return (
      <article className="m-msg-event" id={`msg-${msg.id}`}>
        <div className="m-msg-event-head">
          <span className="m-msg-event-badge">
            <Webhook size={11.5} />
            <span>{srcLabel}</span>
          </span>
          {evType && <span className="m-msg-event-type">{evType}</span>}
          {evUrl && (
            <a href={evUrl} target="_blank" rel="noreferrer" className="m-msg-event-link">
              <span>{L("链接", "Link")}</span>
              <ExternalLink size={10.5} />
            </a>
          )}
          <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
        </div>
        {msg.content && (
          <div className="m-msg-body">
            <MarkdownContent
              content={msg.content}
              topicId={topicId}
              agents={agents}
              works={worksList}
              compact
              onOpenFile={onOpenFile}
              onOpenWork={openWork}
              onFillComposer={onFillComposer}
              onOpenLightbox={onOpenLightbox}
            />
          </div>
        )}
        {workPreview}
        {msg.routingNote && <div className="m-msg-route-note">{msg.routingNote}</div>}
      </article>
    );
  }

  // --- Schedule Trigger Message ---
  if (msg.senderType === "schedule") {
    const schedName = msg.scheduleMeta?.scheduleName || msg.senderName || L("定时任务", "Schedule");
    const checkLineCount = msg.scheduleMeta?.checkOutput
      ? msg.scheduleMeta.checkOutput.split("\n").length
      : 0;
    return (
      <article className="m-msg-event" id={`msg-${msg.id}`}>
        <div className="m-msg-event-head">
          <span className="m-msg-event-badge">
            <Clock size={11.5} />
            <span>{L(`定时 · ${schedName}`, `Schedule · ${schedName}`)}</span>
          </span>
          {msg.scheduleMeta?.cronExpr && (
            <span className="m-msg-event-type">{msg.scheduleMeta.cronExpr}</span>
          )}
          <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
        </div>
        {msg.content && (
          <div className="m-msg-body">
            <MarkdownContent
              content={msg.content}
              topicId={topicId}
              agents={agents}
              works={worksList}
              compact
              onOpenFile={onOpenFile}
              onOpenWork={openWork}
              onFillComposer={onFillComposer}
              onOpenLightbox={onOpenLightbox}
            />
          </div>
        )}
        {workPreview}
        {msg.scheduleMeta?.checkOutput && (
          <details className="m-msg-sched-check">
            <summary>
              {L(
                `前置检查输出（${checkLineCount} 行）`,
                `Pre-check output (${checkLineCount} ${checkLineCount === 1 ? "line" : "lines"})`,
              )}
            </summary>
            <pre className="m-msg-sched-check-pre">{msg.scheduleMeta.checkOutput}</pre>
          </details>
        )}
        {msg.routingNote && <div className="m-msg-route-note">{msg.routingNote}</div>}
      </article>
    );
  }

  // --- System Message (including standalone published works / approvals / legacy decision) ---
  if (msg.senderType === "system") {
    const sysWorks = collectMessageWorkRefs(msg);
    const publisherName =
      (msg.agentId ? agentById.get(msg.agentId)?.displayName : undefined) || msg.senderName || "";
    return (
      <div className="m-msg-sys-wrap" id={`msg-${msg.id}`}>
        {msg.content && <div className="m-msg-system">{msg.content}</div>}
        {workPreview}
        {sysWorks.length > 0 && (
          <div className="msg-work-list">
            {sysWorks.map((wr) => (
              <MessageWorkCard
                key={`${wr.workId}-${wr.version}`}
                workRef={wr}
                work={worksById?.get(wr.workId)}
                onOpenWork={openWork}
                publisherName={publisherName}
              />
            ))}
          </div>
        )}
        {approval && (
          <InlineApprovalCard onFillComposer={onFillComposer}
            approval={approval}
            agents={agents}
            onResolve={onResolveApproval}
          />
        )}
        {msg.decision && (
          <div className={`m-decision-box${msg.decision.resolved ? " is-done" : ""}`}>
            <div className="m-decision-q">
              {msg.decision.resolved
                ? L(`已拍板：${msg.decision.resolved}`, `Decided: ${msg.decision.resolved}`)
                : msg.decision.question}
            </div>
            {!msg.decision.resolved && (
              <div className="m-decision-opts">
                {msg.decision.options.map((opt, idx) => (
                  <button
                    key={opt}
                    type="button"
                    className={`btn btn-sm${idx === 0 ? " primary" : " subtle"}`}
                    onClick={() => void onResolveDecision(msg.id, opt)}
                  >
                    {opt}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // --- Agent Message (Full Desktop Parity: Runtime Model/Effort Badges, Interleaved Timeline, Steer Breaks, Works, Copy, Usage) ---
  const timelineBlocks = buildMessageTimeline(msg);
  const isWaitingFirstToken = msg.status === "streaming" && timelineBlocks.length === 0;
  const trailingBlock = timelineBlocks.length > 0 ? timelineBlocks[timelineBlocks.length - 1] : null;
  const hasLiveTrailingSteps = Boolean(
    msg.status === "streaming" && trailingBlock && trailingBlock.kind === "steps",
  );
  const fallbackRuntime = agent ? resolveFormattedAgentRuntime(agent) : null;
  const msgRuntime = resolveMessageRuntime(msg.usage, agent, undefined, {
    line: runtimeMeta?.line ?? fallbackRuntime?.fullText ?? "",
    modelBadge: runtimeMeta?.modelBadge ?? fallbackRuntime?.modelShortLabel ?? (agent?.model?.trim() ?? ""),
    effortBadge: runtimeMeta?.effortBadge ?? fallbackRuntime?.effortPart ?? "",
    effortTier: runtimeMeta ? runtimeMeta.effortTier : (fallbackRuntime?.effortTier ?? null),
    effortOverridden: Boolean(runtimeMeta?.effortOverridden),
  });
  const modelLine = msgRuntime.line;
  const modelBadge = msgRuntime.modelBadge;
  const effortBadge = msgRuntime.effortBadge;
  const effortTier = msgRuntime.effortTier;
  const effortOverridden = msgRuntime.effortOverridden;

  const inTok = msg.usage?.inputTokens ?? 0;
  const outTok = msg.usage?.outputTokens ?? 0;
  const hasUsage = Boolean(msg.usage && (inTok || outTok));
  const hasMetaInfo = Boolean(msgRuntime.modelDetails.length || hasUsage);
  const agentWorkRefs = collectMessageWorkRefs(msg);

  return (
    <article className="m-msg-agent" id={`msg-${msg.id}`}>
      <div className="m-msg-agent-head">
        <div className="m-msg-agent-who">
          <span className="msg-author-group">
            {agent ? (
              <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} showHarnessCorner />
            ) : (
              <span className="m-sys-av">{L("猫", "C")}</span>
            )}
            <span className="m-msg-agent-name">
              {agent?.displayName || msg.senderName || L("系统", "System")}
            </span>
            {isLead && (
              <span
                className="m-msg-lead-ico"
                title={L("本话题统筹", "Topic lead")}
                aria-label={L("本话题统筹", "Topic lead")}
              >
                <Compass size={11.5} />
              </span>
            )}
          </span>
          <span className="msg-runtime-group">
            {modelBadge && (
              <span
                className={`runtime-model-kbd m-msg-model-kbd${msgRuntime.isRerouted ? " is-rerouted" : ""}`}
                title={msgRuntime.modelTitle || modelBadge}
              >
                {msgRuntime.isRerouted && <ArrowLeftRight size={11} aria-hidden="true" />}
                <span>{modelBadge}</span>
              </span>
            )}
            {effortBadge && (
              <span
                className={`runtime-effort-kbd is-compact${effortOverridden ? " is-overridden" : ""}`}
                data-effort-tier={effortTier ?? undefined}
                title={modelLine || effortBadge}
              >
                {effortBadge}
              </span>
            )}
          </span>
        </div>

        <div className="m-msg-agent-acts">
          <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
          {msg.status === "streaming" &&
            !isWaitingFirstToken &&
            !hasLiveTrailingSteps &&
            silentHint && <span className="m-msg-agent-time">{silentHint}</span>}
          {msg.status === "interrupted" && (
            <span className="m-msg-interrupted">{L("已中断", "Interrupted")}</span>
          )}
          {hasMetaInfo && (
            <button
              type="button"
              className={`m-msg-head-btn${infoOpen ? " is-active" : ""}`}
              aria-label={L("查看模型与用量", "View model & usage")}
              aria-expanded={infoOpen}
              onClick={() => setInfoOpen((v) => !v)}
            >
              <Info size={12.5} />
            </button>
          )}
          {msg.content?.trim() && (
            <button
              type="button"
              className={`m-msg-head-btn${copied ? " is-copied" : ""}`}
              aria-label={copied ? L("已复制", "Copied") : L("复制回复", "Copy reply")}
              onClick={() => void handleCopyText(msg.content)}
            >
              {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
            </button>
          )}
        </div>
      </div>

      {infoOpen && hasMetaInfo && (
        <div className="m-msg-info-strip">
          {msgRuntime.modelDetails.map((detail) => <span key={detail}>{detail}</span>)}
          {hasUsage && (
            <span>
              {L(
                `输入 ${inTok.toLocaleString()} · 输出 ${outTok.toLocaleString()} tokens`,
                `In ${inTok.toLocaleString()} · Out ${outTok.toLocaleString()} tokens`,
              )}
            </span>
          )}
        </div>
      )}

      {msg.routingNote && <div className="m-msg-route-note">{msg.routingNote}</div>}

      {isWaitingFirstToken && (
        <div className="m-msg-thinking">
          <WorkingIndicator size={12} />
          <span>
            {silentHint
              ? L(`正在思考… · ${silentHint}`, `Thinking… · ${silentHint}`)
              : L("正在思考…", "Thinking…")}
          </span>
        </div>
      )}

      {timelineBlocks.map((block, blockIdx) => {
        const isTrailingBlock = blockIdx === timelineBlocks.length - 1;
        if (block.kind === "steps") {
          const blockLive = msg.status === "streaming" && (isTrailingBlock || block.hasPendingTools);
          return (
            <ProcessSteps
              key={block.id}
              message={msg}
              topicId={topicId}
              agents={agents}
              drawerModelLine={modelLine}
              onOpenFile={onOpenFile}
              onOpenLightbox={onOpenLightbox}
              eventsOverride={block.events}
              includeLegacyThinking={block.includeLegacyThinking}
              streamingOverride={blockLive}
              hasBodyAfter={block.hasTrailingContent}
              showFooterMeta={block.isLastSteps}
              elapsedMs={block.elapsedMs}
              silentHint={blockLive ? silentHint : undefined}
            />
          );
        }
        if (block.kind === "steer") {
          const steerLabel = block.senderName
            ? L(`${block.senderName} 插话`, `${block.senderName} steered`)
            : L("中途插话", "Mid-turn steer");
          return (
            <div key={block.id} className="m-steer-break">
              <span className="m-steer-rule" aria-hidden="true" />
              <span className="m-steer-chip">
                <CornerDownRight size={11} />
                <span>{steerLabel}</span>
                {block.preview && (
                  <span className="m-steer-preview">
                    {L(`「${block.preview}」`, `“${block.preview}”`)}
                  </span>
                )}
              </span>
              <span className="m-steer-rule" aria-hidden="true" />
            </div>
          );
        }
        const showCaret = msg.status === "streaming" && isTrailingBlock;
        return (
          <div key={block.id} className={`m-msg-body${showCaret ? " is-streaming" : ""}`}>
            <MarkdownContent
              content={block.text}
              topicId={topicId}
              agents={agents}
              works={worksList}
              streaming={showCaret}
              onOpenFile={onOpenFile}
              onOpenWork={openWork}
              onFillComposer={onFillComposer}
              onOpenLightbox={onOpenLightbox}
            />
          </div>
        );
      })}

      {workPreview}
      {agentWorkRefs.length > 0 && (
        <div className="msg-work-list">
          {agentWorkRefs.map((wr) => (
            <MessageWorkCard
              key={`${wr.workId}-${wr.version}`}
              workRef={wr}
              work={worksById?.get(wr.workId)}
              onOpenWork={openWork}
            />
          ))}
        </div>
      )}

      {approval && (
        <InlineApprovalCard onFillComposer={onFillComposer}
          approval={approval}
          agents={agents}
          onResolve={onResolveApproval}
        />
      )}

      {msg.decision && (
        <div className={`m-decision-box${msg.decision.resolved ? " is-done" : ""}`}>
          <div className="m-decision-q">
            {msg.decision.resolved
              ? L(`已拍板：${msg.decision.resolved}`, `Decided: ${msg.decision.resolved}`)
              : msg.decision.question}
          </div>
          {!msg.decision.resolved && (
            <div className="m-decision-opts">
              {msg.decision.options.map((opt, idx) => (
                <button
                  key={opt}
                  type="button"
                  className={`btn btn-sm${idx === 0 ? " primary" : " subtle"}`}
                  onClick={() => void onResolveDecision(msg.id, opt)}
                >
                  {opt}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {msg.errorText && <div className="msg-error">{msg.errorText}</div>}
    </article>
  );
});

export interface MobileDmGroupRowProps {
  messages: Message[];
  topicId: string;
  agents: Agent[];
  agentById: Map<string, Agent>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
  onSelectTopic: (topicId: string) => void;
}

export const MobileDmGroupRow = memo(function MobileDmGroupRow({
  messages,
  topicId,
  agents,
  agentById,
  onOpenFile,
  onFillComposer,
  onSelectTopic,
}: MobileDmGroupRowProps) {
  const { L } = useI18n();
  const pairNames: string[] = [];
  const seenIds = new Set<string>();
  const peerTopicLabels: string[] = [];
  const seenPeerTopics = new Set<string>();
  for (const dm of messages) {
    for (const id of [dm.agentId, dm.recipientAgentId]) {
      if (id && !seenIds.has(id)) {
        seenIds.add(id);
        pairNames.push(agentById.get(id)?.displayName ?? id);
      }
    }
    if (dm.peerTopicId && !seenPeerTopics.has(dm.peerTopicId)) {
      seenPeerTopics.add(dm.peerTopicId);
      peerTopicLabels.push(dm.peerTopicTitle || dm.peerTopicId);
    }
  }
  const streaming = messages.some((dm) => dm.status === "streaming");
  const lastDM = messages[messages.length - 1];
  const preview = lastDM?.content ? summarizeDMPreview(lastDM.content) : "";
  const foldTitle =
    peerTopicLabels.length > 0
      ? peerTopicLabels.length === 1
        ? L(
            `跨话题私聊 · ${peerTopicLabels[0]} · ${messages.length} 条`,
            `Cross-topic DM · ${peerTopicLabels[0]} · ${messages.length}`,
          )
        : L(
            `跨话题私聊了 ${messages.length} 条`,
            `${messages.length} cross-topic DMs`,
          )
      : L(
          `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "同伴"} 私聊了 ${messages.length} 条`,
          `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "Peers"} · ${messages.length} ${messages.length === 1 ? "DM" : "DMs"}`,
        );

  return (
    <details className="m-dm-fold">
      <summary>
        <ChevronRight size={13} className="m-dm-chev" />
        <MessageSquare size={12} className="m-dm-ico" />
        <span className="m-dm-title">{foldTitle}</span>
        {streaming && <span className="m-dm-live">{L("沟通中…", "Chatting…")}</span>}
        {preview && <span className="m-dm-preview">· {preview}</span>}
      </summary>
      <div className="m-dm-list">
        {messages.map((dm) => {
          const fromName =
            (dm.agentId ? agentById.get(dm.agentId)?.displayName : undefined) ??
            dm.senderName ??
            dm.agentId ??
            L("成员", "Member");
          const toName = dm.recipientAgentId
            ? agentById.get(dm.recipientAgentId)?.displayName ?? dm.recipientAgentId
            : "";
          const peerLabel = dm.peerTopicTitle || dm.peerTopicId || "";
          return (
            <div key={dm.id} className="m-dm-item">
              <div className="m-dm-item-head">
                <span className="m-dm-item-who">
                  {dm.peerDirection === "in" && dm.peerTopicId && (
                    <button
                      type="button"
                      className="m-dm-peer-btn"
                      onClick={() => onSelectTopic(dm.peerTopicId!)}
                    >
                      {peerLabel}
                    </button>
                  )}
                  <span>
                    {fromName}
                    {toName ? ` → ${toName}` : ""}
                  </span>
                  {dm.peerDirection === "out" && dm.peerTopicId && (
                    <button
                      type="button"
                      className="m-dm-peer-btn"
                      onClick={() => onSelectTopic(dm.peerTopicId!)}
                    >
                      {peerLabel}
                    </button>
                  )}
                </span>
                <span className="m-msg-agent-time">{formatMsgTime(dm.createdAt)}</span>
              </div>
              {dm.content && (
                <div className="m-dm-item-body">
                  <MarkdownContent
                    content={dm.content}
                    topicId={topicId}
                    agents={agents}
                    streaming={dm.status === "streaming"}
                    compact
                    onOpenFile={onOpenFile}
                    onFillComposer={onFillComposer}
                  />
                </div>
              )}
              {dm.errorText && <div className="msg-error">{msgErrorText(dm.errorText)}</div>}
            </div>
          );
        })}
      </div>
    </details>
  );
});

function msgErrorText(err: string): string {
  return err.trim();
}
