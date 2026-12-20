import { ArrowDown } from "lucide-react";
import type { RefObject } from "react";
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
import type { HarnessLoginRequest } from "../HarnessLoginModal";
import { LegacyMigration } from "../LegacyMigration";
import type { OpenWork } from "../MessageWorkCard";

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
  onJumpToMessage: (targetId: string, behavior?: ScrollBehavior) => void;
  onResolveDecision: (msgId: string, option: string) => Promise<void>;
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

export function ChatTimelineView({
  topic,
  messagesCount,
  messagesLoaded,
  agents,
  agentMap,
  agentRuntimeMetaById,
  harnesses,
  activeAgentStates,
  works,
  worksById,
  messageById,
  approvalsById,
  spawnedByMessage,
  isCompanionTopic,
  replyFoldMode,
  searchId,
  humanIndex,
  entryReadState,
  timelineItems,
  visibleItems,
  visibleStartIndex,
  hiddenCount,
  highlightedMsgId,
  copiedMsgId,
  showJumpToBottom,
  hasUnreadBelow,
  timelineRef,
  timelineInnerRef,
  historyGateRef,
  onTimelineScroll,
  onUserScrollIntent,
  onLoadEarlier,
  onJumpToBottom,
  onReleaseBottomPin,
  onOpenFile,
  onFillComposer,
  onSendFromVisual,
  onCopyContent,
  onCopyUserMessage,
  onReuseUserMessage,
  onJumpToMessage,
  onResolveDecision,
  onResolveApproval,
  onOpenWork,
  onOpenLightbox,
  onRequestHarnessLogin,
  onSpawnFromMessage,
  onSelectTopic,
  onMigrationStarted,
  onOpenMemberSettings,
}: ChatTimelineViewProps) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);

  return (
    <div className="timeline-stage">
      <div
        className="timeline"
        ref={timelineRef}
        onScroll={onTimelineScroll}
        onWheel={onUserScrollIntent}
        onTouchStart={onUserScrollIntent}
        onPointerDown={onUserScrollIntent}
        onKeyDown={onUserScrollIntent}
      >
        <div className="timeline-inner" ref={timelineInnerRef}>
          {messagesLoaded && messagesCount === 0 && (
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
              {isCompanionTopic &&
                onMigrationStarted &&
                (() => {
                  const hasInstalledCLI = harnesses.some((h) => h.installed) || agents.length > 0;
                  return (
                    <LegacyMigration
                      variant="banner"
                      agents={agents}
                      configureLabel={
                        hasInstalledCLI ? L("成员设置", "Members") : L("CLI 工具", "CLI Tools")
                      }
                      onStarted={onMigrationStarted}
                      onConfigure={
                        onOpenMemberSettings
                          ? () => onOpenMemberSettings(hasInstalledCLI ? "members" : "cli")
                          : undefined
                      }
                    />
                  );
                })()}
            </div>
          )}

          {hiddenCount > 0 && (
            <div className="timeline-history-gate" ref={historyGateRef}>
              <button type="button" className="timeline-history-btn" onClick={onLoadEarlier}>
                {L(
                  `还有 ${hiddenCount} 条更早记录 · 点击或向上滚动加载`,
                  `${hiddenCount} earlier messages · click or scroll up to load`,
                )}
              </button>
            </div>
          )}

          {visibleItems.map((item, itemIdx) => {
            if (item.kind === "dm_group") {
              const highlightedDmId =
                highlightedMsgId && item.messages.some((dm) => dm.id === highlightedMsgId)
                  ? highlightedMsgId
                  : null;
              return (
                <TimelineDmGroupRow
                  key={item.id}
                  groupId={item.id}
                  messages={item.messages}
                  topicId={topic.id}
                  agents={agents}
                  agentMap={agentMap}
                  works={works}
                  highlightedDmId={highlightedDmId}
                  onOpenFile={onOpenFile}
                  onOpenWork={onOpenWork}
                  onFillComposer={onFillComposer}
                  onSelectTopic={onSelectTopic}
                />
              );
            }

            const m = item.message;
            const triggerMsg = m.triggerMessageId ? messageById.get(m.triggerMessageId) : undefined;
            const absIdx = visibleStartIndex + itemIdx;
            const prevTimelineItem = absIdx > 0 ? timelineItems[absIdx - 1] : undefined;
            const directlyFollowsTrigger = Boolean(
              triggerMsg &&
                prevTimelineItem &&
                prevTimelineItem.kind === "message" &&
                prevTimelineItem.message.id === triggerMsg.id,
            );
            const isLead = Boolean(m.agentId && topic.leadAgentId && m.agentId === topic.leadAgentId);
            const msgApproval = m.approvalId ? approvalsById?.get(m.approvalId) : undefined;
            const isCurrentTurn = absIdx > humanIndex;
            const firstUnreadView = isFirstUnreadView({
              hadUnreadOnEntry: entryReadState.hadUnread,
              entryLastReadSeq: entryReadState.lastReadSeq,
              messageSeq: m.seq,
              currentTurn: isCurrentTurn,
              hasInteractiveCard: Boolean(msgApproval || m.approvalId || m.decision),
            });
            const meta = m.agentId ? agentRuntimeMetaById.get(m.agentId) : undefined;
            return (
              <TimelineMessageRow
                key={m.id}
                replyFoldMode={replyFoldMode}
                searchHit={searchId === m.id}
                currentTurn={isCurrentTurn}
                firstUnreadView={firstUnreadView}
                onToggleBody={onReleaseBottomPin}
                message={m}
                topicId={topic.id}
                agents={agents}
                agentMap={agentMap}
                runtimeModelLine={meta?.line}
                runtimeModelBadge={meta?.modelBadge}
                runtimeEffortBadge={meta?.effortBadge}
                runtimeEffortTier={meta?.effortTier ?? null}
                runtimeEffortOverridden={meta?.effortOverridden ?? false}
                agentRuntimeState={m.agentId ? activeAgentStates?.[m.agentId] : undefined}
                workRefs={item.workRefs}
                works={works}
                worksById={item.workRefs ? worksById : undefined}
                triggerMsg={triggerMsg}
                directlyFollowsTrigger={directlyFollowsTrigger}
                isLead={isLead}
                isHighlighted={highlightedMsgId === m.id}
                isCopied={copiedMsgId === m.id}
                canRequestLogin={Boolean(onRequestHarnessLogin)}
                onOpenFile={onOpenFile}
                onFillComposer={onFillComposer}
                onSendFromVisual={onSendFromVisual}
                onCopyContent={onCopyContent}
                onCopyUserMessage={onCopyUserMessage}
                onReuseUserMessage={onReuseUserMessage}
                onJumpToMessage={onJumpToMessage}
                onResolveDecision={onResolveDecision}
                approval={msgApproval}
                onResolveApproval={onResolveApproval}
                onOpenWork={onOpenWork}
                onOpenLightbox={onOpenLightbox}
                onRequestHarnessLogin={onRequestHarnessLogin}
                spawnedTopics={spawnedByMessage.get(m.id)}
                onSpawnFromMessage={onSpawnFromMessage}
                onSelectTopic={onSelectTopic}
              />
            );
          })}
        </div>
      </div>

      {(showJumpToBottom || hasUnreadBelow) && (
        <button
          type="button"
          className={`jump-bottom-btn${hasUnreadBelow ? " has-new" : ""}`}
          title={L("回到底部", "Jump to bottom")}
          aria-label={
            hasUnreadBelow
              ? L("有新消息，点击回到底部", "New messages — jump to bottom")
              : L("回到底部", "Jump to bottom")
          }
          onClick={onJumpToBottom}
        >
          {hasUnreadBelow && <span className="jump-bottom-dot" aria-hidden="true" />}
          <ArrowDown size={14} strokeWidth={2} />
          {hasUnreadBelow && <span>{L("新消息", "New")}</span>}
        </button>
      )}
    </div>
  );
}
