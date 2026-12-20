import { Compass, Inbox, Infinity as InfinityIcon, Lock } from "lucide-react";
import type { Agent, Locale, Topic } from "../../lib/api";
import type { RelayHostState } from "../../lib/relayClient";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { WorkingIndicator } from "../WorkingIndicator";
import { topicStatusClass, topicStatusLabel } from "./mobileTypes";

export interface MobileHeaderProps {
  activeHost: RelayHostState | undefined;
  activeTopic: Topic | undefined;
  leadAgent: Agent | undefined;
  totalPendingCount: number;
  hostLoadError: string;
  hostConnecting: boolean;
  hostConfirmedOffline: boolean;
  hasLoadedContent: boolean;
  statusDismissible: boolean;
  headerDotClass: string;
  resolvedLocale: Locale;
  L: (zh: string, en: string) => string;
  onOpenTopics: () => void;
  onOpenInbox: () => void;
  onOpenTopicSettings: () => void;
  onRetryConnection: () => void;
  onDismissStatus: () => void;
}

export function MobileHeader({
  activeHost,
  activeTopic,
  leadAgent,
  totalPendingCount,
  hostLoadError,
  hostConnecting,
  hostConfirmedOffline,
  hasLoadedContent,
  statusDismissible,
  headerDotClass,
  resolvedLocale,
  L,
  onOpenTopics,
  onOpenInbox,
  onOpenTopicSettings,
  onRetryConnection,
  onDismissStatus,
}: MobileHeaderProps) {
  return (
    <>
      <header className="m-header">
        {activeHost ? (
          <button
            type="button"
            className="m-head-txt"
            onClick={onOpenTopics}
            aria-label={L("切换话题或电脑", "Switch topic or computer")}
          >
            <span className="m-head-title-line">
              <span className="m-head-title">
                {activeTopic?.title ||
                  (hostLoadError ? L("连接异常", "Connection error") : L("暂无话题", "No topics"))}
              </span>
              {activeTopic?.endlessMode && (
                <InfinityIcon size={13} className="m-head-endless-ico" />
              )}
            </span>
            <span className="m-head-sub">
              {headerDotClass === "is-working" ? (
                <WorkingIndicator size={11} />
              ) : (
                <span className={`m-dot ${headerDotClass}`} />
              )}
              <span className="m-head-host">{activeHost.deviceName}</span>
              {activeTopic?.projects[0] && (
                <>
                  <span className="m-head-sep">·</span>
                  <span className="m-head-proj">{activeTopic.projects[0].name}</span>
                </>
              )}
              <span className="m-head-sep">·</span>
              <span>
                {topicStatusLabel(
                  activeTopic?.status,
                  activeHost.online,
                  activeHost.statusKnown,
                  resolvedLocale,
                )}
              </span>
            </span>
          </button>
        ) : (
          <div className="m-head-txt">
            <span className="m-head-title">{L("猫咖远程工作台", "Clowder Remote")}</span>
            <span className="m-head-sub">
              <Lock size={11} />
              <span>{L("端到端加密", "End-to-end encrypted")}</span>
            </span>
          </div>
        )}

        <div className="m-head-right">
          {activeHost && (
            <button
              type="button"
              className={`m-inbox-pill${totalPendingCount === 0 ? " is-clear" : ""}`}
              onClick={onOpenInbox}
              aria-label={L(
                `收件箱，${totalPendingCount} 条待办`,
                `Inbox, ${totalPendingCount} pending`,
              )}
            >
              <Inbox size={13} />
              <span>
                {totalPendingCount > 0
                  ? L(`待办 ${totalPendingCount}`, `Inbox ${totalPendingCount}`)
                  : L("待办", "Inbox")}
              </span>
            </button>
          )}
          {activeHost && activeTopic && (
            <button
              type="button"
              className={`m-lead-btn${leadAgent ? " has-lead" : ""}`}
              onClick={onOpenTopicSettings}
              title={
                leadAgent
                  ? L(
                      `统筹：${leadAgent.displayName}（点击调整话题设置）`,
                      `Lead: ${leadAgent.displayName} (tap for topic settings)`,
                    )
                  : L("设置本话题统筹与选项", "Topic lead & settings")
              }
              aria-label={
                leadAgent
                  ? L(`统筹：${leadAgent.displayName}`, `Lead: ${leadAgent.displayName}`)
                  : L("话题设置", "Topic settings")
              }
            >
              {leadAgent ? (
                <>
                  <AgentAvatar agent={leadAgent} size={AVATAR_SIZE.control} />
                  <span className="m-lead-compass">
                    <Compass size={9} />
                  </span>
                </>
              ) : (
                <Compass size={15} />
              )}
            </button>
          )}
        </div>
      </header>

      {activeHost && hasLoadedContent && (hostConnecting || hostConfirmedOffline || hostLoadError) && (
        <div className={`m-conn-bar${hostConfirmedOffline || hostLoadError ? " is-warn" : ""}`}>
          {hostConnecting ? (
            <WorkingIndicator size={11} />
          ) : (
            <span className="m-dot is-needs-reply" />
          )}
          <span className="m-conn-bar-txt">
            {hostConnecting
              ? L("正在重连中继…", "Reconnecting to relay…")
              : hostConfirmedOffline
                ? L(
                    `${activeHost.deviceName} 暂时离线，重连后自动同步`,
                    `${activeHost.deviceName} is offline — will sync when back online`,
                  )
                : hostLoadError}
          </span>
          <button type="button" className="m-conn-bar-btn" onClick={onRetryConnection}>
            {L("重试", "Retry")}
          </button>
        </div>
      )}

      {activeHost?.online && activeTopic && statusDismissible && (
        <div className={`m-status-bar${activeTopic.status === "error" ? " is-err" : ""}`}>
          <span className={`m-dot ${topicStatusClass(activeTopic.status)}`} />
          <span className="m-status-bar-txt">
            {activeTopic.needsReplyNote ||
              activeTopic.statusNote ||
              (activeTopic.status === "error"
                ? L("本话题运行出错", "Error in this topic")
                : L("等待你的回复", "Waiting for your reply"))}
          </span>
          <button type="button" className="m-status-bar-btn" onClick={onDismissStatus}>
            {L("已知晓", "Dismiss")}
          </button>
        </div>
      )}
    </>
  );
}
