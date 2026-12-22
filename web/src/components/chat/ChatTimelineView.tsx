import { ArrowDown } from "lucide-react";
import { lazy, Suspense, type RefObject } from "react";
import {
  isAgentReady,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type DetectedHarness,
  type Message,
  type Topic,
  type Work,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isFirstUnreadView, type ReplyFoldMode } from "../../lib/messageFold";
import type { EffortTier } from "../../lib/topicEffort";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { getStyleCopy, useUIStyle } from "../../lib/uiStyle";
import {
  TimelineDmGroupRow,
  TimelineMessageRow,
  type TimelineItem,
} from "../ChatTimelineRow";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
const LegacyMigration = lazy(() =>
  import("../../ui/LegacyMigration").then((m) => ({ default: m.LegacyMigration })),
);
import type { OpenWork } from "../../ui/MessageWorkCard";
import { ChatTurnRail } from "./ChatTurnRail";
import "./ChatTimelineTransition.css";
import {
  resolveTopicSwitchEnterClass,
  resolveTopicSwitchExitClass,
  useTopicSwitchTransition,
} from "./useTopicSwitchTransition";

export interface AgentRuntimeMeta {
  line: string;
  modelBadge: string;
  effortBadge: string;
  effortTier: EffortTier | null;
  effortOverridden: boolean;
}

interface ChatTimelineViewProps {
  topic: Topic;
  messagesCount: number;
  messagesLoaded: boolean;
  agents: Agent[];
  agentMap: Map<string, Agent>;
  agentRuntimeMetaById: Map<string, AgentRuntimeMeta>;
  harnesses: DetectedHarness[];
  activeAgentStates?: Record<string, ActiveAgentState>;
  works: Work[];
  worksById: Map<string, Work>;
  messageById: Map<string, Message>;
  approvalsById?: Map<string, Approval>;
  spawnedByMessage: Map<string, Topic[]>;
  isCompanionTopic: boolean;
  replyFoldMode: ReplyFoldMode;
  searchId: string | null;
  humanIndex: number;
  entryReadState: { hadUnread: boolean; lastReadSeq: number };
  timelineItems: TimelineItem[];
  visibleItems: TimelineItem[];
  visibleStartIndex: number;
  hiddenCount: number;
  hasMoreOnServer?: boolean;
  loadingOlderMessages?: boolean;
  highlightedMsgId: string | null;
  copiedMsgId: string | null;
  showJumpToBottom: boolean;
  hasUnreadBelow: boolean;
  timelineRef: RefObject<HTMLDivElement | null>;
  timelineInnerRef: RefObject<HTMLDivElement | null>;
  historyGateRef: RefObject<HTMLDivElement | null>;
  onTimelineScroll: () => void;
  onUserScrollIntent: () => void;
  onLoadEarlier: () => void;
  onJumpToBottom: () => void;
  onReleaseBottomPin: () => void;
  onOpenFile: (ref: string) => void;
  onFillComposer: (text: string) => void;
  onSendFromVisual: (text: string) => void;
  onCopyContent: (msgId: string, text: string) => void;
  onCopyUserMessage: (m: Message) => void;
  onReuseUserMessage: (m: Message) => void;
  onJumpToMessage: (
    targetId: string,
    behavior?: ScrollBehavior,
    block?: ScrollLogicalPosition,
  ) => void;
  onResolveApproval?: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenWork: OpenWork;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onSpawnFromMessage?: (msg: Message) => void;
  onSelectTopic?: (topicId: string) => void;
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}

function TimelineEmptyState({
  agents,
  harnesses,
  isCompanionTopic,
  onMigrationStarted,
  onOpenMemberSettings,
}: {
  agents: Agent[];
  harnesses: DetectedHarness[];
  isCompanionTopic: boolean;
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
  const hasInstalledCLI = harnesses.some((h) => h.installed) || agents.length > 0;

  return (
    <div className="empty-state">
      <h2>{styleCopy.emptyTopicTitle}</h2>
      <p>
        {L("直接描述需求，或用", "Describe what you need, or use")}{" "}
        {agents
          .filter((a) => isAgentReady(a))
          .slice(0, 3)
          .map((a, idx) => (
            <span key={a.id}>
              {idx > 0 ? " / " : ""}
              <code>@{a.name}</code>
            </span>
          ))}{" "}
        {styleCopy.emptyTopicHintSuffix}
      </p>
      {isCompanionTopic && onMigrationStarted && (
        <Suspense fallback={null}>
          <LegacyMigration
            variant="banner"
            agents={agents}
            configureLabel={hasInstalledCLI ? L("成员设置", "Members") : L("CLI 工具", "CLI Tools")}
            onStarted={onMigrationStarted}
            onConfigure={
              onOpenMemberSettings
                ? () => onOpenMemberSettings(hasInstalledCLI ? "members" : "cli")
                : undefined
            }
          />
        </Suspense>
      )}
    </div>
  );
}

function TimelineItemEntry({
  item,
  absIdx,
  viewProps,
}: {
  item: TimelineItem;
  absIdx: number;
  viewProps: ChatTimelineViewProps;
}) {
  if (item.kind === "dm_group") {
    const highlightedDmId =
      viewProps.highlightedMsgId && item.messages.some((dm) => dm.id === viewProps.highlightedMsgId)
        ? viewProps.highlightedMsgId
        : null;
    return (
      <TimelineDmGroupRow
        groupId={item.id}
        messages={item.messages}
        topicId={viewProps.topic.id}
        agents={viewProps.agents}
        agentMap={viewProps.agentMap}
        works={viewProps.works}
        highlightedDmId={highlightedDmId}
        onOpenFile={viewProps.onOpenFile}
        onOpenWork={viewProps.onOpenWork}
        onFillComposer={viewProps.onFillComposer}
        onSelectTopic={viewProps.onSelectTopic}
      />
    );
  }

  const m = item.message;
  const triggerMsg = m.triggerMessageId ? viewProps.messageById.get(m.triggerMessageId) : undefined;
  const prevTimelineItem = absIdx > 0 ? viewProps.timelineItems[absIdx - 1] : undefined;
  const directlyFollowsTrigger = Boolean(
    triggerMsg &&
      prevTimelineItem &&
      prevTimelineItem.kind === "message" &&
      prevTimelineItem.message.id === triggerMsg.id,
  );
  const isLead = Boolean(
    m.agentId && viewProps.topic.leadAgentId && m.agentId === viewProps.topic.leadAgentId,
  );
  const msgApproval = m.approvalId ? viewProps.approvalsById?.get(m.approvalId) : undefined;
  const isCurrentTurn = absIdx > viewProps.humanIndex;
  const firstUnreadView = isFirstUnreadView({
    hadUnreadOnEntry: viewProps.entryReadState.hadUnread,
    entryLastReadSeq: viewProps.entryReadState.lastReadSeq,
    messageSeq: m.seq,
    currentTurn: isCurrentTurn,
    hasInteractiveCard: Boolean(msgApproval || m.approvalId),
  });
  const meta = m.agentId ? viewProps.agentRuntimeMetaById.get(m.agentId) : undefined;

  return (
    <TimelineMessageRow
      replyFoldMode={viewProps.replyFoldMode}
      searchHit={viewProps.searchId === m.id}
      currentTurn={isCurrentTurn}
      firstUnreadView={firstUnreadView}
      onToggleBody={viewProps.onReleaseBottomPin}
      message={m}
      topicId={viewProps.topic.id}
      topicExternalKey={viewProps.topic.externalKey}
      agents={viewProps.agents}
      agentMap={viewProps.agentMap}
      runtimeModelLine={meta?.line}
      runtimeModelBadge={meta?.modelBadge}
      runtimeEffortBadge={meta?.effortBadge}
      runtimeEffortTier={meta?.effortTier ?? null}
      runtimeEffortOverridden={meta?.effortOverridden ?? false}
      agentRuntimeState={m.agentId ? viewProps.activeAgentStates?.[m.agentId] : undefined}
      workRefs={item.workRefs}
      works={viewProps.works}
      worksById={item.workRefs ? viewProps.worksById : undefined}
      triggerMsg={triggerMsg}
      directlyFollowsTrigger={directlyFollowsTrigger}
      isLead={isLead}
      isHighlighted={viewProps.highlightedMsgId === m.id}
      isCopied={viewProps.copiedMsgId === m.id}
      canRequestLogin={Boolean(viewProps.onRequestHarnessLogin)}
      onOpenFile={viewProps.onOpenFile}
      onFillComposer={viewProps.onFillComposer}
      onSendFromVisual={viewProps.onSendFromVisual}
      onCopyContent={viewProps.onCopyContent}
      onCopyUserMessage={viewProps.onCopyUserMessage}
      onReuseUserMessage={viewProps.onReuseUserMessage}
      onJumpToMessage={viewProps.onJumpToMessage}
      approval={msgApproval}
      onResolveApproval={viewProps.onResolveApproval}
      onOpenWork={viewProps.onOpenWork}
      onOpenLightbox={viewProps.onOpenLightbox}
      onRequestHarnessLogin={viewProps.onRequestHarnessLogin}
      spawnedTopics={viewProps.spawnedByMessage.get(m.id)}
      onSpawnFromMessage={viewProps.onSpawnFromMessage}
      onSelectTopic={viewProps.onSelectTopic}
    />
  );
}

export function ChatTimelineView(props: ChatTimelineViewProps) {
  const { L } = useI18n();
  const transition = useTopicSwitchTransition({
    topicId: props.topic.id,
    messagesLoaded: props.messagesLoaded,
    currentView: props,
  });
  const viewProps = transition.displayView;
  const exitCls = resolveTopicSwitchExitClass(transition.phase, transition.direction);
  const enterCls = resolveTopicSwitchEnterClass(
    transition.phase,
    transition.direction,
    transition.enterSeq,
  );

  return (
    <div className="timeline-stage">
      <div
        className={`timeline-switch-beam${transition.showBeam ? " is-visible" : ""}`}
        aria-hidden="true"
      />
      <div
        className={`timeline${exitCls ? ` ${exitCls}` : ""}`}
        ref={props.timelineRef}
        onScroll={props.onTimelineScroll}
        onWheel={props.onUserScrollIntent}
        onTouchStart={props.onUserScrollIntent}
        onPointerDown={props.onUserScrollIntent}
        onKeyDown={props.onUserScrollIntent}
      >
        <div
          className={`timeline-inner${enterCls ? ` ${enterCls}` : ""}`}
          ref={props.timelineInnerRef}
          onAnimationEnd={(e) => {
            if (e.target === e.currentTarget) transition.onEnterAnimationEnd();
          }}
        >
          {viewProps.messagesLoaded && viewProps.messagesCount === 0 && (
            <TimelineEmptyState
              agents={viewProps.agents}
              harnesses={viewProps.harnesses}
              isCompanionTopic={viewProps.isCompanionTopic}
              onMigrationStarted={viewProps.onMigrationStarted}
              onOpenMemberSettings={viewProps.onOpenMemberSettings}
            />
          )}

          {(viewProps.hiddenCount > 0 || viewProps.hasMoreOnServer) && (
            <div className="timeline-history-gate" ref={props.historyGateRef}>
              <button
                type="button"
                className="timeline-history-btn"
                disabled={Boolean(viewProps.loadingOlderMessages)}
                onClick={props.onLoadEarlier}
              >
                {viewProps.loadingOlderMessages
                  ? L("正在加载更早记录…", "Loading earlier messages…")
                  : viewProps.hiddenCount > 0
                    ? L(
                        `还有 ${viewProps.hiddenCount} 条更早记录 · 点击或向上滚动加载`,
                        `${viewProps.hiddenCount} earlier messages · click or scroll up to load`,
                      )
                    : L(
                        "加载更早记录 · 点击或向上滚动加载",
                        "Load earlier messages · click or scroll up",
                      )}
              </button>
            </div>
          )}

          {viewProps.visibleItems.map((item, itemIdx) => (
            <TimelineItemEntry
              key={item.kind === "dm_group" ? item.id : item.message.id}
              item={item}
              absIdx={viewProps.visibleStartIndex + itemIdx}
              viewProps={viewProps}
            />
          ))}
        </div>
      </div>

      <ChatTurnRail
        topicId={viewProps.topic.id}
        timelineItems={viewProps.timelineItems}
        agentMap={viewProps.agentMap}
        timelineRef={props.timelineRef}
        timelineInnerRef={props.timelineInnerRef}
        hasMoreOnServer={viewProps.hasMoreOnServer}
        loadingOlderMessages={viewProps.loadingOlderMessages}
        onLoadEarlier={props.onLoadEarlier}
        onJumpToMessage={props.onJumpToMessage}
        onJumpToBottom={props.onJumpToBottom}
      />

      {transition.phase !== "exiting" && (props.showJumpToBottom || props.hasUnreadBelow) && (
        <button
          type="button"
          className={`jump-bottom-btn${props.hasUnreadBelow ? " has-new" : ""}`}
          title={L("回到底部", "Jump to bottom")}
          aria-label={
            props.hasUnreadBelow
              ? L("有新消息，点击回到底部", "New messages — jump to bottom")
              : L("回到底部", "Jump to bottom")
          }
          onClick={props.onJumpToBottom}
        >
          {props.hasUnreadBelow && <span className="jump-bottom-dot" aria-hidden="true" />}
          <ArrowDown size={14} strokeWidth={2} />
          {props.hasUnreadBelow && <span>{L("新消息", "New")}</span>}
        </button>
      )}
    </div>
  );
}
