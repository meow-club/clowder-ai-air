import {
  ArrowDown,
  ChevronDown,
  Inbox,
  List,
  Lock,
  Plus,
  QrCode,
  RefreshCw,
} from "lucide-react";
import type React from "react";
import type {
  ActiveAgentState,
  Agent,
  Approval,
  DeliveryMode,
  DetectedHarness,
  Topic,
  TopicQueueSnapshot,
  Work,
} from "../../lib/api";
import type { RelayHostState } from "../../lib/relayClient";
import type { LightboxOpenRequest } from "../../lib/topicImages";
import { MobileComposer } from "../MobileComposer";
import {
  MobileDmGroupRow,
  MobileMessageItem,
  groupMobileTimelineItems,
  type AgentRuntimeBadgeMeta,
} from "../MobileMessageItem";

type MobileTimelineEntry = ReturnType<typeof groupMobileTimelineItems>[number];

export interface MobileTimelineViewProps {
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  topics: Topic[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  agentById: Map<string, Agent>;
  worksById: Map<string, Work>;
  agentRuntimeMetaById: Map<string, AgentRuntimeBadgeMeta>;
  activeAgentStates: Record<string, ActiveAgentState>;
  topicApprovals: Record<string, Approval>;
  timelineItems: MobileTimelineEntry[];
  hasLoadedContent: boolean;
  hostConnecting: boolean;
  hostConfirmedOffline: boolean;
  hostLoadError: string;
  messagesLoading: boolean;
  hasMoreMessages: boolean;
  loadingOlder: boolean;
  showJumpToBottom: boolean;
  hasUnreadBelow: boolean;
  composerFocused: boolean;
  totalPendingCount: number;
  effectiveActiveAgents: string[];
  recentResponderId: string;
  isWorking: boolean;
  topicQueue: TopicQueueSnapshot | null;
  externalFillRequest: { id: number; text: string } | null;
  timelineRef: React.RefObject<HTMLElement | null>;
  timelineInnerRef: React.RefObject<HTMLDivElement | null>;
  topSentinelRef: React.RefObject<HTMLDivElement | null>;
  L: (zh: string, en: string) => string;
  onScroll: () => void;
  onJumpToBottom: () => void;
  onLoadOlder: () => void;
  onOpenDevices: () => void;
  onOpenTopics: () => void;
  onOpenInbox: () => void;
  onOpenNewTopic: () => void;
  onRetryConnection: () => void;
  onSelectTopic: (tid: string) => void;
  onResolveApproval: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onResolveDecision: (msgId: string, option: string) => Promise<void>;
  onOpenFile: (rawRef: string) => void;
  onFillComposer: (text: string) => void;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onToast: (msg: string) => void;
  onChangeAgentEfforts: (next: Record<string, string>) => Promise<void>;
  onQueueChange: (q: TopicQueueSnapshot | null) => void;
  onSend: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
  ) => Promise<{ queued: boolean }>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onComposerFocusChange: (focused: boolean) => void;
}

export function MobileTimelineView({
  activeHost,
  activeTopic,
  topics,
  agents,
  harnesses,
  agentById,
  worksById,
  agentRuntimeMetaById,
  activeAgentStates,
  topicApprovals,
  timelineItems,
  hasLoadedContent,
  hostConnecting,
  hostConfirmedOffline,
  hostLoadError,
  messagesLoading,
  hasMoreMessages,
  loadingOlder,
  showJumpToBottom,
  hasUnreadBelow,
  composerFocused,
  totalPendingCount,
  effectiveActiveAgents,
  recentResponderId,
  isWorking,
  topicQueue,
  externalFillRequest,
  timelineRef,
  timelineInnerRef,
  topSentinelRef,
  L,
  onScroll,
  onJumpToBottom,
  onLoadOlder,
  onOpenDevices,
  onOpenTopics,
  onOpenInbox,
  onOpenNewTopic,
  onRetryConnection,
  onSelectTopic,
  onResolveApproval,
  onResolveDecision,
  onOpenFile,
  onFillComposer,
  onOpenLightbox,
  onToast,
  onChangeAgentEfforts,
  onQueueChange,
  onSend,
  onCancel,
  onComposerFocusChange,
}: MobileTimelineViewProps) {
  return (
    <>
      <div className="m-timeline-stage">
        <main className="m-timeline" ref={timelineRef} onScroll={onScroll}>
          {!activeHost ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <QrCode size={24} />
              </div>
              <h2>{L("连接你的电脑猫咖", "Connect to your desktop Clowder")}</h2>
              <p>
                {L(
                  "所有通信经由端到端加密隧道直达本机，中继服务器仅盲转密文。",
                  "All traffic flows through an end-to-end encrypted tunnel directly to your computer; the relay server only forwards ciphertext.",
                )}
              </p>
              <button type="button" className="btn primary" onClick={onOpenDevices}>
                <QrCode size={14} />
                <span>{L("扫码配对电脑", "Scan QR to pair")}</span>
              </button>
            </div>
          ) : !hasLoadedContent && hostConnecting ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <Lock size={22} />
              </div>
              <h2>
                {L(`正在连接 ${activeHost.deviceName}…`, `Connecting to ${activeHost.deviceName}…`)}
              </h2>
              <p>
                {L("端到端加密通道握手中，请稍候。", "Completing end-to-end encrypted handshake…")}
              </p>
            </div>
          ) : !hasLoadedContent && (hostConfirmedOffline || hostLoadError) ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <Lock size={22} />
              </div>
              <h2>
                {hostConfirmedOffline
                  ? L(`${activeHost.deviceName} 当前离线`, `${activeHost.deviceName} is offline`)
                  : L("连接暂时中断", "Connection interrupted")}
              </h2>
              <p>
                {hostLoadError ||
                  L(
                    "确认目标电脑上的猫咖正在运行且已开启远程互联。",
                    "Make sure Clowder is running on your computer with remote access enabled.",
                  )}
              </p>
              <div className="m-empty-btns">
                <button type="button" className="btn subtle" onClick={onRetryConnection}>
                  <RefreshCw size={14} />
                  <span>{L("重试连接", "Retry")}</span>
                </button>
                <button type="button" className="btn primary" onClick={onOpenDevices}>
                  {L("管理设备", "Manage devices")}
                </button>
              </div>
            </div>
          ) : messagesLoading && timelineItems.length === 0 ? (
            <div className="m-empty-center">
              <p>{L("正在解密同步话题…", "Decrypting and syncing topic…")}</p>
            </div>
          ) : !activeTopic ? (
            <div className="m-empty-center">
              <p>{L("这台电脑还没有话题", "No topics on this computer yet")}</p>
              <button type="button" className="btn primary" onClick={onOpenNewTopic}>
                <Plus size={14} />
                <span>{L("新建话题", "New Topic")}</span>
              </button>
            </div>
          ) : (
            <div className="m-timeline-inner" ref={timelineInnerRef}>
              {hasMoreMessages && (
                <div ref={topSentinelRef} className="m-load-more-wrap">
                  <button
                    type="button"
                    className="m-load-more-btn"
                    disabled={loadingOlder}
                    onClick={onLoadOlder}
                  >
                    {loadingOlder
                      ? L("正在加载更早消息…", "Loading earlier messages…")
                      : L("加载更早消息", "Load earlier messages")}
                  </button>
                </div>
              )}

              {timelineItems.length === 0 && (
                <div className="m-empty-topic-hint">
                  {L(
                    "直接输入需求，或点左下角头像呼叫成员开始对话。",
                    "Type a message below, or tap the avatar at bottom-left to call a member.",
                  )}
                </div>
              )}

              {timelineItems.map((item) => {
                if (item.kind === "dm_group") {
                  return (
                    <MobileDmGroupRow
                      key={item.id}
                      messages={item.messages}
                      topicId={activeTopic.id}
                      agents={agents}
                      agentById={agentById}
                      onOpenFile={onOpenFile}
                      onFillComposer={onFillComposer}
                      onSelectTopic={onSelectTopic}
                    />
                  );
                }
                const msg = item.message;
                const ag = msg.agentId ? agentById.get(msg.agentId) : undefined;
                const isLead = Boolean(
                  msg.agentId && activeTopic.leadAgentId && msg.agentId === activeTopic.leadAgentId,
                );
                return (
                  <MobileMessageItem
                    key={msg.id}
                    msg={msg}
                    agent={ag}
                    isLead={isLead}
                    runtimeMeta={msg.agentId ? agentRuntimeMetaById.get(msg.agentId) : undefined}
                    agentRuntimeState={msg.agentId ? activeAgentStates[msg.agentId] : undefined}
                    topicId={activeTopic.id}
                    agents={agents}
                    agentById={agentById}
                    worksById={worksById}
                    approval={msg.approvalId ? topicApprovals[msg.approvalId] : undefined}
                    onResolveApproval={onResolveApproval}
                    onResolveDecision={onResolveDecision}
                    onOpenFile={onOpenFile}
                    onFillComposer={onFillComposer}
                    onOpenLightbox={onOpenLightbox}
                    onToast={onToast}
                  />
                );
              })}
            </div>
          )}
        </main>

        {(showJumpToBottom || hasUnreadBelow) && (
          <button
            type="button"
            className={`m-jump-bottom${hasUnreadBelow ? " has-new" : ""}`}
            onClick={onJumpToBottom}
            aria-label={
              hasUnreadBelow
                ? L("有新消息，点击回到底部", "New messages — jump to bottom")
                : L("回到底部", "Jump to bottom")
            }
          >
            {hasUnreadBelow && <span className="m-jump-dot" />}
            <ArrowDown size={14} />
            {hasUnreadBelow && <span>{L("新消息", "New")}</span>}
          </button>
        )}
      </div>

      {activeHost && (
        <footer className="m-bottom">
          {!composerFocused && (
            <div className="m-thumb-strip">
              <button type="button" className="m-chip" onClick={onOpenTopics}>
                <List size={13} />
                <span>{L("话题", "Topics")}</span>
                {topics.filter((t) => !t.archived).length > 0 && (
                  <span className="m-chip-cnt">{topics.filter((t) => !t.archived).length}</span>
                )}
              </button>
              <button type="button" className="m-chip" onClick={onOpenDevices}>
                <span className={`m-dot ${activeHost.online ? "is-on" : "is-idle"}`} />
                <span className="m-chip-label">{activeHost.deviceName}</span>
                <ChevronDown size={12} />
              </button>
              <button type="button" className="m-chip" onClick={onOpenInbox}>
                <Inbox size={13} />
                <span>{L("收件箱", "Inbox")}</span>
                {totalPendingCount > 0 && (
                  <span className="m-chip-cnt is-warn">{totalPendingCount}</span>
                )}
              </button>
            </div>
          )}

          {activeHost.online && activeTopic && (
            <MobileComposer
              draftKey={`mobile:${activeHost.deviceId}:${activeTopic.id}`}
              topicId={activeTopic.id}
              leadAgentId={activeTopic.leadAgentId}
              fallbackAgentId={recentResponderId}
              agents={agents}
              harnesses={harnesses}
              agentEfforts={activeTopic.agentEfforts ?? {}}
              onChangeAgentEfforts={onChangeAgentEfforts}
              activeAgents={effectiveActiveAgents}
              isWorking={isWorking}
              endlessMode={Boolean(activeTopic.endlessMode)}
              queue={topicQueue}
              onQueueChange={onQueueChange}
              onSend={onSend}
              onCancel={onCancel}
              onFocusChange={onComposerFocusChange}
              onToast={onToast}
              onOpenLightbox={onOpenLightbox}
              externalFillRequest={externalFillRequest}
            />
          )}
        </footer>
      )}
    </>
  );
}
