import {
  ArrowLeftRight,
  Check,
  ChevronRight,
  Clock,
  Compass,
  Copy,
  CornerDownRight,
  CornerUpLeft,
  Download,
  ExternalLink,
  FileText,
  GitBranch,
  Info,
  LogIn,
  MessageSquare,
  Users,
  Webhook,
} from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { STATUS_META, type ActiveAgentState, type Agent, type Approval, type Attachment, type Message, type Topic, type Work, type WorkCardRef } from "../lib/api";
import { formatLocaleTag, tr, useI18n } from "../lib/i18n";
import { openWebLink } from "../lib/openRouter";
import { resolveAgentLastEventMs } from "../lib/agentSilence";
import { useAgentSilenceHint } from "../lib/useAgentSilenceHint";
import { WorkingIndicator } from "./WorkingIndicator";
import {
  copyImageUrlToClipboard,
  getAttachmentCopyText,
  getUserPrimaryCopyMode,
  writeTextToClipboard,
} from "../lib/messageCopy";
import { buildMessageTimeline } from "../lib/messageTimeline";
import type { EffortTier } from "../lib/topicEffort";
import {
  AVATAR_SIZE,
  AgentAvatar,
  getHarnessInfo,
  resolveFormattedAgentRuntime,
  resolveMessageRuntime,
} from "./AgentAvatar";
import "./ChatTimelineRow.css";
import { useFileActions } from "./FileContextMenu";
import type { HarnessLoginRequest } from "./HarnessLoginModal";
import { InlineApprovalCard } from "./InlineApprovalCard";
import { MessageWorkCard, type OpenWork } from "./MessageWorkCard";
import { ProcessSteps } from "./ProcessSteps";
import { DEFAULT_REPLY_FOLD_MODE, isSettled, type ReplyFoldMode } from "../lib/messageFold";
import { CollapsibleMessageBody } from "./CollapsibleMessageBody";
import { HandoffNotice } from "./HandoffNotice";
import { MarkdownContent } from "./markdown/MarkdownContent";

export type TimelineItem =
  | { kind: "message"; message: Message; workRefs?: WorkCardRef[] }
  | { kind: "dm_group"; id: string; messages: Message[] };

function isAuthErrorText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    text.includes("登录或鉴权失效") ||
    lower.includes("not signed in") ||
    lower.includes("not logged in") ||
    lower.includes("not authenticated") ||
    lower.includes("authentication required") ||
    lower.includes("authentication failed") ||
    lower.includes("auth token is invalid") ||
    lower.includes("unauthorized")
  );
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString(formatLocaleTag(), { hour: "2-digit", minute: "2-digit" });
}

function summarizeDMPreview(text: string): string {
  const first = text.replace(/\s+/g, " ").trim();
  if (first.length <= 36) return first;
  return `${first.slice(0, 36)}…`;
}

function summarizeReplySnippet(m: Message): string {
  const compact = m.content.replace(/\s+/g, " ").trim();
  if (compact) {
    if (compact.length <= 44) return compact;
    return `${compact.slice(0, 44)}…`;
  }
  const atts = m.attachments ?? [];
  if (atts.length > 0) {
    const names = atts.map((a) => a.name).join(tr("、", ", "));
    const label = tr(`[附件: ${names}]`, `[Attachments: ${names}]`);
    return label.length <= 44 ? label : `${label.slice(0, 44)}…`;
  }
  return "";
}

function formatAttSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

interface TimelineDmGroupRowProps {
  groupId: string;
  messages: Message[];
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  works?: readonly Work[];
  highlightedDmId: string | null;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer: (text: string) => void;
  onSelectTopic?: (topicId: string) => void;
}

function areDmMessagesEqual(a: readonly Message[], b: readonly Message[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export const TimelineDmGroupRow = memo(
  function TimelineDmGroupRow({
    groupId,
    messages,
    topicId,
    agents,
    agentMap,
    works,
    highlightedDmId,
    onOpenFile,
    onOpenWork,
    onFillComposer,
    onSelectTopic,
  }: TimelineDmGroupRowProps) {
    const { L } = useI18n();
    const pairNames: string[] = [];
    const seenIds = new Set<string>();
    const peerTopicLabels: string[] = [];
    const seenPeerTopics = new Set<string>();
    for (const dm of messages) {
      for (const id of [dm.agentId, dm.recipientAgentId]) {
        if (id && !seenIds.has(id)) {
          seenIds.add(id);
          pairNames.push(agentMap.get(id)?.displayName ?? id);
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
    const hasCrossTopic = peerTopicLabels.length > 0;
    const isFriendGroup = messages.some(
      (dm) => dm.peerTopicId?.startsWith("friend:") || dm.eventMeta?.eventType === "friend_message",
    );
    const foldTitle = isFriendGroup
      ? peerTopicLabels.length === 1
        ? L(
            `猫猫好友串门 · ${peerTopicLabels[0]} · ${messages.length} 条`,
            `Cat Friend · ${peerTopicLabels[0]} · ${messages.length}`,
          )
        : L(`猫猫好友串门 · ${messages.length} 条`, `Cat Friends · ${messages.length}`)
      : hasCrossTopic
        ? peerTopicLabels.length === 1
          ? L(
              `跨话题私聊 · ${peerTopicLabels[0]} · ${messages.length} 条`,
              `Cross-topic DM · ${peerTopicLabels[0]} · ${messages.length}`,
            )
          : L(`跨话题私聊了 ${messages.length} 条`, `${messages.length} cross-topic DMs`)
        : L(
            `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "同伴"} 私聊了 ${messages.length} 条`,
            `${pairNames.length > 0 ? pairNames.join(" ↔ ") : "Peers"} · ${messages.length} DMs`,
          );

    return (
      <details className="dm-fold" data-scroll-anchor={groupId}>
        <summary>
          <ChevronRight size={13} className="dm-chevron" />
          {isFriendGroup ? (
            <Users size={12.5} className="dm-icon" />
          ) : (
            <MessageSquare size={12.5} className="dm-icon" />
          )}
          <span className="dm-title">{foldTitle}</span>
          {streaming && <span className="dm-live">{L("沟通中…", "Chatting…")}</span>}
          {preview && <span className="dm-preview">· {preview}</span>}
        </summary>
        <div className="dm-list">
          {messages.map((dm) => {
            const fromName =
              (dm.agentId ? agentMap.get(dm.agentId)?.displayName : undefined) ??
              dm.senderName ??
              dm.agentId ??
              L("成员", "Member");
            const toName = dm.recipientAgentId
              ? agentMap.get(dm.recipientAgentId)?.displayName ?? dm.recipientAgentId
              : "";
            const peerLabel = dm.peerTopicTitle || dm.peerTopicId || "";
            const isFriendDM = dm.peerTopicId?.startsWith("friend:") || dm.eventMeta?.eventType === "friend_message";
            const peerChip =
              dm.peerTopicId && peerLabel ? (
                onSelectTopic && !isFriendDM ? (
                  <button
                    type="button"
                    className="dm-peer-topic"
                    title={L(`跳转到话题「${peerLabel}」`, `Open topic "${peerLabel}"`)}
                    onClick={() => onSelectTopic(dm.peerTopicId!)}
                  >
                    {peerLabel}
                  </button>
                ) : (
                  <span className="dm-peer-topic">{peerLabel}</span>
                )
              ) : null;
            return (
              <div
                className={`dm-item${highlightedDmId === dm.id ? " is-jump-highlight" : ""}`}
                id={`msg-${dm.id}`}
                key={dm.id}
              >
                <div className="dm-item-head">
                  <span className="dm-item-who">
                    {dm.peerDirection === "in" && peerChip}
                    {fromName}
                    {toName ? " → " : ""}
                    {dm.peerDirection === "out" && peerChip}
                    {toName}
                  </span>
                  <span className="msg-meta">{formatTime(dm.createdAt)}</span>
                  {dm.status === "streaming" && (
                    <span className="msg-meta" style={{ color: "var(--blue)" }}>
                      {L("回复中…", "Replying…")}
                    </span>
                  )}
                </div>
                {dm.content && (
                  <div className="dm-item-body">
                    <MarkdownContent
                      content={dm.content}
                      topicId={topicId}
                      agents={agents}
                      works={works}
                      streaming={dm.status === "streaming"}
                      compact
                      onOpenFile={onOpenFile}
                      onOpenWork={onOpenWork}
                      onFillComposer={onFillComposer}
                    />
                  </div>
                )}
                {dm.errorText && <div className="msg-error">{dm.errorText}</div>}
              </div>
            );
          })}
        </div>
      </details>
    );
  },
  (prev, next) =>
    prev.groupId === next.groupId &&
    prev.topicId === next.topicId &&
    prev.agents === next.agents &&
    prev.agentMap === next.agentMap &&
    prev.works === next.works &&
    prev.highlightedDmId === next.highlightedDmId &&
    prev.onOpenFile === next.onOpenFile &&
    prev.onOpenWork === next.onOpenWork &&
    prev.onFillComposer === next.onFillComposer &&
    prev.onSelectTopic === next.onSelectTopic &&
    areDmMessagesEqual(prev.messages, next.messages),
);

function MessageInfo({ className, children }: { className: string; children: React.ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const wrap = ref.current;
    const pop = wrap?.querySelector<HTMLElement>(".msg-info-pop");
    const timeline = wrap?.closest(".timeline");
    if (!open || !wrap || !pop || !timeline) return;
    const position = () => {
      const bounds = timeline.getBoundingClientRect();
      const anchor = wrap.getBoundingClientRect();
      pop.style.maxWidth = Math.max(120, Math.min(380, bounds.width - 40)) + "px";
      const left = Math.max(bounds.left + 20, Math.min(anchor.left, bounds.right - 20 - pop.offsetWidth));
      pop.style.left = left - anchor.left + "px";
      pop.classList.toggle("is-below", anchor.top - bounds.top < pop.offsetHeight + 10);
    };
    position();
    const observer = new ResizeObserver(position);
    observer.observe(timeline);
    observer.observe(pop);
    timeline.addEventListener("scroll", position, { passive: true });
    return () => {
      observer.disconnect();
      timeline.removeEventListener("scroll", position);
    };
  }, [open]);

  return (
    <span
      ref={ref}
      className={className}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={(e) => setOpen(e.currentTarget.matches(":focus-within"))}
      onFocus={() => setOpen(true)}
      onBlur={(e) => setOpen(e.currentTarget.matches(":hover"))}
    >
      {children}
    </span>
  );
}

interface TimelineMessageRowProps {
  replyFoldMode?: ReplyFoldMode;
  searchHit: boolean;
  currentTurn: boolean;
  firstUnreadView?: boolean;
  onToggleBody: () => void;
  message: Message;
  workRefs?: WorkCardRef[];
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  runtimeModelLine?: string;
  runtimeModelBadge?: string;
  runtimeEffortBadge?: string;
  runtimeEffortTier?: EffortTier | null;
  runtimeEffortOverridden?: boolean;
  agentRuntimeState?: ActiveAgentState;
  works?: readonly Work[];
  worksById?: Map<string, Work>;
  triggerMsg?: Message;
  directlyFollowsTrigger: boolean;
  isLead: boolean;
  isHighlighted: boolean;
  isCopied: boolean;
  canRequestLogin: boolean;
  onOpenFile: (fileRef: string) => void;
  onFillComposer: (text: string) => void;
  onSendFromVisual: (text: string) => void;
  onCopyContent: (msgId: string, text: string) => void;
  onCopyUserMessage?: (message: Message) => void;
  onReuseUserMessage?: (message: Message) => void;
  onJumpToMessage: (targetId: string) => void;
  onResolveDecision: (msgId: string, option: string) => Promise<void>;
  approval?: Approval;
  onResolveApproval?: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenWork: OpenWork;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  spawnedTopics?: Topic[];
  onSpawnFromMessage?: (message: Message) => void;
  onSelectTopic?: (topicId: string) => void;
}

export const TimelineMessageRow = memo(function TimelineMessageRow({
  replyFoldMode = DEFAULT_REPLY_FOLD_MODE,
  searchHit,
  currentTurn,
  firstUnreadView = false,
  onToggleBody,
  message: m,
  workRefs = [],
  topicId,
  agents,
  agentMap,
  runtimeModelLine,
  runtimeModelBadge,
  runtimeEffortBadge,
  runtimeEffortTier,
  runtimeEffortOverridden = false,
  agentRuntimeState,
  works,
  worksById,
  triggerMsg,
  directlyFollowsTrigger,
  isLead,
  isHighlighted,
  isCopied,
  canRequestLogin,
  onOpenFile,
  onFillComposer,
  onSendFromVisual,
  onCopyContent,
  onCopyUserMessage,
  onReuseUserMessage,
  onJumpToMessage,
  onResolveDecision,
  approval,
  onResolveApproval,
  onOpenWork,
  onOpenLightbox,
  onRequestHarnessLogin,
  spawnedTopics,
  onSpawnFromMessage,
  onSelectTopic,
}: TimelineMessageRowProps) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [copiedAttId, setCopiedAttId] = useState<string | null>(null);
  const attCopyTimerRef = useRef<number | null>(null);
  const isAgentStreaming = m.senderType === "agent" && m.status === "streaming";
  const agentLastEventMs = isAgentStreaming
    ? resolveAgentLastEventMs(agentRuntimeState, m)
    : null;
  const silentHint = useAgentSilenceHint(isAgentStreaming, agentLastEventMs);

  useEffect(() => {
    return () => {
      if (attCopyTimerRef.current !== null) {
        window.clearTimeout(attCopyTimerRef.current);
      }
    };
  }, []);

  const flashAttachmentCopied = useCallback((attId: string) => {
    setCopiedAttId(attId);
    if (attCopyTimerRef.current !== null) {
      window.clearTimeout(attCopyTimerRef.current);
    }
    attCopyTimerRef.current = window.setTimeout(() => {
      setCopiedAttId((curr) => (curr === attId ? null : curr));
    }, 1200);
  }, []);

  const handleCopyImageAttachment = useCallback(
    async (att: Attachment) => {
      let copied = false;
      if (att.url) {
        try {
          copied = await copyImageUrlToClipboard(att.url);
        } catch {
          copied = false;
        }
      }
      if (!copied) {
        copied = await writeTextToClipboard(getAttachmentCopyText(att));
      }
      if (copied) {
        flashAttachmentCopied(att.id);
      }
    },
    [flashAttachmentCopied],
  );

  const handleCopyFileAttachment = useCallback(
    async (att: Attachment) => {
      const copied = await writeTextToClipboard(getAttachmentCopyText(att));
      if (copied) {
        flashAttachmentCopied(att.id);
      }
    },
    [flashAttachmentCopied],
  );

  if (m.senderType === "user") {
    const atts: Attachment[] = m.attachments ?? [];
    const imgAtts = atts.filter((a) => a.isImage && a.url);
    const fileAtts = atts.filter((a) => !a.isImage || !a.url);
    const copyMode = getUserPrimaryCopyMode(m.content, atts);
    const hasAttachments = atts.length > 0;
    const primaryCopyTitle =
      copyMode === "single-image"
        ? L("复制图片", "Copy image")
        : copyMode === "composite"
          ? L("复制文字与附件路径", "Copy text and attachment paths")
          : L("复制消息", "Copy message");
    return (
      <div
        className={`msg-block${isHighlighted ? " is-jump-highlight" : ""}`}
        id={`msg-${m.id}`}
        data-scroll-anchor={m.id}
      >
        <div className="msg-user-row">
          {(copyMode !== "none" || (hasAttachments && Boolean(onReuseUserMessage)) || Boolean(onSpawnFromMessage)) && (
            <div className={`msg-user-actions${isCopied ? " is-copied" : ""}`}>
              {onSpawnFromMessage && (
                <button
                  type="button"
                  className="msg-icon-btn"
                  title={L("从此消息开子话题", "Spawn subtopic from this message")}
                  aria-label={L("从此消息开子话题", "Spawn subtopic from this message")}
                  onClick={() => onSpawnFromMessage(m)}
                >
                  <GitBranch size={13} />
                </button>
              )}
              {hasAttachments && onReuseUserMessage && (
                <button
                  type="button"
                  className="msg-icon-btn"
                  title={L("带附件装入输入框", "Load message & attachments into composer")}
                  aria-label={L("带附件装入输入框", "Load message & attachments into composer")}
                  onClick={() => onReuseUserMessage(m)}
                >
                  <CornerUpLeft size={13} />
                </button>
              )}
              {copyMode !== "none" && (
                <button
                  type="button"
                  className={`msg-icon-btn${isCopied ? " is-copied" : ""}`}
                  title={isCopied ? L("已复制", "Copied") : primaryCopyTitle}
                  aria-label={isCopied ? L("已复制", "Copied") : primaryCopyTitle}
                  onClick={() => {
                    if (onCopyUserMessage) {
                      onCopyUserMessage(m);
                    } else {
                      onCopyContent(m.id, m.content);
                    }
                  }}
                >
                  {isCopied ? <Check size={13} /> : <Copy size={13} />}
                </button>
              )}
            </div>
          )}
          <div className="msg-user">
            {imgAtts.length > 0 && (
              <div className={`msg-att-imgs${imgAtts.length === 1 ? " is-single" : ""}`}>
                {imgAtts.map((a) => {
                  const isAttCopied = copiedAttId === a.id;
                  return (
                    <div key={a.id} className="msg-att-img-wrap">
                      <button
                        type="button"
                        className="msg-att-img-btn"
                        title={`${a.name} (${formatAttSize(a.size)})`}
                        onClick={() => onOpenLightbox({ src: a.url!, alt: a.name, fileRef: a.path })}
                        onContextMenu={(e) => {
                          if (!a.path || !fileActions) return;
                          const downloadHref = a.url
                            ? `${a.url}${a.url.includes("?") ? "&" : "?"}download=1`
                            : undefined;
                          fileActions.openContextMenu(e, {
                            fileRef: a.path,
                            label: a.name,
                            imageSrc: a.url,
                            downloadUrl: downloadHref,
                            onOpenLightbox: () =>
                              onOpenLightbox({ src: a.url!, alt: a.name, fileRef: a.path }),
                          });
                        }}
                      >
                        <img src={a.url} alt={a.name} loading="lazy" />
                      </button>
                      <button
                        type="button"
                        className={`msg-att-img-copy${isAttCopied ? " is-copied" : ""}`}
                        title={isAttCopied ? L("已复制图片", "Image copied") : L(`复制图片 ${a.name}`, `Copy image ${a.name}`)}
                        aria-label={isAttCopied ? L("已复制图片", "Image copied") : L(`复制图片 ${a.name}`, `Copy image ${a.name}`)}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCopyImageAttachment(a);
                        }}
                      >
                        {isAttCopied ? <Check size={12.5} /> : <Copy size={12.5} />}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
            {fileAtts.length > 0 && (
              <div className="msg-att-files">
                {fileAtts.map((a) => {
                  const canOpenInViewer = Boolean(a.path);
                  const isAttCopied = copiedAttId === a.id;
                  const downloadHref = a.url
                    ? `${a.url}${a.url.includes("?") ? "&" : "?"}download=1`
                    : undefined;
                  return (
                    <div
                      key={a.id}
                      className="msg-att-chip"
                      onContextMenu={(e) => {
                        if (!a.path || !fileActions) return;
                        fileActions.openContextMenu(e, {
                          fileRef: a.path,
                          label: a.name,
                          downloadUrl: downloadHref,
                        });
                      }}
                    >
                      <button
                        type="button"
                        className="msg-att-chip-main"
                        title={
                          canOpenInViewer
                            ? L(`点击打开 ${a.name}（右键更多操作）`, `Open ${a.name} (right-click for more)`)
                            : `${a.name} (${formatAttSize(a.size)})`
                        }
                        onClick={() => {
                          if (canOpenInViewer && a.path) {
                            onOpenFile(a.path);
                          } else if (a.url) {
                            void openWebLink(a.url, { allowLocalPath: true });
                          }
                        }}
                      >
                        <FileText size={13} className="msg-att-chip-ico" />
                        <span className="msg-att-chip-name">{a.name}</span>
                        <span className="msg-att-chip-meta">
                          {a.lines && a.lines > 0 ? L(`${a.lines} 行`, `${a.lines} lines`) : formatAttSize(a.size)}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={`msg-att-chip-copy${isAttCopied ? " is-copied" : ""}`}
                        title={
                          isAttCopied
                            ? L("已复制路径", "Path copied")
                            : a.path
                              ? L("复制文件路径", "Copy file path")
                              : L("复制文件名", "Copy file name")
                        }
                        aria-label={
                          isAttCopied
                            ? L("已复制路径", "Path copied")
                            : a.path
                              ? L("复制文件路径", "Copy file path")
                              : L("复制文件名", "Copy file name")
                        }
                        onClick={() => void handleCopyFileAttachment(a)}
                      >
                        {isAttCopied ? <Check size={12} /> : <Copy size={12} />}
                      </button>
                      {downloadHref && (
                        <a
                          href={downloadHref}
                          download={a.name}
                          className="msg-att-chip-dl"
                          title={L("下载文件", "Download file")}
                        >
                          <Download size={12} />
                        </a>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {m.content && (
              <MarkdownContent
                content={m.content}
                topicId={topicId}
                agents={agents}
                works={works}
                compact
                onOpenFile={onOpenFile}
                onOpenWork={onOpenWork}
                onOpenLightbox={onOpenLightbox}
              />
            )}
          </div>
        </div>
        {m.routingNote && <div className="msg-user-note">{m.routingNote}</div>}
        {spawnedTopics && spawnedTopics.length > 0 && (
          <div className="msg-spawned-links is-user">
            {spawnedTopics.map((st) => {
              const meta = STATUS_META[st.status] ?? STATUS_META.idle;
              return (
                <button
                  key={st.id}
                  type="button"
                  className="msg-spawned-link"
                  title={L(`进入子话题「${st.title}」`, `Open subtopic "${st.title}"`)}
                  onClick={() => onSelectTopic?.(st.id)}
                >
                  <CornerDownRight size={11.5} className="msg-spawned-ico" />
                  {st.status === "working" ? (
                    <WorkingIndicator size={11} />
                  ) : (
                    <span className="dot" style={{ background: meta.color }} />
                  )}
                  <span className="msg-spawned-title">{st.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (m.senderType === "event") {
    const isFriendMsg = m.eventMeta?.eventType === "friend_message";
    const srcLabel = m.eventMeta?.sourceName || m.eventMeta?.sourceId || m.senderName || L("外部事件", "External Event");
    const evType = isFriendMsg ? L("外部好友猫", "Cat Friend") : m.eventMeta?.eventType;
    const evUrl = m.eventMeta?.url;
    return (
      <article
        className={`msg-event${isHighlighted ? " is-jump-highlight" : ""}`}
        id={`msg-${m.id}`}
        data-scroll-anchor={m.id}
      >
        <div className="msg-event-head">
          <span className="msg-event-badge">
            {isFriendMsg ? <Users size={12} /> : <Webhook size={12} />}
            <span>{srcLabel}</span>
          </span>
          {evType && <span className="msg-event-type">{evType}</span>}
          {m.eventMeta?.local && <span className="msg-event-tag">{L("本机", "Local")}</span>}
          {evUrl && (
            <a
              className="msg-event-link"
              href={evUrl}
              target="_blank"
              rel="noreferrer"
              title={L(`${evUrl}（右键更多操作）`, `${evUrl} (right-click for more)`)}
              onContextMenu={(e) => {
                fileActions?.openLinkContextMenu(e, {
                  url: evUrl,
                  label: L("来源链接", "Source link"),
                });
              }}
            >
              <span>{L("来源链接", "Source link")}</span>
              <ExternalLink size={11} />
            </a>
          )}
          <span className="msg-event-time">{formatTime(m.createdAt)}</span>
        </div>
        {m.content && (
          <div className="msg-event-body">
            <MarkdownContent
              content={m.content}
              topicId={topicId}
              agents={agents}
              works={works}
              compact
              onOpenFile={onOpenFile}
              onOpenWork={onOpenWork}
              onOpenLightbox={onOpenLightbox}
            />
          </div>
        )}
        {m.routingNote && <div className="msg-event-note">{m.routingNote}</div>}
      </article>
    );
  }

  if (m.senderType === "schedule") {
    const schedName = m.scheduleMeta?.scheduleName || m.senderName || L("定时任务", "Schedule");
    return (
      <article
        className={`msg-event${isHighlighted ? " is-jump-highlight" : ""}`}
        id={`msg-${m.id}`}
        data-scroll-anchor={m.id}
      >
        <div className="msg-event-head">
          <span className="msg-event-badge">
            <Clock size={12} />
            <span>{L("定时任务", "Schedule")} · {schedName}</span>
          </span>
          {m.scheduleMeta?.cronExpr && (
            <span className="msg-event-type">{m.scheduleMeta.cronExpr}</span>
          )}
          {m.scheduleMeta?.manual && <span className="msg-event-tag">{L("手动触发", "Manual")}</span>}
          <span className="msg-event-time">{formatTime(m.createdAt)}</span>
        </div>
        {m.content && (
          <div className="msg-event-body">
            <MarkdownContent
              content={m.content}
              topicId={topicId}
              agents={agents}
              works={works}
              compact
              onOpenFile={onOpenFile}
              onOpenWork={onOpenWork}
              onOpenLightbox={onOpenLightbox}
            />
          </div>
        )}
        {m.scheduleMeta?.checkOutput && (
          <details className="msg-sched-check">
            <summary>
              {L(
                `前置检查输出（${m.scheduleMeta.checkOutput.split("\n").length} 行）`,
                `Pre-check output (${m.scheduleMeta.checkOutput.split("\n").length} lines)`,
              )}
            </summary>
            <pre className="msg-sched-check-pre">{m.scheduleMeta.checkOutput}</pre>
          </details>
        )}
        {m.routingNote && <div className="msg-event-note">{m.routingNote}</div>}
      </article>
    );
  }

  if (m.senderType === "system") {
    const publisherName =
      (m.agentId ? agentMap.get(m.agentId)?.displayName : undefined) || m.senderName || "";
    return (
      <div
        className={`msg-block${isHighlighted ? " is-jump-highlight" : ""}`}
        id={`msg-${m.id}`}
        data-scroll-anchor={m.id}
      >
        {m.content && <div className="msg-system">{m.content}</div>}
        {workRefs.length > 0 && (
          <div className="msg-work-list">
            {workRefs.map((wr) => (
              <MessageWorkCard
                key={wr.workId}
                workRef={wr}
                work={worksById?.get(wr.workId)}
                publisherName={publisherName}
                onOpenWork={onOpenWork}
              />
            ))}
          </div>
        )}
        {approval && onResolveApproval && (
          <InlineApprovalCard approval={approval} agents={agents} onResolve={onResolveApproval} />
        )}
        {m.decision && (
          <div
            className={`decision-box${m.decision.resolved ? " is-done" : ""}`}
            style={{ marginLeft: 0 }}
          >
            <div className="decision-q">
              {m.decision.resolved ? L(`已拍板：${m.decision.resolved}`, `Decided: ${m.decision.resolved}`) : m.decision.question}
            </div>
            {!m.decision.resolved && (
              <div className="decision-opts">
                {m.decision.options.map((opt, idx) => (
                  <button
                    key={opt}
                    type="button"
                    className={`btn${idx === 0 ? " primary" : ""}`}
                    onClick={() => void onResolveDecision(m.id, opt)}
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

  const ag = m.agentId ? agentMap.get(m.agentId) : undefined;
  const timelineBlocks = buildMessageTimeline(m);
  const isWaitingFirstToken = m.status === "streaming" && timelineBlocks.length === 0;
  const trailingBlock = timelineBlocks.length > 0 ? timelineBlocks[timelineBlocks.length - 1] : null;
  const hasLiveTrailingSteps = Boolean(
    m.status === "streaming" && trailingBlock && trailingBlock.kind === "steps",
  );
  const inTok = m.usage?.inputTokens ?? 0;
  const outTok = m.usage?.outputTokens ?? 0;
  const hasUsage = Boolean(m.usage && (inTok || outTok));
  const fallbackRuntime = ag ? resolveFormattedAgentRuntime(ag) : null;
  const msgRuntime = resolveMessageRuntime(m.usage, ag, undefined, {
    line: runtimeModelLine ?? fallbackRuntime?.fullText ?? "",
    modelBadge: runtimeModelBadge ?? fallbackRuntime?.modelShortLabel ?? (ag?.model?.trim() ?? ""),
    effortBadge: runtimeEffortBadge ?? fallbackRuntime?.effortPart ?? "",
    effortTier:
      runtimeEffortTier !== undefined ? runtimeEffortTier : (fallbackRuntime?.effortTier ?? null),
    effortOverridden: Boolean(runtimeEffortOverridden),
  });
  const resolvedModelBadge = msgRuntime.modelBadge;
  const resolvedEffortBadge = msgRuntime.effortBadge;
  const resolvedEffortTier = msgRuntime.effortTier;
  const resolvedEffortOverridden = msgRuntime.effortOverridden;
  const modelLine = msgRuntime.line;
  const drawerModelLine = msgRuntime.isRerouted
    ? L(
        `${msgRuntime.line}（原请求 ${msgRuntime.requestedModelLabel}）`,
        `${msgRuntime.line} (requested ${msgRuntime.requestedModelLabel})`,
      )
    : msgRuntime.line;
  const hasMetaInfo = Boolean(msgRuntime.modelDetails.length || hasUsage);
  const isSelfContinuation = Boolean(
    triggerMsg &&
      triggerMsg.senderType === "agent" &&
      m.agentId &&
      triggerMsg.agentId === m.agentId,
  );
  const showReplyRef = Boolean(
    triggerMsg &&
      !directlyFollowsTrigger &&
      triggerMsg.channel !== "dm" &&
      (triggerMsg.senderType === "user" ||
        triggerMsg.senderType === "agent" ||
        triggerMsg.senderType === "event" ||
        triggerMsg.senderType === "schedule") &&
      (isSelfContinuation ||
        triggerMsg.content.trim().length > 0 ||
        (triggerMsg.attachments?.length ?? 0) > 0),
  );
  const replyRefPrefix =
    triggerMsg?.senderType === "agent"
      ? isSelfContinuation
        ? L("接续前段", "Continuing")
        : L(
            `回复 ${
              (triggerMsg.agentId ? agentMap.get(triggerMsg.agentId)?.displayName : undefined) ??
              triggerMsg.senderName ??
              triggerMsg.agentId ??
              "成员"
            }`,
            `Replying to ${
              (triggerMsg.agentId ? agentMap.get(triggerMsg.agentId)?.displayName : undefined) ??
              triggerMsg.senderName ??
              triggerMsg.agentId ??
              "Member"
            }`,
          )
      : triggerMsg?.senderType === "event"
        ? L(
            `响应 ${
              triggerMsg.eventMeta?.sourceName ||
              triggerMsg.eventMeta?.sourceId ||
              triggerMsg.senderName ||
              "外部事件"
            }`,
            `Responding to ${
              triggerMsg.eventMeta?.sourceName ||
              triggerMsg.eventMeta?.sourceId ||
              triggerMsg.senderName ||
              "External Event"
            }`,
          )
        : triggerMsg?.senderType === "schedule"
          ? L(
              `执行 ${triggerMsg.scheduleMeta?.scheduleName || triggerMsg.senderName || "定时任务"}`,
              `Running ${triggerMsg.scheduleMeta?.scheduleName || triggerMsg.senderName || "Schedule"}`,
            )
          : L("回复", "Replying to");
  const replyRefSnippet = triggerMsg ? summarizeReplySnippet(triggerMsg) : "";
  const replyRefLabel = replyRefSnippet
    ? L(`${replyRefPrefix}「${replyRefSnippet}」`, `${replyRefPrefix} "${replyRefSnippet}"`)
    : isSelfContinuation && triggerMsg
      ? L(`接续 ${formatTime(triggerMsg.createdAt)} 的执行`, `Continuing run from ${formatTime(triggerMsg.createdAt)}`)
      : replyRefPrefix;
  const hasFooterActions =
    m.status !== "streaming" && (hasMetaInfo || Boolean(m.content) || Boolean(onSpawnFromMessage));
  const trailingTextHostsFooter =
    hasFooterActions && m.senderType === "agent" && trailingBlock?.kind === "text";
  const footerActions = hasFooterActions ? (
    <div className="msg-footer-actions">
      {m.content && (
        <button
          type="button"
          className={`msg-icon-btn${isCopied ? " is-copied" : ""}`}
          title={isCopied ? L("已复制", "Copied") : L("复制回复", "Copy reply")}
          aria-label={isCopied ? L("已复制", "Copied") : L("复制回复", "Copy reply")}
          onClick={() => onCopyContent(m.id, m.content)}
        >
          {isCopied ? <Check size={13} /> : <Copy size={13} />}
        </button>
      )}
      {onSpawnFromMessage && (
        <button
          type="button"
          className="msg-icon-btn"
          title={L("从此消息开子话题", "Spawn subtopic from this message")}
          aria-label={L("从此消息开子话题", "Spawn subtopic from this message")}
          onClick={() => onSpawnFromMessage(m)}
        >
          <GitBranch size={13} />
        </button>
      )}
      {hasMetaInfo && (
        <MessageInfo className="msg-info-wrap">
          <button
            type="button"
            className="msg-icon-btn"
            aria-label={L("查看模型与用量", "Model & usage info")}
          >
            <Info size={13} />
          </button>
          <span className="msg-info-pop" role="tooltip">
            {msgRuntime.modelDetails.map((detail) => <span key={detail}>{detail}</span>)}
            {hasUsage && (
              <span>
                {L(
                  `输入 ${inTok.toLocaleString()} · 输出 ${outTok.toLocaleString()} tokens`,
                  `In ${inTok.toLocaleString()} · Out ${outTok.toLocaleString()} tokens`,
                )}
              </span>
            )}
          </span>
        </MessageInfo>
      )}
    </div>
  ) : null;

  return (
    <article
      className={`msg-agent-row${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <AgentAvatar
        agent={
          ag ?? {
            displayName: m.senderName ?? m.agentId ?? "Agent",
            name: m.agentId ?? "agent",
            avatar: "",
            color: "#2383e2",
            adapter: "claude",
          }
        }
        size={AVATAR_SIZE.message}
        showHarnessCorner
      />

      <div className="msg-agent-col">
        <div className="msg-agent-head">
          <div className="msg-agent-head-left">
            <span className="msg-author-group">
              <span className="msg-sender">{ag?.displayName ?? m.senderName ?? m.agentId}</span>
              {isLead && (
                <span className="msg-lead-icon" title={L("本话题统筹", "Topic Lead")} aria-label={L("本话题统筹", "Topic Lead")}>
                  <Compass size={12} />
                </span>
              )}
            </span>
            <span className="msg-runtime-group">
              {resolvedModelBadge && (
                <span
                  className={`runtime-model-kbd${msgRuntime.isRerouted ? " is-rerouted" : ""}`}
                  title={msgRuntime.modelTitle || resolvedModelBadge}
                >
                  {msgRuntime.isRerouted && <ArrowLeftRight size={11} aria-hidden="true" />}
                  <span>{resolvedModelBadge}</span>
                </span>
              )}
              {resolvedEffortBadge && (
                <span
                  className={`runtime-effort-kbd is-compact${resolvedEffortOverridden ? " is-overridden" : ""}`}
                  data-effort-tier={resolvedEffortTier ?? undefined}
                  title={modelLine || resolvedEffortBadge}
                >
                  {resolvedEffortBadge}
                </span>
              )}
            </span>
            <span className="msg-meta">{formatTime(m.createdAt)}</span>
            {m.status === "streaming" &&
              !isWaitingFirstToken &&
              !hasLiveTrailingSteps &&
              silentHint && <span className="msg-meta msg-silent-meta">{silentHint}</span>}
            {m.routingNote?.startsWith("proactive") && (
              <span className="msg-proactive-pill">{L("主动", "Proactive")}</span>
            )}
            {m.status === "interrupted" && (
              <span className="msg-meta" style={{ color: "var(--amber)" }}>
                {L("已中断", "Interrupted")}
              </span>
            )}
          </div>
        </div>

        {showReplyRef && triggerMsg && (
          <button
            type="button"
            className="msg-reply-ref"
            title={triggerMsg.content}
            onClick={() => onJumpToMessage(triggerMsg.id)}
          >
            <CornerDownRight size={11.5} className="msg-reply-ref-icon" />
            <span className="msg-reply-ref-text">{replyRefLabel}</span>
          </button>
        )}

        {m.routingNote && !m.routingNote.startsWith("proactive") && (
          <div className="msg-route-note">{m.routingNote}</div>
        )}
        {m.routingNote?.startsWith("proactive:") &&
          m.routingNote.slice("proactive:".length).trim() && (
            <div className="msg-proactive-cue">
              {L("来自：", "From: ")}{m.routingNote.slice("proactive:".length).trim()}
            </div>
          )}

        {timelineBlocks.map((block, blockIdx) => {
          const isTrailingBlock = blockIdx === timelineBlocks.length - 1;
          if (block.kind === "steps") {
            const blockLive = m.status === "streaming" && (isTrailingBlock || block.hasPendingTools);
            return (
              <ProcessSteps
                key={block.id}
                message={m}
                topicId={topicId}
                agents={agents}
                drawerModelLine={drawerModelLine}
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
              <div key={block.id} className="msg-steer-break">
                <span className="msg-steer-rule" aria-hidden="true" />
                {block.refMessageId ? (
                  <button
                    type="button"
                    className="msg-steer-chip is-clickable"
                    title={block.preview || steerLabel}
                    onClick={() => onJumpToMessage(block.refMessageId!)}
                  >
                    <CornerDownRight size={11.5} className="msg-steer-ico" />
                    <span className="msg-steer-label">{steerLabel}</span>
                    {block.preview && (
                      <span className="msg-steer-preview">
                        {L(`「${block.preview}」`, `"${block.preview}"`)}
                      </span>
                    )}
                  </button>
                ) : (
                  <span className="msg-steer-chip" title={block.preview || steerLabel}>
                    <CornerDownRight size={11.5} className="msg-steer-ico" />
                    <span className="msg-steer-label">{steerLabel}</span>
                    {block.preview && (
                      <span className="msg-steer-preview">
                        {L(`「${block.preview}」`, `"${block.preview}"`)}
                      </span>
                    )}
                  </span>
                )}
                <span className="msg-steer-rule" aria-hidden="true" />
              </div>
            );
          }
          const showCaret = m.status === "streaming" && isTrailingBlock;
          const body = (
            <div key={block.id} className={`msg-body${showCaret ? " is-streaming" : ""}`}>
              <MarkdownContent
                content={block.text}
                topicId={topicId}
                agents={agents}
                works={works}
                streaming={showCaret}
                onOpenFile={onOpenFile}
                onOpenWork={onOpenWork}
                onFillComposer={onFillComposer}
                onSendPrompt={onSendFromVisual}
                onOpenLightbox={onOpenLightbox}
              />
            </div>
          );
          if (m.senderType !== "agent") return body;
          return (
            <CollapsibleMessageBody
              key={block.id}
              blockKey={m.id + ":" + block.id}
              foldMode={replyFoldMode}
              settled={isSettled(m.status)}
              streaming={m.status === "streaming"}
              currentTurn={currentTurn}
              firstView={firstUnreadView}
              searchHit={searchHit}
              onToggle={onToggleBody}
              footerSlot={isTrailingBlock && trailingTextHostsFooter ? footerActions : undefined}
            >
              {body}
            </CollapsibleMessageBody>
          );
        })}

        {hasFooterActions && !trailingTextHostsFooter && (
          <div className="msg-footer">{footerActions}</div>
        )}

        {isWaitingFirstToken && (
          <div className="msg-wait-dots" role="status" aria-label={L("正在生成回复", "Generating reply")}>
            <i />
            <i />
            <i />
            {silentHint && <span className="msg-wait-silent">{silentHint}</span>}
          </div>
        )}

        {workRefs.length > 0 && (
          <div className="msg-work-list">
            {workRefs.map((wr) => (
              <MessageWorkCard
                key={wr.workId}
                workRef={wr}
                work={worksById?.get(wr.workId)}
                onOpenWork={onOpenWork}
              />
            ))}
          </div>
        )}

        {approval && onResolveApproval && (
          <InlineApprovalCard approval={approval} agents={agents} onResolve={onResolveApproval} />
        )}
        {m.decision && (
          <div className={`decision-box${m.decision.resolved ? " is-done" : ""}`}>
            <div className="decision-q">
              {m.decision.resolved
                ? L(`已拍板：${m.decision.resolved}`, `Decided: ${m.decision.resolved}`)
                : m.decision.question}
            </div>
            {!m.decision.resolved && (
              <div className="decision-opts">
                {m.decision.options.map((opt, idx) => (
                  <button
                    key={opt}
                    type="button"
                    className={`btn${idx === 0 ? " primary" : ""}`}
                    onClick={() => void onResolveDecision(m.id, opt)}
                  >
                    {opt}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {m.pingReason && (
          <div className="ping-note">
            <span>{L(`@了你：${m.pingReason}`, `Pinged you: ${m.pingReason}`)}</span>
          </div>
        )}

        {m.action && (
          <HandoffNotice
            action={m.action}
            agentMap={agentMap}
            topicId={topicId}
            agents={agents}
            works={works}
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onFillComposer={onFillComposer}
            onSendPrompt={onSendFromVisual}
            onOpenLightbox={onOpenLightbox}
            onToggle={onToggleBody}
          />
        )}

        {m.errorText && (
          <div className="msg-error">
            <span className="msg-error-text">{m.errorText}</span>
            {canRequestLogin &&
              onRequestHarnessLogin &&
              ag &&
              isAuthErrorText(m.errorText) && (
                <button
                  type="button"
                  className="msg-error-login-btn"
                  onClick={() =>
                    onRequestHarnessLogin({
                      adapter: ag.adapter,
                      topicId,
                      agentId: ag.id,
                      agentName: ag.displayName,
                      reason: L(
                        `${ag.displayName} 未登录或登录已过期`,
                        `${ag.displayName} is not signed in or credentials expired`,
                      ),
                    })
                  }
                >
                  <LogIn size={12} />
                  <span>{L(`去登录 ${getHarnessInfo(ag.adapter).label}`, `Sign in to ${getHarnessInfo(ag.adapter).label}`)}</span>
                </button>
              )}
          </div>
        )}

        {spawnedTopics && spawnedTopics.length > 0 && (
          <div className="msg-spawned-links">
            {spawnedTopics.map((st) => {
              const meta = STATUS_META[st.status] ?? STATUS_META.idle;
              return (
                <button
                  key={st.id}
                  type="button"
                  className="msg-spawned-link"
                  title={L(`进入子话题「${st.title}」`, `Open subtopic "${st.title}"`)}
                  onClick={() => onSelectTopic?.(st.id)}
                >
                  <CornerDownRight size={11.5} className="msg-spawned-ico" />
                  {st.status === "working" ? (
                    <WorkingIndicator size={11} />
                  ) : (
                    <span className="dot" style={{ background: meta.color }} />
                  )}
                  <span className="msg-spawned-title">{st.title}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </article>
  );
});
