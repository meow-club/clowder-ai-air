import {
  AlertCircle,
  Archive,
  Bell,
  BellOff,
  BellRing,
  Cat,
  Check,
  ChevronDown,
  Monitor,
  Moon,
  RefreshCw,
  Settings,
  Sun,
  Terminal,
  Volume2,
  WifiOff,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  checkForAppUpdate,
  getAppUpdateState,
  isPrereleaseVersion,
  openChangelogModal,
  openUpdateModal,
  setAutoCheck,
  setUpdateChannel,
  subscribeAppUpdateState,
} from "../lib/appUpdate";
import {
  getBackendConnectionState,
  retryBackendConnection,
  subscribeBackendConnection,
} from "../lib/backendConnection";
import {
  api,
  type Agent,
  type Locale,
  type LocalePref,
  type TopicAutoArchiveStatus,
  type UIStyle,
  type UpdateChannel,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { defaultFonts, fontMax, fontMin, getFonts, setFonts, subscribeFonts } from "../lib/fontPrefs";
import { NumberField } from "./NumberField";
import {
  getDesktopBridgeInfo,
  getDesktopPlatform,
  isDesktopApp,
  openDesktopNotificationSettings,
} from "../lib/desktopBridge";
import {
  getDesktopPermissionState,
  playAlertSound,
  refreshDesktopPermissionState,
  requestDesktopPermission,
  sendPreviewDesktopNotification,
  subscribeDesktopPermissionChange,
  type DesktopPermissionState,
  type NotificationKind,
  type NotificationPrefs,
  type SoundVolume,
} from "../lib/notifications";
import type { ReplyFoldMode } from "../lib/messageFold";
import type { NewTopicButtonPosition } from "../lib/newTopicPrefs";
import type { ThemePref } from "./SettingsModal";
import { LegacyMigration } from "./LegacyMigration";
import "./GeneralSettingsTab.css";

interface GeneralSettingsTabProps {
  migrationAgents: Agent[];
  onMigrationStarted: (topic: import("../lib/api").Topic) => void;
  onOpenMigrationTopic?: (topicId: string) => void;
  onConfigureMembers: () => void;
  themePref: ThemePref;
  uiStyle: UIStyle;
  localePref: LocalePref;
  resolvedLocale: Locale;
  newTopicButtonPosition: NewTopicButtonPosition;
  replyFoldMode: ReplyFoldMode;
  switchingStyle: boolean;
  uiStyleError: {
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null;
  onRetryBadge?: () => void;
  notificationPrefs: NotificationPrefs;
  onChangeTheme: (pref: ThemePref) => void;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onChangeReplyFoldMode: (mode: ReplyFoldMode) => void;
  onDismissUIStyleError: () => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

export function GeneralSettingsTab({
  migrationAgents,
  onMigrationStarted,
  onOpenMigrationTopic,
  onConfigureMembers,
  themePref,
  uiStyle,
  localePref,
  resolvedLocale,
  newTopicButtonPosition,
  replyFoldMode,
  switchingStyle,
  uiStyleError,
  onRetryBadge,
  notificationPrefs,
  onChangeTheme,
  onSelectUIStyle,
  onSelectLocale,
  onChangeNewTopicButtonPosition,
  onChangeReplyFoldMode,
  onDismissUIStyleError,
  onChangeNotificationPrefs,
}: GeneralSettingsTabProps) {
  const { t, L } = useI18n();
  const fonts = useSyncExternalStore(subscribeFonts, getFonts, getFonts);
  const fontsChanged = fonts.ui !== defaultFonts.ui || fonts.content !== defaultFonts.content;
  const [legacyMigrationOpen, setLegacyMigrationOpen] = useState(false);
  const autoArchiveDayPresets = useMemo(
    () => [
      { value: 30, label: L("30 天", "30 days"), sub: L("1 个月", "1 month") },
      { value: 90, label: L("90 天", "90 days"), sub: L("3 个月", "3 months") },
      { value: 120, label: L("120 天", "120 days"), sub: L("默认", "Default") },
      { value: 180, label: L("180 天", "180 days"), sub: L("半年", "6 months") },
    ],
    [L],
  );
  const eventRows = useMemo<
    {
      kind: NotificationKind;
      title: string;
      desc: string;
    }[]
  >(
    () => [
      {
        kind: "ping",
        title: L("@我 / 等你回复", "Mentions / Needs reply"),
        desc: L(
          "成员调用 clowder ping 主动 @ 你，或外部事件进入「待我回复」",
          "When a member pings you via `clowder ping` or an external event awaits your reply",
        ),
      },
      {
        kind: "error",
        title: L("运行出错 / 需要重登", "Errors / Re-auth needed"),
        desc: L(
          "成员异常中断、自动重试耗尽或本机 CLI 登录凭证过期",
          "When an agent errors out, exhausts retries, or needs CLI re-authentication",
        ),
      },
      {
        kind: "done",
        title: L("后台任务完成", "Background turn finished"),
        desc: L(
          "话题内整轮所有成员回复收工（手动停止不触发）",
          "When all agents finish a turn in a topic (skipped on manual stop)",
        ),
      },
      {
        kind: "work",
        title: L("新作品交稿", "New work published"),
        desc: L(
          "成员发布新版本交互原型、图表或文档作品",
          "When an agent publishes a new interactive prototype, chart, or document",
        ),
      },
    ],
    [L],
  );
  const [desktopPerm, setDesktopPerm] = useState<DesktopPermissionState>(() =>
    getDesktopPermissionState(),
  );
  const updateState = useSyncExternalStore(
    subscribeAppUpdateState,
    getAppUpdateState,
    getAppUpdateState,
  );
  const backendConn = useSyncExternalStore(
    subscribeBackendConnection,
    getBackendConnectionState,
    getBackendConnectionState,
  );
  const [errAtRecoveredSeq, setErrAtRecoveredSeq] = useState<number | null>(null);
  useEffect(() => {
    if (uiStyleError) {
      setErrAtRecoveredSeq(backendConn.recoveredSeq);
    } else {
      setErrAtRecoveredSeq(null);
    }
    // Capture recoveredSeq only when a new style error is recorded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiStyleError]);
  const reconnectedSinceErr =
    Boolean(uiStyleError) &&
    backendConn.status === "connected" &&
    errAtRecoveredSeq !== null &&
    backendConn.recoveredSeq > errAtRecoveredSeq;
  const [savingAutoCheck, setSavingAutoCheck] = useState(false);
  const [autoCheckError, setAutoCheckError] = useState("");
  const saveAutoCheck = async (enabled: boolean) => {
    if (enabled === updateState.autoCheck) return;
    setSavingAutoCheck(true);
    setAutoCheckError("");
    try {
      await setAutoCheck(enabled);
    } catch {
      setAutoCheckError(L("保存失败，请重试", "Failed to save. Please try again."));
    } finally {
      setSavingAutoCheck(false);
    }
  };
  const [savingChannel, setSavingChannel] = useState(false);
  const [channelError, setChannelError] = useState("");
  const saveUpdateChannel = async (channel: UpdateChannel) => {
    if (channel === updateState.channel) return;
    setSavingChannel(true);
    setChannelError("");
    try {
      await setUpdateChannel(channel);
    } catch {
      setChannelError(L("保存失败，请重试", "Failed to save. Please try again."));
    } finally {
      setSavingChannel(false);
    }
  };
  const [testNoticeMsg, setTestNoticeMsg] = useState("");
  const [testSent, setTestSent] = useState(false);
  const [testRingKey, setTestRingKey] = useState(0);
  const testSentTimerRef = useRef<number | null>(null);
  const cachedAutoArchive = getCached<TopicAutoArchiveStatus>(VIEW_CACHE_KEYS.autoArchive);
  const [autoArchive, setAutoArchive] = useState<TopicAutoArchiveStatus>(
    () =>
      cachedAutoArchive ?? {
        enabled: true,
        days: 120,
        eligibleCount: 0,
      },
  );
  const [autoArchiveLoaded, setAutoArchiveLoaded] = useState(Boolean(cachedAutoArchive));
  const [autoArchiveSaving, setAutoArchiveSaving] = useState(false);
  const [autoArchiveRunning, setAutoArchiveRunning] = useState(false);
  const [autoArchiveFeedback, setAutoArchiveFeedback] = useState("");

  const desktopApp = isDesktopApp();
  const badgePlatform = desktopApp && getDesktopPlatform();
  const badgeHint = L(
    "同时控制托盘或菜单栏未读数，不影响应用内未读",
    "Also controls tray or menu bar counts. In-app counts stay visible.",
  );
  const canOpenDesktopSettings = Boolean(getDesktopBridgeInfo()?.canOpenSettings);

  useEffect(() => {
    const syncPerm = () => {
      if (desktopApp) {
        void refreshDesktopPermissionState().then(setDesktopPerm);
      } else {
        setDesktopPerm(getDesktopPermissionState());
      }
    };
    syncPerm();
    const unsub = subscribeDesktopPermissionChange(setDesktopPerm);
    window.addEventListener("focus", syncPerm);
    document.addEventListener("visibilitychange", syncPerm);
    return () => {
      unsub();
      window.removeEventListener("focus", syncPerm);
      document.removeEventListener("visibilitychange", syncPerm);
    };
  }, [desktopApp]);

  useEffect(() => {
    return () => {
      if (testSentTimerRef.current !== null) {
        window.clearTimeout(testSentTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchCached(VIEW_CACHE_KEYS.autoArchive, () => api.getTopicAutoArchive())
      .then((res) => {
        if (cancelled) return;
        setAutoArchive(res);
        setAutoArchiveLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setAutoArchiveLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const saveAutoArchiveConfig = async (next: { enabled: boolean; days: number }) => {
    const prev = autoArchive;
    const clampedDays = Math.max(1, Math.min(3650, Math.round(next.days)));
    setAutoArchiveSaving(true);
    setAutoArchiveFeedback("");
    try {
      const saved = await api.saveTopicAutoArchive({
        enabled: next.enabled,
        days: clampedDays,
      });
      setCached(VIEW_CACHE_KEYS.autoArchive, saved);
      setAutoArchive(saved);
    } catch (err) {
      setAutoArchive(prev);
      setAutoArchiveFeedback(
        err instanceof Error
          ? err.message
          : L("保存自动归档配置失败", "Failed to save auto-archive settings"),
      );
    } finally {
      setAutoArchiveSaving(false);
    }
  };

  const handleRunAutoArchiveNow = async () => {
    setAutoArchiveRunning(true);
    setAutoArchiveFeedback("");
    try {
      const res = await api.runTopicAutoArchive();
      setAutoArchive((prev) => {
        const next = { ...prev, eligibleCount: res.eligibleCount };
        setCached(VIEW_CACHE_KEYS.autoArchive, next);
        return next;
      });
      setAutoArchiveFeedback(
        res.archivedCount > 0
          ? L(
              `已归档 ${res.archivedCount} 个闲置话题（可在搜索「已归档」查看）`,
              `Archived ${res.archivedCount} idle topic(s) (view under Archived in Search)`,
            )
          : L("当前没有符合条件的闲置话题", "No idle topics qualify right now"),
      );
    } catch (err) {
      setAutoArchiveFeedback(
        err instanceof Error
          ? err.message
          : L("执行自动归档失败", "Failed to run auto-archive"),
      );
    } finally {
      setAutoArchiveRunning(false);
    }
  };

  useEffect(() => {
    if (!notificationPrefs.desktopEnabled) {
      if (testSentTimerRef.current !== null) {
        window.clearTimeout(testSentTimerRef.current);
        testSentTimerRef.current = null;
      }
      setTestSent(false);
    }
  }, [notificationPrefs.desktopEnabled]);

  const handleEnableDesktop = async () => {
    setTestNoticeMsg("");
    const res = await requestDesktopPermission();
    setDesktopPerm(res);
    if (res === "granted") {
      onChangeNotificationPrefs({ ...notificationPrefs, desktopEnabled: true, muted: false });
      await sendPreviewDesktopNotification({
        title: L("Clowder AI 桌面通知已开启", "Clowder desktop notifications enabled"),
        body: L(
          "当成员 @你、运行出错或后台任务完成时，会在这里提醒你。",
          "You'll be notified here when a member pings you, hits an error, or finishes a turn.",
        ),
        autoCloseMs: 4500,
      });
    } else if (res === "denied") {
      setTestNoticeMsg(
        desktopApp
          ? canOpenDesktopSettings
            ? L(
                "系统通知权限未开启，请点右侧「打开系统设置」重新允许",
                "System notification permission is off. Click Open System Settings to allow.",
              )
            : L(
                "系统通知权限已关闭，请在系统设置中允许 Clowder AI 发送通知",
                "System notifications are off. Allow Clowder in your OS notification settings.",
              )
          : L(
              "浏览器已拦截通知权限，请点地址栏左侧图标重新允许",
              "Browser blocked notifications. Click the icon in the address bar to allow.",
            ),
      );
    }
  };

  const handleOpenDesktopSettings = async () => {
    setTestNoticeMsg("");
    const ok = await openDesktopNotificationSettings();
    if (ok) {
      setTestNoticeMsg(
        L(
          "已打开系统通知设置，允许 Clowder AI 后返回窗口即自动生效",
          "Opened system notification settings. Allow Clowder and return here to take effect.",
        ),
      );
    } else {
      setTestNoticeMsg(
        L(
          "无法自动打开系统设置，请手动前往「系统设置 → 通知 → Clowder AI」开启",
          "Could not open system settings automatically. Enable Clowder under System Settings → Notifications.",
        ),
      );
    }
  };

  const handleTestDesktop = async () => {
    setTestNoticeMsg("");
    if (desktopPerm !== "granted") return;
    const ok = await sendPreviewDesktopNotification({
      title: L("测试通知 · Clowder AI", "Test notification · Clowder"),
      body: L(
        "Claude @了你：这是一条桌面通知预览，点击可回到猫咖窗口",
        "Claude pinged you: this is a desktop notification preview. Click to return to Clowder.",
      ),
    });
    if (ok) {
      if (notificationPrefs.soundEnabled) {
        playAlertSound("ping", notificationPrefs.soundVolume);
      }
      setTestSent(true);
      setTestRingKey((k) => k + 1);
      if (testSentTimerRef.current !== null) {
        window.clearTimeout(testSentTimerRef.current);
      }
      testSentTimerRef.current = window.setTimeout(() => {
        setTestSent(false);
        testSentTimerRef.current = null;
      }, 2200);
    } else {
      if (testSentTimerRef.current !== null) {
        window.clearTimeout(testSentTimerRef.current);
        testSentTimerRef.current = null;
      }
      setTestSent(false);
      setTestNoticeMsg(
        desktopApp
          ? L(
              "发送失败，请检查系统通知设置是否允许 Clowder AI 提醒",
              "Failed to send. Check that system notifications are allowed for Clowder.",
            )
          : L(
              "发送失败，请检查系统通知中心是否开启了浏览器提醒",
              "Failed to send. Check that your OS allows notifications from this browser.",
            ),
      );
    }
  };

  const handleSoundSelect = (val: "off" | SoundVolume) => {
    if (val === "off") {
      onChangeNotificationPrefs({ ...notificationPrefs, soundEnabled: false });
      return;
    }
    onChangeNotificationPrefs({
      ...notificationPrefs,
      soundEnabled: true,
      soundVolume: val,
    });
    playAlertSound("ping", val);
  };

  const handleToggleEvent = (kind: NotificationKind, checked: boolean) => {
    onChangeNotificationPrefs({
      ...notificationPrefs,
      events: {
        ...notificationPrefs.events,
        [kind]: checked,
      },
    });
  };

  const desktopSubtext = (() => {
    switch (desktopPerm) {
      case "granted":
        return notificationPrefs.desktopEnabled
          ? L(
              "已授权，后台触发提醒时弹出系统通知，点击直达对应话题",
              "Allowed — sends desktop notifications in the background and jumps to the topic on click",
            )
          : desktopApp
            ? L("已获系统通知授权，当前已关闭桌面弹窗", "System permission granted; popups are currently off")
            : L("已获浏览器授权，当前已关闭桌面弹窗", "Browser permission granted; popups are currently off");
      case "default":
        return desktopApp
          ? L(
              "首次开启时将请求系统通知权限，未授权前仅播放提示音",
              "Will ask for system permission when enabled; only alert sounds play until granted",
            )
          : L(
              "首次开启时请求浏览器权限，未授权前仅播放提示音与标题角标",
              "Will ask for browser permission when enabled; sounds and tab badge still work",
            );
      case "denied":
        return desktopApp
          ? L(
              "系统已关闭 Clowder AI 通知权限，请在系统设置中重新允许",
              "Notifications are disabled for Clowder in system settings",
            )
          : L(
              "已被浏览器拦截，请在地址栏左侧站点设置中重新允许通知",
              "Blocked by browser — re-enable in site settings from the address bar",
            );
      case "insecure":
        return L(
          "当前为非 HTTPS / 非 localhost 访问，浏览器禁用桌面通知（提示音与标题角标仍可用）",
          "Disabled on non-HTTPS / non-localhost origins (sounds and tab badge still work)",
        );
      default:
        return desktopApp
          ? L(
              "当前运行方式不支持系统通知，请通过已安装的桌面应用打开",
              "System notifications require the installed desktop app",
            )
          : L("当前浏览器不支持桌面通知 API", "This browser does not support desktop notifications");
    }
  })();

  const desktopCompactSubtext = (() => {
    switch (desktopPerm) {
      case "granted":
        return notificationPrefs.desktopEnabled
          ? L("已授权 · 点击通知直达话题", "Allowed · click to jump to topic")
          : L("已获授权 · 当前已关闭弹窗", "Allowed · popups off");
      case "default":
        return L("首次开启时请求权限", "Prompts on first enable");
      case "denied":
        return desktopApp
          ? L("系统已关闭通知权限", "Blocked in system settings")
          : L("浏览器已拦截通知", "Blocked by browser");
      case "insecure":
        return L("非 HTTPS / localhost 已禁用", "Requires HTTPS or localhost");
      default:
        return desktopApp
          ? L("仅桌面应用可用", "Desktop app only")
          : L("当前浏览器不支持", "Not supported");
    }
  })();

  const isNewTopicBottom = newTopicButtonPosition === "bottom";
  const renderThumbSidebar = () => (
    <div className={`general-thumb-sb${isNewTopicBottom ? " is-btn-bottom" : ""}`}>
      {isNewTopicBottom ? (
        <>
          <div className="general-thumb-sb-lines">
            <span className="general-thumb-dot" />
            <span className="general-thumb-dot" />
          </div>
          <span className="general-thumb-dot is-on" />
        </>
      ) : (
        <div className="general-thumb-sb-lines">
          <span className="general-thumb-dot is-on" />
          <span className="general-thumb-dot" />
          <span className="general-thumb-dot" />
        </div>
      )}
    </div>
  );

  return (
    <div className="settings-body settings-body-general">
      <div className="general-sec-head">
        <span className="general-sec-title-wrap">
          <span>{L("外观与显示", "Appearance & Display")}</span>
          {backendConn.status !== "connected" && (
            <span
              className={`general-conn-chip${backendConn.status === "disconnected" ? " is-offline" : ""}`}
              role="status"
              aria-live="polite"
            >
              <WifiOff size={11} aria-hidden="true" />
              <span>
                {backendConn.status === "reconnecting"
                  ? t("general.appearance.connReconnecting")
                  : t("general.appearance.connLost")}
              </span>
              {backendConn.status === "disconnected" && (
                <button
                  type="button"
                  className="general-conn-retry"
                  disabled={backendConn.checking}
                  onClick={() => void retryBackendConnection()}
                >
                  {t("general.appearance.connRetry")}
                </button>
              )}
            </span>
          )}
        </span>
        <span className="general-sec-right">
          {fontsChanged && (
            <button
              type="button"
              className="general-reset-link"
              onClick={() => setFonts(defaultFonts)}
            >
              {L("恢复默认字号", "Reset font sizes")}
            </button>
          )}
          <span className="general-sec-meta">{L("仅当前设备生效", "This device only")}</span>
        </span>
      </div>

      <div className="general-look-grid">
        <button
          type="button"
          className={`general-style-card${uiStyle === "catcafe" ? " is-active" : ""}`}
          aria-pressed={uiStyle === "catcafe"}
          disabled={switchingStyle}
          title={t("general.style.catcafe.title")}
          onClick={() => void onSelectUIStyle("catcafe")}
        >
          <div className="general-thumb general-thumb-cat" aria-hidden="true">
            {renderThumbSidebar()}
            <div className="general-thumb-main">
              <div className="general-thumb-msg">
                <span className="general-thumb-av is-cat">
                  <Cat size={9} strokeWidth={2.3} />
                </span>
                <span className="general-thumb-line" />
              </div>
              <span className="general-thumb-line is-short" />
            </div>
          </div>
          <div className="general-style-foot">
            <div className="general-style-copy">
              <span className="general-style-name">{t("general.style.catcafe.name")}</span>
              <span className="general-style-sub">{t("general.style.catcafe.sub")}</span>
            </div>
            <span className="general-check-mark" aria-hidden="true">
              <Check size={10} strokeWidth={3} />
            </span>
          </div>
        </button>

        <button
          type="button"
          className={`general-style-card${uiStyle === "minimal" ? " is-active" : ""}`}
          aria-pressed={uiStyle === "minimal"}
          disabled={switchingStyle}
          title={t("general.style.minimal.title")}
          onClick={() => void onSelectUIStyle("minimal")}
        >
          <div className="general-thumb general-thumb-min" aria-hidden="true">
            {renderThumbSidebar()}
            <div className="general-thumb-main">
              <div className="general-thumb-msg">
                <span className="general-thumb-av is-min">
                  <Terminal size={9} strokeWidth={2.3} />
                </span>
                <span className="general-thumb-line" />
              </div>
              <span className="general-thumb-line is-short" />
            </div>
          </div>
          <div className="general-style-foot">
            <div className="general-style-copy">
              <span className="general-style-name">{t("general.style.minimal.name")}</span>
              <span className="general-style-sub">{t("general.style.minimal.sub")}</span>
            </div>
            <span className="general-check-mark" aria-hidden="true">
              <Check size={10} strokeWidth={3} />
            </span>
          </div>
        </button>

        <div className="general-theme-col" role="group" aria-label={t("general.theme.groupLabel")}>
          <div className="general-theme-label">{t("general.theme.label")}</div>
          <div className="general-theme-opts">
            <button
              type="button"
              className={`general-theme-opt${themePref === "light" ? " is-active" : ""}`}
              aria-pressed={themePref === "light"}
              onClick={() => onChangeTheme("light")}
            >
              <Sun size={13} />
              <span>{t("general.theme.light")}</span>
            </button>
            <button
              type="button"
              className={`general-theme-opt${themePref === "dark" ? " is-active" : ""}`}
              aria-pressed={themePref === "dark"}
              onClick={() => onChangeTheme("dark")}
            >
              <Moon size={13} />
              <span>{t("general.theme.dark")}</span>
            </button>
            <button
              type="button"
              className={`general-theme-opt${themePref === "system" ? " is-active" : ""}`}
              aria-pressed={themePref === "system"}
              onClick={() => onChangeTheme("system")}
            >
              <Monitor size={13} />
              <span>{t("general.theme.system")}</span>
            </button>
          </div>
        </div>
      </div>

      {uiStyleError && (
        <div className="general-style-feedback" role="alert" aria-live="assertive">
          <AlertCircle size={13} aria-hidden="true" className="general-style-feedback-icon" />
          <span className="general-style-feedback-text">
            {uiStyleError.message}
            {reconnectedSinceErr ? t("general.style.reconnectedHint") : ""}
          </span>
          <div className="general-style-feedback-actions">
            {(uiStyleError.retryStyle || uiStyleError.retryLocale) && (
              <button
                type="button"
                className="general-style-feedback-btn"
                disabled={switchingStyle}
                onClick={() => {
                  if (uiStyleError.retryLocale) {
                    void onSelectLocale(uiStyleError.retryLocale);
                  } else if (uiStyleError.retryStyle) {
                    void onSelectUIStyle(uiStyleError.retryStyle);
                  }
                }}
              >
                <RefreshCw size={11} className={switchingStyle ? "is-spinning" : undefined} />
                <span>{switchingStyle ? t("general.style.switching") : t("general.style.retry")}</span>
              </button>
            )}
            <button
              type="button"
              className="general-style-feedback-close"
              aria-label={t("general.style.dismissError")}
              onClick={onDismissUIStyleError}
            >
              <X size={12} />
            </button>
          </div>
        </div>
      )}

      <div className="inset-group">
        <FontSettingsGroup uiStyle={uiStyle} fonts={fonts} />

        <div className="inset-div" />

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L("选择左侧栏「新话题」按钮的摆放位置，仅当前设备生效", "Choose where the New Topic button sits in the sidebar (this device only)")}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("「新话题」按钮位置", "“New Topic” button position")}</span>
              <span className="general-row-hint">
                {newTopicButtonPosition === "top"
                  ? L("左上角对齐主流工具", "Top-left like standard apps")
                  : L("左下角贴近输入区", "Bottom-left near the composer")}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label={L("新话题按钮位置", "New Topic button position")}>
              <button
                type="button"
                className={`theme-seg-btn${newTopicButtonPosition === "top" ? " is-active" : ""}`}
                aria-pressed={newTopicButtonPosition === "top"}
                onClick={() => onChangeNewTopicButtonPosition("top")}
              >
                <span>{L("左上角", "Top-left")}</span>
              </button>
              <button
                type="button"
                className={`theme-seg-btn${newTopicButtonPosition === "bottom" ? " is-active" : ""}`}
                aria-pressed={newTopicButtonPosition === "bottom"}
                onClick={() => onChangeNewTopicButtonPosition("bottom")}
              >
                <span>{L("左下角", "Bottom-left")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="general-sec-head general-sec-gap">
        <span>{L("对话与归档", "Chat & Archiving")}</span>
      </div>

      <div className="inset-group">
        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "控制超长成员回复的默认显示方式（仅当前设备生效）。手动展开或收起的状态在本次打开期间跨话题保留，刷新后重置。",
              "Choose how long agent replies display by default (this device only). Manual expand/collapse states stay across topic switches until reload.",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("长回复显示", "Long replies")}</span>
              <span className="general-row-hint">
                {replyFoldMode === "expanded"
                  ? L(
                      "本机 · 默认完整展开，可在底部收起",
                      "This device · Always expand; collapse from footer",
                    )
                  : L(
                      "本机 · 新回复首次展开，历史折叠",
                      "This device · Expand new replies once; fold older ones",
                    )}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label={L("长回复显示", "Long replies")}>
              <button
                type="button"
                className={`theme-seg-btn${replyFoldMode === "expanded" ? " is-active" : ""}`}
                aria-pressed={replyFoldMode === "expanded"}
                onClick={() => onChangeReplyFoldMode("expanded")}
              >
                <span>{L("默认展开", "Always expand")}</span>
              </button>
              <button
                type="button"
                className={`theme-seg-btn${replyFoldMode === "first-only" ? " is-active" : ""}`}
                aria-pressed={replyFoldMode === "first-only"}
                onClick={() => onChangeReplyFoldMode("first-only")}
              >
                <span>{L("仅首次展开", "First view only")}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="inset-div" />

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "全局生效：超过设定天数无新消息的话题自动移入已归档（保留消息、附件与检索，发消息可自动恢复）；自动跳过置顶、运行中、待回复与定时复用话题",
              "Applies globally: topics with no new messages beyond this window fold into Archived (history, attachments, and search stay intact; new messages wake them). Skips pinned, working, needs-reply, and scheduled topics.",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("闲置自动归档", "Auto-Archive")}</span>
              <span className="general-row-hint">
                {!autoArchiveLoaded
                  ? L("读取配置中…", "Loading settings…")
                  : autoArchive.enabled
                    ? autoArchive.eligibleCount > 0
                      ? L(
                          `全局 · 超过 ${autoArchive.days} 天收纳（当前 ${autoArchive.eligibleCount} 个已超期）`,
                          `Global · After ${autoArchive.days} idle days (${autoArchive.eligibleCount} ready)`,
                        )
                      : L(
                          `全局 · 超过 ${autoArchive.days} 天无新消息自动收纳`,
                          `Global · Archive after ${autoArchive.days} idle days`,
                        )
                    : L("全局 · 已关闭，仅手动归档", "Global · Off, manual archive only")}
              </span>
            </div>
            {autoArchiveFeedback && (
              <div className="general-row-feedback">{autoArchiveFeedback}</div>
            )}
          </div>
          <div className="general-row-ctrl">
            {autoArchiveLoaded && autoArchive.enabled && autoArchive.eligibleCount > 0 && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={autoArchiveRunning || autoArchiveSaving}
                title={L(
                  `立即归档 ${autoArchive.eligibleCount} 个已超过 ${autoArchive.days} 天未活跃的话题`,
                  `Archive ${autoArchive.eligibleCount} topic(s) idle for over ${autoArchive.days} days now`,
                )}
                onClick={() => void handleRunAutoArchiveNow()}
              >
                <Archive size={12} />
                <span>
                  {autoArchiveRunning
                    ? L("归档中…", "Archiving…")
                    : L(`立即归档 (${autoArchive.eligibleCount})`, `Archive now (${autoArchive.eligibleCount})`)}
                </span>
              </button>
            )}
            {autoArchive.enabled && (
              <NumberField
                value={autoArchive.days}
                min={1}
                max={3650}
                step={15}
                unit={t("general.archive.daysUnit")}
                variant="inset"
                size="sm"
                popTitle={L("静置天数", "Idle window")}
                rangeHint={L("1 – 3650 天", "1 – 3650 days")}
                presets={autoArchiveDayPresets}
                slider={{ min: 7, max: 365, step: 1 }}
                disabled={!autoArchiveLoaded || autoArchiveSaving}
                ariaLabel={L("静置天数", "Idle days")}
                title={L("调整自动归档静置天数（1 - 3650 天）", "Adjust auto-archive idle days (1–3650)")}
                onChange={(days) => setAutoArchive((prev) => ({ ...prev, days }))}
                onCommit={(days) => {
                  void saveAutoArchiveConfig({ enabled: autoArchive.enabled, days });
                }}
              />
            )}
            <div className="theme-seg">
              <button
                type="button"
                className={`theme-seg-btn${autoArchive.enabled ? " is-active" : ""}`}
                disabled={!autoArchiveLoaded || autoArchiveSaving}
                onClick={() => {
                  if (!autoArchive.enabled) {
                    void saveAutoArchiveConfig({
                      enabled: true,
                      days: autoArchive.days,
                    });
                  }
                }}
              >
                <span>{L("开启", "On")}</span>
              </button>
              <button
                type="button"
                className={`theme-seg-btn${!autoArchive.enabled ? " is-active" : ""}`}
                disabled={!autoArchiveLoaded || autoArchiveSaving}
                onClick={() => {
                  if (autoArchive.enabled) {
                    void saveAutoArchiveConfig({
                      enabled: false,
                      days: autoArchive.days,
                    });
                  }
                }}
              >
                <span>{L("关闭", "Off")}</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="general-sec-head general-sec-gap">
        <span>{L("通知与提醒", "Notifications & Alerts")}</span>
        <span className="general-sec-meta">{L("仅当前设备生效", "This device only")}</span>
      </div>

      {notificationPrefs.muted && (
        <div className="notify-muted-banner">
          <BellOff size={14} />
          <span>{L("当前处于临时静音，所有桌面通知与提示音已暂停", "Temporarily muted — all desktop notifications and sounds are paused")}</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              onChangeNotificationPrefs({ ...notificationPrefs, muted: false })
            }
          >
            {L("恢复提醒", "Unmute")}
          </button>
        </div>
      )}

      <div className="inset-group">
        <div className="general-inset-row">
          <div className="general-row-copy" title={desktopSubtext}>
            <div className="general-row-inline">
              <span className="general-row-title">
                {desktopApp
                  ? L("系统桌面通知", "Desktop notifications")
                  : L("浏览器桌面通知", "Browser notifications")}
              </span>
              <span className="general-row-hint">{desktopCompactSubtext}</span>
            </div>
            {testNoticeMsg && <div className="general-row-feedback">{testNoticeMsg}</div>}
          </div>
          <div className="general-row-ctrl">
            {desktopPerm === "granted" ? (
              <>
                {notificationPrefs.desktopEnabled && (
                  <button
                    type="button"
                    className={`btn notify-test-btn${testSent ? " is-sent" : ""}`}
                    onClick={() => void handleTestDesktop()}
                  >
                    {testSent ? (
                      <BellRing
                        key={testRingKey}
                        size={12}
                        className="notify-test-bell is-ringing"
                      />
                    ) : (
                      <Bell size={12} className="notify-test-bell" />
                    )}
                    <span>{testSent ? L("已发出", "Sent") : L("测试", "Test")}</span>
                  </button>
                )}
                <div className="theme-seg">
                  <button
                    type="button"
                    className={`theme-seg-btn${notificationPrefs.desktopEnabled ? " is-active" : ""}`}
                    onClick={() =>
                      onChangeNotificationPrefs({
                        ...notificationPrefs,
                        desktopEnabled: true,
                      })
                    }
                  >
                    <span>{L("开启", "On")}</span>
                  </button>
                  <button
                    type="button"
                    className={`theme-seg-btn${!notificationPrefs.desktopEnabled ? " is-active" : ""}`}
                    onClick={() =>
                      onChangeNotificationPrefs({
                        ...notificationPrefs,
                        desktopEnabled: false,
                      })
                    }
                  >
                    <span>{L("关闭", "Off")}</span>
                  </button>
                </div>
              </>
            ) : desktopPerm === "default" ? (
              <button
                type="button"
                className="btn btn-sm primary"
                onClick={() => void handleEnableDesktop()}
              >
                <Bell size={12} />
                <span>{L("授权并开启", "Allow & enable")}</span>
              </button>
            ) : desktopPerm === "denied" && desktopApp && canOpenDesktopSettings ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleOpenDesktopSettings()}
              >
                <Settings size={12} />
                <span>{L("打开系统设置", "Open System Settings")}</span>
              </button>
            ) : (
              <span className="notify-perm-tag">
                {desktopPerm === "denied"
                  ? desktopApp
                    ? L("系统已关闭", "Disabled in OS")
                    : L("已拦截", "Blocked")
                  : L("不可用", "Unavailable")}
              </span>
            )}
          </div>
        </div>

        <div className="inset-div" />

        {(badgePlatform === "windows" || badgePlatform === "darwin") && (
          <>
            <div className="general-inset-row">
              <div className="general-row-copy" title={badgeHint}>
                <div className="general-row-inline">
                  <span className="general-row-title">
                    {badgePlatform === "windows"
                      ? L("任务栏未读角标", "Taskbar unread badge")
                      : L("应用图标未读数", "App icon unread count")}
                  </span>
                  <span className="general-row-hint">{badgeHint}</span>
                </div>
                {onRetryBadge && (
                  <div className="general-style-feedback" role="alert" aria-live="assertive" style={{ marginTop: 6 }}>
                    <AlertCircle size={13} aria-hidden="true" className="general-style-feedback-icon" />
                    <span className="general-style-feedback-text">
                      {L("未能确认桌面角标更新", "Could not confirm the badge update")}
                    </span>
                    <button type="button" className="general-style-feedback-btn" onClick={onRetryBadge}>
                      {L("重试", "Retry")}
                    </button>
                  </div>
                )}
              </div>
              <div className="general-row-ctrl">
                <div className="theme-seg">
                  {[true, false].map((enabled) => (
                    <button
                      key={String(enabled)}
                      type="button"
                      aria-pressed={notificationPrefs.desktopBadgeEnabled === enabled}
                      className={notificationPrefs.desktopBadgeEnabled === enabled ? "theme-seg-btn is-active" : "theme-seg-btn"}
                      onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, desktopBadgeEnabled: enabled })}
                    >
                      {enabled ? L("开启", "On") : L("关闭", "Off")}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="inset-div" />
          </>
        )}

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "内置轻柔合成音色，自动区分 @你、报错、完工与交稿",
              "Subtle built-in tones distinguish mentions, errors, completions, and new works",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("提示音", "Alert sound")}</span>
              <span className="general-row-hint">
                {L("区分 @你 / 报错 / 完工 / 交稿", "Distinct tones per event type")}
              </span>
            </div>
          </div>
          <div className="theme-seg">
            {(
              [
                { id: "off", label: L("关闭", "Off") },
                { id: "low", label: L("轻", "Low") },
                { id: "medium", label: L("中", "Med") },
                { id: "high", label: L("响", "High") },
              ] as const
            ).map((opt) => {
              const active =
                opt.id === "off"
                  ? !notificationPrefs.soundEnabled
                  : notificationPrefs.soundEnabled &&
                    notificationPrefs.soundVolume === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`theme-seg-btn${active ? " is-active" : ""}`}
                  onClick={() => handleSoundSelect(opt.id)}
                >
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="inset-div" />

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={L(
              "默认正盯着当前话题时不打扰，切到别的话题或别的窗口时提醒",
              "By default stays quiet while you're viewing the active topic, and alerts when you switch away",
            )}
          >
            <div className="general-row-inline">
              <span className="general-row-title">{L("提醒时机", "When to notify")}</span>
              <span className="general-row-hint">
                {notificationPrefs.scope === "unfocused"
                  ? L("切出当前话题时触发", "Only when away from the topic")
                  : L("当前与后台均提醒", "Always, including active topic")}
              </span>
            </div>
          </div>
          <div className="theme-seg">
            <button
              type="button"
              className={`theme-seg-btn${notificationPrefs.scope === "unfocused" ? " is-active" : ""}`}
              onClick={() =>
                onChangeNotificationPrefs({ ...notificationPrefs, scope: "unfocused" })
              }
            >
              <span>{L("未聚焦时", "When unfocused")}</span>
            </button>
            <button
              type="button"
              className={`theme-seg-btn${notificationPrefs.scope === "always" ? " is-active" : ""}`}
              onClick={() =>
                onChangeNotificationPrefs({ ...notificationPrefs, scope: "always" })
              }
            >
              <span>{L("始终响铃", "Always")}</span>
            </button>
          </div>
        </div>

        <div className="inset-div" />

        <div className="general-events-block">
          <div className="general-events-subhead">{L("触发提醒的场景", "Notify on events")}</div>
          <div className="general-events-grid">
            {eventRows.map((row) => (
              <div key={row.kind} className="general-event-cell">
                <label className="general-event-check" title={row.desc}>
                  <input
                    type="checkbox"
                    checked={notificationPrefs.events[row.kind]}
                    onChange={(e) => handleToggleEvent(row.kind, e.target.checked)}
                  />
                  <span className="general-event-title">{row.title}</span>
                </label>
                <button
                  type="button"
                  className="icon-btn notify-preview-btn"
                  title={L(`试听「${row.title}」提示音`, `Preview "${row.title}" sound`)}
                  onClick={() => playAlertSound(row.kind, notificationPrefs.soundVolume)}
                >
                  <Volume2 size={13} />
                </button>
              </div>
            ))}
          </div>
        </div>
      </div>

      <div className="general-sec-head general-sec-gap">
        <span>{L("语言与系统", "Language & System")}</span>
      </div>

      <div className="inset-group">
        <div className="general-inset-row">
          <div className="general-row-copy">
            <div className="general-row-inline">
              <span className="general-row-title">{t("general.language.title")}</span>
              <span className="general-row-hint">
                {localePref === "auto"
                  ? t("general.language.hintAuto", {
                      resolved:
                        resolvedLocale === "en"
                          ? t("general.language.resolved.en")
                          : t("general.language.resolved.zh-CN"),
                    })
                  : t("general.language.hintManual")}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label={t("general.language.title")}>
              <button
                type="button"
                className={`theme-seg-btn${localePref === "auto" ? " is-active" : ""}`}
                aria-pressed={localePref === "auto"}
                disabled={switchingStyle}
                onClick={() => void onSelectLocale("auto")}
              >
                <span>{t("general.language.auto")}</span>
              </button>
              <button
                type="button"
                className={`theme-seg-btn${localePref === "zh-CN" ? " is-active" : ""}`}
                aria-pressed={localePref === "zh-CN"}
                disabled={switchingStyle}
                onClick={() => void onSelectLocale("zh-CN")}
              >
                <span>{t("general.language.zhCN")}</span>
              </button>
              <button
                type="button"
                className={`theme-seg-btn${localePref === "en" ? " is-active" : ""}`}
                aria-pressed={localePref === "en"}
                disabled={switchingStyle}
                onClick={() => void onSelectLocale("en")}
              >
                <span>{t("general.language.en")}</span>
              </button>
            </div>
          </div>
        </div>

        <div className="inset-div" />

        <div className="general-inset-row">
          <div className="general-row-copy">
            <div className="general-row-inline">
              <span className="general-row-title">{L("自动检查更新", "Auto-check updates")}</span>
              <span className="general-row-hint" aria-live="polite">
                {autoCheckError || (updateState.autoCheck === null
                  ? L("暂未读取到设置", "Not loaded yet")
                  : updateState.autoCheck
                    ? L("定期检查 GitHub 新版本，安装前需确认", "Checks GitHub periodically; always confirms before installing")
                    : L("仅手动检查时访问 GitHub", "Only contacts GitHub when you check manually"))}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label={L("自动检查更新", "Auto-check updates")}>
              {[true, false].map((enabled) => (
                <button
                  key={String(enabled)}
                  type="button"
                  className={`theme-seg-btn${updateState.autoCheck === enabled ? " is-active" : ""}`}
                  aria-pressed={updateState.autoCheck === enabled}
                  disabled={savingAutoCheck}
                  onClick={() => void saveAutoCheck(enabled)}
                >
                  <span>{enabled ? L("开启", "On") : L("关闭", "Off")}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="inset-div" />
        <div className="general-inset-row">
          <div className="general-row-copy">
            <div className="general-row-inline">
              <span className="general-row-title">{L("更新频道", "Release channel")}</span>
              <span className="general-row-hint" aria-live="polite">
                {channelError || (updateState.channel === null
                  ? L("暂未读取到设置", "Not loaded yet")
                  : updateState.channel === "beta"
                    ? L("接收团队日常协作的 Beta 预发布版与正式版", "Receive beta pre-releases and stable releases")
                    : isPrereleaseVersion(updateState.status.currentVersion)
                      ? L("当前为 Beta 版，将在下个正式版发布时自动切回", "Running beta — will switch back on the next stable release")
                      : L("仅接收经过验证的正式版（推荐）", "Verified stable releases only (recommended)"))}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label={L("更新频道", "Release channel")}>
              {(
                [
                  ["stable", L("正式版", "Stable")],
                  ["beta", L("Beta 版", "Beta")],
                ] as const
              ).map(([ch, label]) => (
                <button
                  key={ch}
                  type="button"
                  className={`theme-seg-btn${updateState.channel === ch ? " is-active" : ""}`}
                  aria-pressed={updateState.channel === ch}
                  disabled={savingChannel}
                  onClick={() => void saveUpdateChannel(ch)}
                >
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="inset-div" />
        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title={
              updateState.checkError || (updateState.status.available
                ? L(
                    `发现${updateState.status.latestPrerelease || isPrereleaseVersion(updateState.status.latestVersion) ? " Beta " : ""}新版本 ${updateState.status.latestVersion}，可查看更新内容并一键升级`,
                    `${updateState.status.latestPrerelease || isPrereleaseVersion(updateState.status.latestVersion) ? "Beta " : ""}Update ${updateState.status.latestVersion} available — view release notes and upgrade`,
                  )
                : updateState.status.state === "up_to_date"
                  ? L("当前已是最新版本", "Up to date")
                  : updateState.status.error
                    ? L(`检查失败：${updateState.status.error}`, `Check failed: ${updateState.status.error}`)
                    : desktopApp
                      ? (updateState.status.supportsHotHandover ?? getDesktopPlatform() !== "windows")
                        ? L("桌面客户端支持应用内下载校验并无中断热切换重启", "Desktop app supports in-app download, verification, and seamless restart")
                        : L("桌面客户端支持应用内下载校验并自动重启更新", "Desktop app supports in-app download, verification, and auto-restart")
                      : (updateState.status.supportsHotHandover ?? true)
                        ? L("Web 服务支持检查更新与无中断热交接升级", "Web service supports seamless zero-downtime handover upgrades")
                        : L("Web 服务支持检查更新与自动升级", "Web service supports automatic in-place upgrades"))
            }
          >
            <div className="general-row-inline">
              <span className="general-row-title">
                Clowder AI{" "}
                {updateState.status.currentVersion
                  ? /^[vV]/.test(updateState.status.currentVersion)
                    ? updateState.status.currentVersion
                    : `v${updateState.status.currentVersion}`
                  : ""}
              </span>
              {isPrereleaseVersion(updateState.status.currentVersion) && (
                <span className="general-beta-tag">Beta</span>
              )}
              <span className="general-row-hint">
                {updateState.status.available
                  ? L(
                      `发现${updateState.status.latestPrerelease || isPrereleaseVersion(updateState.status.latestVersion) ? " Beta " : ""}新版本 ${updateState.status.latestVersion}`,
                      `${updateState.status.latestPrerelease || isPrereleaseVersion(updateState.status.latestVersion) ? "Beta " : ""}${updateState.status.latestVersion} available`,
                    )
                  : updateState.status.state === "up_to_date"
                    ? L("已是最新版本", "Up to date")
                    : updateState.status.error
                      ? L(`检查失败：${updateState.status.error}`, `Check failed: ${updateState.status.error}`)
                      : (updateState.status.supportsHotHandover ??
                          !(desktopApp && getDesktopPlatform() === "windows"))
                        ? L("支持无中断热更新", "Seamless updates supported")
                        : L("支持应用内自动更新", "In-app updates supported")}
              </span>
            </div>
            {updateState.checkError && <div className="general-row-feedback">{updateState.checkError}</div>}
          </div>
          <div className="general-row-ctrl">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => openChangelogModal()}
            >
              <span>{L("更新日志", "Changelog")}</span>
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={
                updateState.reloadNeeded ||
                updateState.checking ||
                updateState.status.state === "downloading" ||
                updateState.status.state === "installing" ||
                updateState.status.state === "restarting" ||
                updateState.status.state === "waiting_idle"
              }
              onClick={() => void checkForAppUpdate({ openModalOnAvailable: true })}
            >
              <RefreshCw
                size={12}
                className={updateState.checking ? "is-spinning" : undefined}
              />
              <span>{updateState.checking ? t("general.update.checking") : t("general.update.checkNow")}</span>
            </button>
            {updateState.autoCheck && updateState.status.available && (
              <button
                type="button"
                className="btn btn-sm primary"
                onClick={() => openUpdateModal()}
              >
                <span>{L("查看更新", "View update")}</span>
              </button>
            )}
          </div>
        </div>

        <div className="inset-div" />

        <button
          type="button"
          className="general-inset-row general-migration-toggle"
          aria-expanded={legacyMigrationOpen}
          onClick={() => setLegacyMigrationOpen((open) => !open)}
        >
          <div className="general-row-copy">
            <div className="general-row-inline">
              <span className="general-row-title">{L("从旧版 Clowder AI 搬家", "Move from Clowder AI")}</span>
              <span className="general-row-hint">
                {L("扫描并导入旧版话题与记忆", "Scan and import legacy topics & memory")}
              </span>
            </div>
          </div>
          <span className="general-migration-caret" aria-hidden="true">
            <ChevronDown
              size={14}
              className={legacyMigrationOpen ? "is-open" : undefined}
            />
          </span>
        </button>
      </div>

      {legacyMigrationOpen && (
        <LegacyMigration
          variant="settings"
          agents={migrationAgents}
          onStarted={onMigrationStarted}
          onOpenTopic={onOpenMigrationTopic}
          onConfigure={onConfigureMembers}
        />
      )}
    </div>
  );
}

function FontSettingsGroup({
  uiStyle,
  fonts,
}: {
  uiStyle: UIStyle;
  fonts: typeof defaultFonts;
}) {
  const { L } = useI18n();
  const codeSize = Math.max(11, fonts.content - 2);
  const rows: Array<{
    field: "ui" | "content";
    title: string;
    hint: string;
    min: number;
    max: number;
    defaultVal: number;
  }> = [
    {
      field: "ui",
      title: L("界面字号", "Interface size"),
      hint: L("侧栏、菜单与按钮", "Sidebar, menus & controls"),
      min: fontMin,
      max: fontMax.ui,
      defaultVal: defaultFonts.ui,
    },
    {
      field: "content",
      title: L("内容字号", "Content size"),
      hint: L("消息正文与代码块", "Message body & code"),
      min: fontMin,
      max: fontMax.content,
      defaultVal: defaultFonts.content,
    },
  ];

  const stepFont = (field: "ui" | "content", delta: number, min: number, max: number) => {
    const next = Math.max(min, Math.min(max, fonts[field] + delta));
    if (next !== fonts[field]) {
      setFonts({ ...fonts, [field]: next });
    }
  };

  return (
    <>
      <div className="font-preview-wrap">
        <div className="font-preview-stage">
          <div className="font-preview-av" aria-hidden="true">
            {uiStyle === "catcafe" ? (
              <Cat size={12} strokeWidth={2.2} />
            ) : (
              <Terminal size={12} strokeWidth={2.2} />
            )}
          </div>
          <div className="font-preview-body">
            <div className="font-preview-meta">
              <span className="font-preview-author">
                {uiStyle === "catcafe" ? L("斑斑", "Banban") : "Antigravity"}
              </span>
              <span className="font-preview-badge">
                {L(`正文 ${fonts.content}px · 代码 ${codeSize}px`, `Body ${fonts.content}px · Code ${codeSize}px`)}
              </span>
            </div>
            <div className="font-preview-text">
              {L("字号修改即时生效，行内代码 ", "Changes apply immediately, and inline code ")}
              <code className="font-preview-code">x = 42</code>
              {L(" 随正文自动缩放。", " scales with body text.")}
            </div>
          </div>
        </div>
      </div>

      {rows.map((row, idx) => {
        const value = fonts[row.field];
        const pct = ((value - row.min) / (row.max - row.min)) * 100;
        const ticks: number[] = [];
        for (let v = row.min; v <= row.max; v += 1) ticks.push(v);
        return (
          <div key={row.field}>
            {idx > 0 && <div className="inset-div" />}
            <div className="general-inset-row font-slider-row">
              <div className="general-row-copy">
                <div className="general-row-inline">
                  <span className="general-row-title">{row.title}</span>
                  <span className="general-row-hint">{row.hint}</span>
                </div>
              </div>
              <div className="font-slider-ctrl">
                <button
                  type="button"
                  className="font-glyph is-sm"
                  disabled={value <= row.min}
                  aria-label={L(`减小${row.title}`, `Decrease ${row.title}`)}
                  title={L("减小 1px", "Decrease 1px")}
                  onClick={() => stepFont(row.field, -1, row.min, row.max)}
                >
                  A
                </button>
                <div className="font-step-track">
                  <div className="font-step-bg" />
                  <div className="font-step-fill" style={{ width: `${pct}%` }} />
                  <div className="font-step-ticks" aria-hidden="true">
                    {ticks.map((v) => (
                      <span
                        key={v}
                        className={`font-step-tick${v === row.defaultVal ? " is-default" : ""}`}
                      />
                    ))}
                  </div>
                  <input
                    type="range"
                    className="font-step-range"
                    min={row.min}
                    max={row.max}
                    step={1}
                    value={value}
                    aria-label={row.title}
                    aria-valuetext={`${value} px`}
                    onChange={(e) => setFonts({ ...fonts, [row.field]: Number(e.target.value) })}
                  />
                </div>
                <button
                  type="button"
                  className="font-glyph is-lg"
                  disabled={value >= row.max}
                  aria-label={L(`增大${row.title}`, `Increase ${row.title}`)}
                  title={L("增大 1px", "Increase 1px")}
                  onClick={() => stepFont(row.field, 1, row.min, row.max)}
                >
                  A
                </button>
                <span className="font-val-pill">{value} px</span>
              </div>
            </div>
          </div>
        );
      })}
    </>
  );
}