import {
  Check,
  ChevronRight,
  Copy,
  GitBranch,
  Info,
  MessageSquare,
  Users,
} from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import {
  api,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type Message,
  type Topic,
  type Work,
  type WorkCardRef,
} from "../lib/api";
import {
  isFlatFriendTopicMessage,
  isFriendDMMessage,
  parseFriendDeviceIdFromPeerTopic,
} from "../lib/friendPrivacy";
import { resolveAgentLastEventMs } from "../lib/agentSilence";
import { useI18n } from "../lib/i18n";
import { DEFAULT_REPLY_FOLD_MODE, type ReplyFoldMode } from "../lib/messageFold";
import { buildMessageTimeline } from "../lib/messageTimeline";
import type { EffortTier } from "../lib/topicEffort";
import { useAgentSilenceHint } from "../lib/useAgentSilenceHint";
import {
  AVATAR_SIZE,
  AgentAvatar,
  resolveFormattedAgentRuntime,
  resolveMessageRuntime,
} from "../ui/AgentAvatar";
import {
  AgentMessageAttachmentsAndErrors,
  AgentMessageHeader,
  AgentMessageReplyAndNotes,
  AgentTimelineBlocks,
  EventMessageRow,
  ScheduleMessageRow,
  SystemMessageRow,
} from "./ChatTimelineAgentParts";
import "./ChatTimelineRow.css";
import {
  formatTime,
  resolveReplyRefInfo,
  summarizeDMPreview,
  UserMessageRow,
} from "./ChatTimelineRowParts";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { MarkdownContent } from "./markdown/MarkdownContent";
import type { OpenWork } from "../ui/MessageWorkCard";
import { WaitingDots } from "../ui/WorkingIndicator";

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

function resolveDmGroupSummary(
  messages: Message[],
  agentMap: Map<string, Agent>,
  L: (zh: string, en: string) => string,
) {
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
  const isFriendGroup = messages.some((dm) => isFriendDMMessage(dm));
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
  return { streaming, preview, isFriendGroup, foldTitle };
}

function FriendPeerTopicChip({
  peerTopicId,
  peerLabel,
  onSelectTopic,
}: {
  peerTopicId: string;
  peerLabel: string;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const [opening, setOpening] = useState(false);
  const [removed, setRemoved] = useState(false);
  const deviceId = parseFriendDeviceIdFromPeerTopic(peerTopicId);

  if (removed) {
    return (
      <span
        className="dm-peer-topic is-removed"
        title={L("该好友已移除，无法打开话题", "Friend removed — topic unavailable")}
      >
        {peerLabel} · {L("已移除", "Removed")}
      </span>
    );
  }

  if (!onSelectTopic || !deviceId) {
    return <span className="dm-peer-topic">{peerLabel}</span>;
  }

  return (
    <button
      type="button"
      className="dm-peer-topic"
      disabled={opening}
      title={L(`打开好友「${peerLabel}」的独立话题`, `Open friend topic "${peerLabel}"`)}
      onClick={() => {
        if (opening) return;
        setOpening(true);
        void api
          .ensureFriendTopic(deviceId)
          .then((tp) => {
            onSelectTopic(tp.id);
          })
          .catch(() => {
            setRemoved(true);
          })
          .finally(() => {
            setOpening(false);
          });
      }}
    >
      {peerLabel}
    </button>
  );
}

function FriendGlassBoxRow({
  m,
  topicId,
  agents,
  agentMap,
  isHighlighted,
  onOpenFile,
  onOpenWork,
  onFillComposer,
}: {
  m: Message;
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  isHighlighted: boolean;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer: (text: string) => void;
}) {
  const { L } = useI18n();
  const isIncoming = m.peerDirection === "in";
  const fromName =
    (m.agentId ? agentMap.get(m.agentId)?.displayName : undefined) ??
    m.senderName ??
    m.agentId ??
    L("成员", "Member");
  const toName = m.recipientAgentId
    ? agentMap.get(m.recipientAgentId)?.displayName ?? m.recipientAgentId
    : "";
  const peerLabel = m.peerTopicTitle || "";
  const dirLabel = isIncoming ? L("来信", "Inbound") : L("外发", "Outbound");
  const statusLabel =
    m.status === "streaming"
      ? L("传输中…", "Sending…")
      : m.status === "error"
        ? L("未送达", "Failed")
        : "";

  return (
    <div
      className={`friend-glass-row ${isIncoming ? "is-in" : "is-out"}${isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <div className="friend-glass-head">
        <span className={`friend-glass-dir ${isIncoming ? "is-in" : "is-out"}`}>
          {dirLabel}
        </span>
        <span className="friend-glass-who">
          {fromName}
          {toName ? ` → ${toName}` : !isIncoming && peerLabel ? ` → ${peerLabel}` : ""}
        </span>
        {statusLabel && (
          <span className={`friend-glass-status${m.status === "error" ? " is-error" : ""}`}>
            {statusLabel}
          </span>
        )}
        <span className="friend-glass-time">{formatTime(m.createdAt)}</span>
      </div>
      {m.content && (
        <div className="friend-glass-body">
          <MarkdownContent
            content={m.content}
            topicId={topicId}
            agents={agents}
            streaming={m.status === "streaming"}
            compact
            onOpenFile={onOpenFile}
            onOpenWork={onOpenWork}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {m.errorText && <div className="msg-error">{m.errorText}</div>}
    </div>
  );
}

function TimelineDmItem({
  dm,
  topicId,
  agents,
  agentMap,
  works,
  highlightedDmId,
  onOpenFile,
  onOpenWork,
  onFillComposer,
  onSelectTopic,
}: {
  dm: Message;
  topicId: string;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  works?: readonly Work[];
  highlightedDmId: string | null;
  onOpenFile: (fileRef: string) => void;
  onOpenWork?: OpenWork;
  onFillComposer: (text: string) => void;
  onSelectTopic?: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const fromName =
    (dm.agentId ? agentMap.get(dm.agentId)?.displayName : undefined) ??
    dm.senderName ??
    dm.agentId ??
    L("成员", "Member");
  const toName = dm.recipientAgentId
    ? agentMap.get(dm.recipientAgentId)?.displayName ?? dm.recipientAgentId
    : "";
  const peerLabel = dm.peerTopicTitle || dm.peerTopicId || "";
  const isFriendDM = isFriendDMMessage(dm);
  const peerChip =
    dm.peerTopicId && peerLabel ? (
      isFriendDM ? (
        <FriendPeerTopicChip
          peerTopicId={dm.peerTopicId}
          peerLabel={peerLabel}
          onSelectTopic={onSelectTopic}
        />
      ) : onSelectTopic ? (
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
}

export const TimelineDmGroupRow = memo(
  function TimelineDmGroupRow(props: TimelineDmGroupRowProps) {
    const { L } = useI18n();
    const { streaming, preview, isFriendGroup, foldTitle } = resolveDmGroupSummary(
      props.messages,
      props.agentMap,
      L,
    );

    return (
      <details className="dm-fold" data-scroll-anchor={props.groupId}>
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
          {props.messages.map((dm) => (
            <TimelineDmItem
              key={dm.id}
              dm={dm}
              topicId={props.topicId}
              agents={props.agents}
              agentMap={props.agentMap}
              works={props.works}
              highlightedDmId={props.highlightedDmId}
              onOpenFile={props.onOpenFile}
              onOpenWork={props.onOpenWork}
              onFillComposer={props.onFillComposer}
              onSelectTopic={props.onSelectTopic}
            />
          ))}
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
      // Read all layout geometry before mutating styles to avoid forced synchronous reflow on scroll.
      const bounds = timeline.getBoundingClientRect();
      const anchor = wrap.getBoundingClientRect();
      const popWidth = pop.offsetWidth;
      const popHeight = pop.offsetHeight;

      const maxWidthPx = Math.max(120, Math.min(380, bounds.width - 40));
      const nextMaxWidth = maxWidthPx + "px";
      const effectivePopWidth = Math.min(popWidth, maxWidthPx);
      const left = Math.max(
        bounds.left + 20,
        Math.min(anchor.left, bounds.right - 20 - effectivePopWidth),
      );
      const nextLeft = left - anchor.left + "px";
      const nextBelow = anchor.top - bounds.top < popHeight + 10;

      if (pop.style.maxWidth !== nextMaxWidth) pop.style.maxWidth = nextMaxWidth;
      if (pop.style.left !== nextLeft) pop.style.left = nextLeft;
      pop.classList.toggle("is-below", nextBelow);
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

function AgentMessageFooter({
  m,
  isCopied,
  hasMetaInfo,
  modelDetails,
  hasUsage,
  inTok,
  outTok,
  onCopyContent,
  onSpawnFromMessage,
}: {
  m: Message;
  isCopied: boolean;
  hasMetaInfo: boolean;
  modelDetails: string[];
  hasUsage: boolean;
  inTok: number;
  outTok: number;
  onCopyContent: (msgId: string, text: string) => void;
  onSpawnFromMessage?: (message: Message) => void;
}) {
  const { L } = useI18n();
  const hasFooterActions =
    m.status !== "streaming" && (hasMetaInfo || Boolean(m.content) || Boolean(onSpawnFromMessage));
  if (!hasFooterActions) return null;

  return (
    <div className="msg-footer">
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
              {modelDetails.map((detail) => <span key={detail}>{detail}</span>)}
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
    </div>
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
  topicExternalKey?: string;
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

function resolveAgentMessageDisplay(
  props: TimelineMessageRowProps,
  L: (zh: string, en: string) => string,
) {
  const m = props.message;
  const ag = m.agentId ? props.agentMap.get(m.agentId) : undefined;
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
    line: props.runtimeModelLine ?? fallbackRuntime?.fullText ?? "",
    modelBadge: props.runtimeModelBadge ?? fallbackRuntime?.modelShortLabel ?? (ag?.model?.trim() ?? ""),
    effortBadge: props.runtimeEffortBadge ?? fallbackRuntime?.effortPart ?? "",
    effortTier:
      props.runtimeEffortTier !== undefined ? props.runtimeEffortTier : (fallbackRuntime?.effortTier ?? null),
    effortOverridden: Boolean(props.runtimeEffortOverridden),
  });
  const drawerModelLine = msgRuntime.isRerouted
    ? L(
        `${msgRuntime.line}（原请求 ${msgRuntime.requestedModelLabel}）`,
        `${msgRuntime.line} (requested ${msgRuntime.requestedModelLabel})`,
      )
    : msgRuntime.line;
  const { showReplyRef, replyRefLabel } = resolveReplyRefInfo(
    m,
    props.triggerMsg,
    props.directlyFollowsTrigger,
    props.agentMap,
    L,
  );
  return {
    ag,
    timelineBlocks,
    isWaitingFirstToken,
    hasLiveTrailingSteps,
    inTok,
    outTok,
    hasUsage,
    msgRuntime,
    drawerModelLine,
    showReplyRef,
    replyRefLabel,
  };
}

function buildFallbackAgentAvatar(m: Message) {
  return {
    displayName: m.senderName ?? m.agentId ?? "Agent",
    name: m.agentId ?? "agent",
    avatar: "",
    color: "#2383e2",
    adapter: "claude" as const,
  };
}

function AgentMessageTail({
  props,
  view,
  silentHint,
}: {
  props: TimelineMessageRowProps;
  view: ReturnType<typeof resolveAgentMessageDisplay>;
  silentHint?: string;
}) {
  const { L } = useI18n();
  const m = props.message;
  return (
    <>
      <AgentMessageFooter
        m={m}
        isCopied={props.isCopied}
        hasMetaInfo={Boolean(view.msgRuntime.modelDetails.length || view.hasUsage)}
        modelDetails={view.msgRuntime.modelDetails}
        hasUsage={view.hasUsage}
        inTok={view.inTok}
        outTok={view.outTok}
        onCopyContent={props.onCopyContent}
        onSpawnFromMessage={props.onSpawnFromMessage}
      />
      {view.isWaitingFirstToken && (
        <WaitingDots label={L("正在生成回复", "Generating reply")}>
          {silentHint && <span className="msg-wait-silent">{silentHint}</span>}
        </WaitingDots>
      )}
      <AgentMessageAttachmentsAndErrors
        m={m}
        ag={view.ag}
        workRefs={props.workRefs ?? []}
        topicId={props.topicId}
        agents={props.agents}
        agentMap={props.agentMap}
        works={props.works}
        worksById={props.worksById}
        approval={props.approval}
        canRequestLogin={props.canRequestLogin}
        isAuthError={Boolean(m.errorText && isAuthErrorText(m.errorText))}
        spawnedTopics={props.spawnedTopics}
        onOpenFile={props.onOpenFile}
        onOpenWork={props.onOpenWork}
        onFillComposer={props.onFillComposer}
        onSendFromVisual={props.onSendFromVisual}
        onOpenLightbox={props.onOpenLightbox}
        onToggleBody={props.onToggleBody}
        onResolveApproval={props.onResolveApproval}
        onRequestHarnessLogin={props.onRequestHarnessLogin}
        onSelectTopic={props.onSelectTopic}
      />
    </>
  );
}

function AgentMessageRow({
  props,
  silentHint,
}: {
  props: TimelineMessageRowProps;
  silentHint?: string;
}) {
  const { L } = useI18n();
  const m = props.message;
  const view = resolveAgentMessageDisplay(props, L);

  return (
    <article
      className={`msg-agent-row${props.isHighlighted ? " is-jump-highlight" : ""}`}
      id={`msg-${m.id}`}
      data-scroll-anchor={m.id}
    >
      <AgentAvatar
        agent={view.ag ?? buildFallbackAgentAvatar(m)}
        size={AVATAR_SIZE.message}
        showHarnessCorner
      />
      <div className="msg-agent-col">
        <AgentMessageHeader
          m={m}
          ag={view.ag}
          isLead={props.isLead}
          msgRuntime={view.msgRuntime}
          isWaitingFirstToken={view.isWaitingFirstToken}
          hasLiveTrailingSteps={view.hasLiveTrailingSteps}
          silentHint={silentHint}
        />
        <AgentMessageReplyAndNotes
          m={m}
          showReplyRef={view.showReplyRef}
          triggerMsg={props.triggerMsg}
          replyRefLabel={view.replyRefLabel}
          onJumpToMessage={props.onJumpToMessage}
        />
        <AgentTimelineBlocks
          m={m}
          timelineBlocks={view.timelineBlocks}
          topicId={props.topicId}
          agents={props.agents}
          works={props.works}
          drawerModelLine={view.drawerModelLine}
          silentHint={silentHint}
          replyFoldMode={props.replyFoldMode ?? DEFAULT_REPLY_FOLD_MODE}
          currentTurn={props.currentTurn}
          firstUnreadView={Boolean(props.firstUnreadView)}
          searchHit={props.searchHit}
          onToggleBody={props.onToggleBody}
          onOpenFile={props.onOpenFile}
          onOpenWork={props.onOpenWork}
          onFillComposer={props.onFillComposer}
          onSendFromVisual={props.onSendFromVisual}
          onOpenLightbox={props.onOpenLightbox}
          onJumpToMessage={props.onJumpToMessage}
        />
        <AgentMessageTail props={props} view={view} silentHint={silentHint} />
      </div>
    </article>
  );
}

export const TimelineMessageRow = memo(function TimelineMessageRow(props: TimelineMessageRowProps) {
  const m = props.message;
  const isFlatFriend = isFlatFriendTopicMessage(m, props.topicExternalKey);
  const isAgentStreaming = !isFlatFriend && m.senderType === "agent" && m.status === "streaming";
  const agentLastEventMs = isAgentStreaming
    ? resolveAgentLastEventMs(props.agentRuntimeState, m)
    : null;
  const silentHint = useAgentSilenceHint(isAgentStreaming, agentLastEventMs);

  if (isFlatFriend) {
    return (
      <FriendGlassBoxRow
        m={m}
        topicId={props.topicId}
        agents={props.agents}
        agentMap={props.agentMap}
        isHighlighted={props.isHighlighted}
        onOpenFile={props.onOpenFile}
        onOpenWork={props.onOpenWork}
        onFillComposer={props.onFillComposer}
      />
    );
  }

  if (m.senderType === "user") {
    return (
      <UserMessageRow
        m={m}
        topicId={props.topicId}
        agents={props.agents}
        works={props.works}
        isHighlighted={props.isHighlighted}
        isCopied={props.isCopied}
        onOpenFile={props.onOpenFile}
        onOpenWork={props.onOpenWork}
        onOpenLightbox={props.onOpenLightbox}
        onCopyContent={props.onCopyContent}
        onCopyUserMessage={props.onCopyUserMessage}
        onReuseUserMessage={props.onReuseUserMessage}
        spawnedTopics={props.spawnedTopics}
        onSpawnFromMessage={props.onSpawnFromMessage}
        onSelectTopic={props.onSelectTopic}
      />
    );
  }
  if (m.senderType === "event") {
    return (
      <EventMessageRow
        m={m}
        topicId={props.topicId}
        agents={props.agents}
        works={props.works}
        isHighlighted={props.isHighlighted}
        onOpenFile={props.onOpenFile}
        onOpenWork={props.onOpenWork}
        onOpenLightbox={props.onOpenLightbox}
      />
    );
  }
  if (m.senderType === "schedule") {
    return (
      <ScheduleMessageRow
        m={m}
        topicId={props.topicId}
        agents={props.agents}
        works={props.works}
        isHighlighted={props.isHighlighted}
        onOpenFile={props.onOpenFile}
        onOpenWork={props.onOpenWork}
        onOpenLightbox={props.onOpenLightbox}
      />
    );
  }
  if (m.senderType === "system") {
    return (
      <SystemMessageRow
        m={m}
        workRefs={props.workRefs ?? []}
        topicId={props.topicId}
        agents={props.agents}
        agentMap={props.agentMap}
        works={props.works}
        worksById={props.worksById}
        isHighlighted={props.isHighlighted}
        onOpenFile={props.onOpenFile}
        onFillComposer={props.onFillComposer}
        onOpenWork={props.onOpenWork}
        onOpenLightbox={props.onOpenLightbox}
        approval={props.approval}
        onResolveApproval={props.onResolveApproval}
      />
    );
  }
  return <AgentMessageRow props={props} silentHint={silentHint} />;
});
