import {
  BarChart3,
  BookMarked,
  Clock,
  Database,
  Layers,
  MessageSquare,
  Puzzle,
  Settings,
  Users,
} from "lucide-react";
import { usePluginSlots, type ActivePluginSlot } from "./PluginViewFrame";
import { WorkingIndicator } from "./WorkingIndicator";
import { useI18n } from "../lib/i18n";
import { shouldShowDataNav } from "../lib/navRail";
import "./NavRail.css";

interface NavRailProps {
  chatActive: boolean;
  chatUnreadCount?: number;
  worksActive: boolean;
  worksCount?: number;
  libraryActive: boolean;
  libraryCount?: number;
  usageActive: boolean;
  dataActive: boolean;
  dataCount?: number;
  dataLivePulse?: boolean;
  schedulesActive: boolean;
  schedulesCount?: number;
  schedulesRunning?: boolean;
  friendsActive?: boolean;
  friendsCount?: number;
  friendsOnlineCount?: number;
  activePluginKey?: string | null;
  settingsOpen?: boolean;
  cliUpdatableCount?: number;
  onOpenChat: () => void;
  onOpenWorks: () => void;
  onOpenLibrary: () => void;
  onOpenUsage: () => void;
  onOpenData: () => void;
  onOpenSchedules: () => void;
  onOpenFriends?: () => void;
  onOpenPluginSlot?: (slot: ActivePluginSlot) => void;
  onOpenSettings: () => void;
}

export function NavRail({
  chatActive,
  chatUnreadCount = 0,
  worksActive,
  worksCount = 0,
  libraryActive,
  libraryCount = 0,
  usageActive,
  dataActive,
  dataCount = 0,
  dataLivePulse = false,
  schedulesActive,
  schedulesCount = 0,
  schedulesRunning = false,
  friendsActive = false,
  friendsCount = 0,
  friendsOnlineCount = 0,
  activePluginKey = null,
  settingsOpen = false,
  cliUpdatableCount = 0,
  onOpenChat,
  onOpenWorks,
  onOpenLibrary,
  onOpenUsage,
  onOpenData,
  onOpenSchedules,
  onOpenFriends,
  onOpenPluginSlot,
  onOpenSettings,
}: NavRailProps) {
  const pluginSlots = usePluginSlots("sidebar_nav");
  const { L, isEn, t } = useI18n();
  const showDataNav = shouldShowDataNav(dataCount, dataActive);

  const chatTitle = isEn
    ? !chatActive && chatUnreadCount > 0
      ? `Chat & Topics (${chatUnreadCount} unread)`
      : "Chat & Topics"
    : !chatActive && chatUnreadCount > 0
      ? `对话与话题（${chatUnreadCount} 条未读）`
      : "对话与话题";
  const worksTitle = isEn
    ? worksCount > 0
      ? `Works · ${worksCount}`
      : "Works Gallery"
    : worksCount > 0
      ? `作品 · ${worksCount}`
      : "全局作品库";
  const libraryTitle = isEn
    ? libraryCount > 0
      ? `Library · ${libraryCount} (Instructions · Skills · MCP)`
      : "Library (Instructions · Skills · MCP)"
    : libraryCount > 0
      ? `资源库 · ${libraryCount}（指令集 · Skills · MCP）`
      : "资源库（指令集 · Skills · MCP）";
  const dataTitle = isEn
    ? dataCount > 0
      ? `Shared DB · ${dataCount} tables${dataLivePulse ? " (updated)" : ""}`
      : "Shared SQLite Workspace (Read-only)"
    : dataCount > 0
      ? `共享数据 · ${dataCount} 张表${dataLivePulse ? "（刚有写入）" : ""}`
      : "猫猫共享 SQLite 数据（只读）";
  const schedulesTitle = isEn
    ? schedulesRunning
      ? `Schedules · ${schedulesCount || 1} running`
      : schedulesCount > 0
        ? `Schedules · ${schedulesCount}`
        : "Schedules"
    : schedulesRunning
      ? `定时任务 · ${schedulesCount || 1} 运行中`
      : schedulesCount > 0
        ? `定时任务 · ${schedulesCount}`
        : "定时任务（自动唤醒话题与执行记录）";
  const friendsTitle = isEn
    ? friendsOnlineCount > 0
      ? `Cat Friends · ${friendsOnlineCount}/${friendsCount} online`
      : friendsCount > 0
        ? `Cat Friends · ${friendsCount}`
        : "Cat Friends"
    : friendsOnlineCount > 0
      ? `猫猫好友 · ${friendsOnlineCount}/${friendsCount} 在线`
      : friendsCount > 0
        ? `猫猫好友 · ${friendsCount}`
        : "猫猫好友（跨机互联与联系人清单）";
  const settingsTitle = isEn
    ? cliUpdatableCount > 0
      ? `Settings (${cliUpdatableCount} CLI updates available)`
      : "Settings"
    : cliUpdatableCount > 0
      ? `设置（${cliUpdatableCount} 个 CLI 有新版本）`
      : "设置（通用 · 成员 · 账号 · CLI 工具 · 外部事件）";

  return (
    <nav className="nav-rail" aria-label={L("主功能导航", "Main navigation")}>
      <div className="nav-rail-top">
        <button
          type="button"
          className={`nav-rail-btn${chatActive ? " is-selected" : ""}`}
          title={chatTitle}
          aria-label={L("对话与话题", "Chat & Topics")}
          aria-current={chatActive ? "page" : undefined}
          onClick={onOpenChat}
        >
          <MessageSquare size={16} strokeWidth={1.85} />
          {!chatActive && chatUnreadCount > 0 && (
            <span className="nav-rail-dot is-blue" aria-hidden="true" />
          )}
        </button>
      </div>

      <div className="nav-rail-sep" aria-hidden="true" />

      <div className="nav-rail-tools">
        <button
          type="button"
          className={`nav-rail-btn${worksActive ? " is-selected" : ""}`}
          title={worksTitle}
          aria-label={t("nav.works")}
          aria-current={worksActive ? "page" : undefined}
          onClick={onOpenWorks}
        >
          <Layers size={16} strokeWidth={1.85} />
        </button>

        <button
          type="button"
          className={`nav-rail-btn${libraryActive ? " is-selected" : ""}`}
          title={libraryTitle}
          aria-label={t("nav.library")}
          aria-current={libraryActive ? "page" : undefined}
          onClick={onOpenLibrary}
        >
          <BookMarked size={16} strokeWidth={1.85} />
        </button>

        <button
          type="button"
          className={`nav-rail-btn${usageActive ? " is-selected" : ""}`}
          title={isEn ? "Usage, cost & local quotas" : "用量、花费与本机订阅额度"}
          aria-label={t("nav.usage")}
          aria-current={usageActive ? "page" : undefined}
          onClick={onOpenUsage}
        >
          <BarChart3 size={16} strokeWidth={1.85} />
        </button>

        {showDataNav && (
          <button
            type="button"
            className={`nav-rail-btn${dataActive ? " is-selected" : ""}`}
            title={dataTitle}
            aria-label={t("nav.data")}
            aria-current={dataActive ? "page" : undefined}
            onClick={onOpenData}
          >
            <Database size={16} strokeWidth={1.85} />
            {dataLivePulse && (
              <span className="nav-rail-dot is-green" aria-hidden="true" />
            )}
          </button>
        )}

        <button
          type="button"
          className={`nav-rail-btn${schedulesActive ? " is-selected" : ""}`}
          title={schedulesTitle}
          aria-label={t("nav.schedules")}
          aria-current={schedulesActive ? "page" : undefined}
          onClick={onOpenSchedules}
        >
          <Clock size={16} strokeWidth={1.85} />
          {schedulesRunning && (
            <WorkingIndicator size={10} className="nav-rail-working" />
          )}
        </button>

        {onOpenFriends && (
          <button
            type="button"
            className={`nav-rail-btn${friendsActive ? " is-selected" : ""}`}
            title={friendsTitle}
            aria-label={t("nav.friends")}
            aria-current={friendsActive ? "page" : undefined}
            onClick={onOpenFriends}
          >
            <Users size={16} strokeWidth={1.85} />
            {friendsOnlineCount > 0 && (
              <span className="nav-rail-dot is-green" aria-hidden="true" />
            )}
          </button>
        )}

        {pluginSlots.map((slot) => {
          const active = activePluginKey === slot.key;
          return (
            <button
              key={slot.key}
              type="button"
              className={`nav-rail-btn${active ? " is-selected" : ""}`}
              title={slot.title}
              aria-label={slot.title}
              aria-current={active ? "page" : undefined}
              onClick={() => onOpenPluginSlot?.(slot)}
            >
              <Puzzle size={16} strokeWidth={1.85} />
            </button>
          );
        })}
      </div>

      <div className="nav-rail-bottom">
        <button
          type="button"
          className={`nav-rail-btn${settingsOpen ? " is-selected" : ""}`}
          title={settingsTitle}
          aria-label={t("nav.settings")}
          onClick={onOpenSettings}
        >
          <Settings size={16} strokeWidth={1.85} />
          {cliUpdatableCount > 0 && (
            <span className="nav-rail-dot is-blue" aria-hidden="true" />
          )}
        </button>
      </div>
    </nav>
  );
}
