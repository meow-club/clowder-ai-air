import {
  AlertCircle,
  Archive,
  Bell,
  BellOff,
  BellRing,
  Cat,
  Check,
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
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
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
  type Locale,
  type LocalePref,
  type TopicAutoArchiveStatus,
  type UIStyle,
  type UpdateChannel,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { NumberField } from "./NumberField";

const AUTO_ARCHIVE_DAY_PRESETS = [
  { value: 14, label: "14 天", sub: "双周" },
  { value: 60, label: "60 天", sub: "两月" },
  { value: 240, label: "240 天", sub: "长留" },
  { value: 365, label: "365 天", sub: "一年" },
];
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
import type { NewTopicButtonPosition } from "../lib/newTopicPrefs";
import type { ThemePref } from "./SettingsModal";
import "./GeneralSettingsTab.css";

interface GeneralSettingsTabProps {
  themePref: ThemePref;
  uiStyle: UIStyle;
  localePref: LocalePref;
  resolvedLocale: Locale;
  newTopicButtonPosition: NewTopicButtonPosition;
  switchingStyle: boolean;
  uiStyleError: {
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null;
  notificationPrefs: NotificationPrefs;
  onChangeTheme: (pref: ThemePref) => void;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onDismissUIStyleError: () => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

const EVENT_ROWS: {
  kind: NotificationKind;
  title: string;
  shortHint: string;
  desc: string;
}[] = [
  {
    kind: "ping",
    title: "@我 / 等你回复",
    shortHint: "ping 或外部事件",
    desc: "成员调用 clowder ping 主动 @ 你，或外部事件进入「待我回复」",
  },
  {
    kind: "error",
    title: "运行出错 / 需要重登",
    shortHint: "中断或凭证过期",
    desc: "成员异常中断、自动重试耗尽或本机 CLI 登录凭证过期",
  },
  {
    kind: "done",
    title: "后台任务完成",
    shortHint: "整轮收工",
    desc: "话题内整轮所有成员回复收工（手动停止不触发）",
  },
  {
    kind: "work",
    title: "新作品交稿",
    shortHint: "新版本发布",
    desc: "成员发布新版本交互原型、图表或文档作品",
  },
];

export function GeneralSettingsTab({
  themePref,
  uiStyle,
  localePref,
  resolvedLocale,
  newTopicButtonPosition,
  switchingStyle,
  uiStyleError,
  notificationPrefs,
  onChangeTheme,
  onSelectUIStyle,
  onSelectLocale,
  onChangeNewTopicButtonPosition,
  onDismissUIStyleError,
  onChangeNotificationPrefs,
}: GeneralSettingsTabProps) {
  const { t } = useI18n();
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
      setAutoCheckError("保存失败，请重试");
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
      setChannelError("保存失败，请重试");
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
      setAutoArchiveFeedback(err instanceof Error ? err.message : "保存自动归档配置失败");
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
          ? `已归档 ${res.archivedCount} 个闲置话题（可在搜索「已归档」查看）`
          : "当前没有符合条件的闲置话题",
      );
    } catch (err) {
      setAutoArchiveFeedback(err instanceof Error ? err.message : "执行自动归档失败");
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
        title: "Clowder AI 桌面通知已开启",
        body: "当成员 @你、运行出错或后台任务完成时，会在这里提醒你。",
        autoCloseMs: 4500,
      });
    } else if (res === "denied") {
      setTestNoticeMsg(
        desktopApp
          ? canOpenDesktopSettings
            ? "系统通知权限未开启，请点右侧「打开系统设置」重新允许"
            : "系统通知权限已关闭，请在系统设置中允许 Clowder AI 发送通知"
          : "浏览器已拦截通知权限，请点地址栏左侧图标重新允许",
      );
    }
  };

  const handleOpenDesktopSettings = async () => {
    setTestNoticeMsg("");
    const ok = await openDesktopNotificationSettings();
    if (ok) {
      setTestNoticeMsg("已打开系统通知设置，允许 Clowder AI 后返回窗口即自动生效");
    } else {
      setTestNoticeMsg("无法自动打开系统设置，请手动前往「系统设置 → 通知 → Clowder AI」开启");
    }
  };

  const handleTestDesktop = async () => {
    setTestNoticeMsg("");
    if (desktopPerm !== "granted") return;
    const ok = await sendPreviewDesktopNotification({
      title: "测试通知 · Clowder AI",
      body: "Claude @了你：这是一条桌面通知预览，点击可回到猫咖窗口",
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
          ? "发送失败，请检查系统通知设置是否允许 Clowder AI 提醒"
          : "发送失败，请检查系统通知中心是否开启了浏览器提醒",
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
          ? "已授权，后台触发提醒时弹出系统通知，点击直达对应话题"
          : desktopApp
            ? "已获系统通知授权，当前已关闭桌面弹窗"
            : "已获浏览器授权，当前已关闭桌面弹窗";
      case "default":
        return desktopApp
          ? "首次开启时将请求系统通知权限，未授权前仅播放提示音"
          : "首次开启时请求浏览器权限，未授权前仅播放提示音与标题角标";
      case "denied":
        return desktopApp
          ? "系统已关闭 Clowder AI 通知权限，请在系统设置中重新允许"
          : "已被浏览器拦截，请在地址栏左侧站点设置中重新允许通知";
      case "insecure":
        return "当前为非 HTTPS / 非 localhost 访问，浏览器禁用桌面通知（提示音与标题角标仍可用）";
      default:
        return desktopApp
          ? "当前运行方式不支持系统通知，请通过已安装的桌面应用打开"
          : "当前浏览器不支持桌面通知 API";
    }
  })();

  const desktopCompactSubtext = (() => {
    switch (desktopPerm) {
      case "granted":
        return notificationPrefs.desktopEnabled
          ? "已授权 · 点击通知直达话题"
          : "已获授权 · 当前已关闭弹窗";
      case "default":
        return "首次开启时请求权限";
      case "denied":
        return desktopApp ? "系统已关闭通知权限" : "浏览器已拦截通知";
      case "insecure":
        return "非 HTTPS / localhost 已禁用";
      default:
        return desktopApp ? "仅桌面应用可用" : "当前浏览器不支持";
    }
  })();

  return (
    <div className="settings-body settings-body-general">
      <div className="general-sec-head">
        <span>{t("general.appearance.title")}</span>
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
            <div className="general-thumb-sb">
              <span className="general-thumb-dot is-on" />
              <span className="general-thumb-dot" />
              <span className="general-thumb-dot" />
            </div>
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
            <div className="general-thumb-sb">
              <span className="general-thumb-dot is-on" />
              <span className="general-thumb-dot" />
              <span className="general-thumb-dot" />
            </div>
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
          <div
            className="general-row-copy"
            title="选择左侧栏「新话题」按钮的摆放位置，仅当前设备生效"
          >
            <div className="general-row-inline">
              <span className="general-row-title">「新话题」按钮位置</span>
              <span className="general-row-hint">
                左上角对齐主流工具，左下角贴近输入框
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label="新话题按钮位置">
              <button
                type="button"
                className={`theme-seg-btn${newTopicButtonPosition === "top" ? " is-active" : ""}`}
                aria-pressed={newTopicButtonPosition === "top"}
                onClick={() => onChangeNewTopicButtonPosition("top")}
              >
                <span>左上角</span>
              </button>
              <button
                type="button"
                className={`theme-seg-btn${newTopicButtonPosition === "bottom" ? " is-active" : ""}`}
                aria-pressed={newTopicButtonPosition === "bottom"}
                onClick={() => onChangeNewTopicButtonPosition("bottom")}
              >
                <span>左下角</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className="general-sec-head" style={{ marginTop: 2 }}>
        <span>通知与提示音</span>
        <span className="general-sec-meta">仅当前设备生效</span>
      </div>

      {notificationPrefs.muted && (
        <div className="notify-muted-banner">
          <BellOff size={14} />
          <span>当前处于临时静音，所有桌面通知与提示音已暂停</span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              onChangeNotificationPrefs({ ...notificationPrefs, muted: false })
            }
          >
            恢复提醒
          </button>
        </div>
      )}

      <div className="inset-group">
        <div className="general-inset-row">
          <div className="general-row-copy" title={desktopSubtext}>
            <div className="general-row-inline">
              <span className="general-row-title">
                {desktopApp ? "系统桌面通知" : "浏览器桌面通知"}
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
                    <span>{testSent ? "已发出" : "测试"}</span>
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
                    <span>开启</span>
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
                    <span>关闭</span>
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
                <span>授权并开启</span>
              </button>
            ) : desktopPerm === "denied" && desktopApp && canOpenDesktopSettings ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleOpenDesktopSettings()}
              >
                <Settings size={12} />
                <span>打开系统设置</span>
              </button>
            ) : (
              <span className="notify-perm-tag">
                {desktopPerm === "denied"
                  ? desktopApp
                    ? "系统已关闭"
                    : "已拦截"
                  : "不可用"}
              </span>
            )}
          </div>
        </div>

        <div className="inset-div" />

        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title="内置轻柔合成音色，自动区分 @你、报错、完工与交稿"
          >
            <div className="general-row-inline">
              <span className="general-row-title">提示音</span>
              <span className="general-row-hint">区分 @你 / 报错 / 完工 / 交稿</span>
            </div>
          </div>
          <div className="theme-seg">
            {(
              [
                { id: "off", label: "关闭" },
                { id: "low", label: "轻" },
                { id: "medium", label: "中" },
                { id: "high", label: "响" },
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
            title="默认正盯着当前话题时不打扰，切到别的话题或别的窗口时提醒"
          >
            <div className="general-row-inline">
              <span className="general-row-title">提醒时机</span>
              <span className="general-row-hint">
                {notificationPrefs.scope === "unfocused"
                  ? "切出当前话题时触发"
                  : "当前与后台均提醒"}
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
              <span>未聚焦时</span>
            </button>
            <button
              type="button"
              className={`theme-seg-btn${notificationPrefs.scope === "always" ? " is-active" : ""}`}
              onClick={() =>
                onChangeNotificationPrefs({ ...notificationPrefs, scope: "always" })
              }
            >
              <span>始终响铃</span>
            </button>
          </div>
        </div>
      </div>

      <div className="general-sec-head" style={{ marginTop: 2 }}>
        <span>提醒场景</span>
      </div>

      <div className="inset-group">
        {EVENT_ROWS.map((row, idx) => (
          <div key={row.kind}>
            {idx > 0 && <div className="inset-div" />}
            <div className="general-event-row">
              <label className="general-event-check" title={row.desc}>
                <input
                  type="checkbox"
                  checked={notificationPrefs.events[row.kind]}
                  onChange={(e) => handleToggleEvent(row.kind, e.target.checked)}
                />
                <span className="general-event-title">{row.title}</span>
                <span className="general-event-hint">{row.shortHint}</span>
              </label>
              <button
                type="button"
                className="icon-btn notify-preview-btn"
                title={`试听「${row.title}」提示音`}
                onClick={() => playAlertSound(row.kind, notificationPrefs.soundVolume)}
              >
                <Volume2 size={14} />
              </button>
            </div>
          </div>
        ))}
      </div>

      <div className="general-sec-head" style={{ marginTop: 2 }}>
        <span>话题与归档</span>
        <span className="general-sec-meta">全局生效</span>
      </div>

      <div className="inset-group">
        <div className="general-inset-row">
          <div
            className="general-row-copy"
            title="超过设定天数无新消息的话题自动移入已归档（保留消息、附件与检索，发消息可自动恢复）；自动跳过置顶、运行中、待回复与定时复用话题"
          >
            <div className="general-row-inline">
              <span className="general-row-title">闲置自动归档</span>
              <span className="general-row-hint">
                {!autoArchiveLoaded
                  ? "读取配置中…"
                  : autoArchive.enabled
                    ? `超过 ${autoArchive.days} 天无新消息自动收纳`
                    : "已关闭 · 仅手动归档"}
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
                title={`立即归档 ${autoArchive.eligibleCount} 个已超过 ${autoArchive.days} 天未活跃的话题`}
                onClick={() => void handleRunAutoArchiveNow()}
              >
                <Archive size={12} />
                <span>
                  {autoArchiveRunning
                    ? "归档中…"
                    : `立即归档 (${autoArchive.eligibleCount})`}
                </span>
              </button>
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
                <span>开启</span>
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
                <span>关闭</span>
              </button>
            </div>
          </div>
        </div>

        {autoArchive.enabled && (
          <>
            <div className="inset-div" />
            <div className="general-inset-row">
              <div
                className="general-row-copy"
                title="按话题最后消息时间计算，保留消息、附件与全文搜索；置顶、运行中、待回复与定时复用话题始终豁免"
              >
                <div className="general-row-inline">
                  <span className="general-row-title">静置天数</span>
                  <span className="general-row-hint">
                    {autoArchive.eligibleCount > 0
                      ? `当前 ${autoArchive.eligibleCount} 个话题已超期`
                      : "跳过置顶、待回复与定时复用话题"}
                  </span>
                </div>
              </div>
              <div className="general-row-ctrl">
                <div className="theme-seg">
                  {[30, 90, 120, 180].map((d) => (
                    <button
                      key={d}
                      type="button"
                      className={`theme-seg-btn${autoArchive.days === d ? " is-active" : ""}`}
                      disabled={!autoArchiveLoaded || autoArchiveSaving}
                      onClick={() => {
                        if (autoArchive.days !== d) {
                          void saveAutoArchiveConfig({ enabled: true, days: d });
                        }
                      }}
                    >
                      <span>{d}天</span>
                    </button>
                  ))}
                </div>
                <NumberField
                  value={autoArchive.days}
                  min={1}
                  max={3650}
                  step={15}
                  unit="天"
                  variant="inset"
                  size="sm"
                  popTitle="自定义归档天数"
                  rangeHint="1 – 3650 天"
                  presets={AUTO_ARCHIVE_DAY_PRESETS}
                  slider={{ min: 7, max: 365, step: 1 }}
                  disabled={!autoArchiveLoaded || autoArchiveSaving}
                  ariaLabel="自定义静置天数"
                  title="自定义静置天数（1 - 3650 天）"
                  onChange={(days) => setAutoArchive((prev) => ({ ...prev, days }))}
                  onCommit={(days) => {
                    void saveAutoArchiveConfig({ enabled: autoArchive.enabled, days });
                  }}
                />
              </div>
            </div>
          </>
        )}
      </div>

      <div className="general-sec-head" style={{ marginTop: 2 }}>
        <span>关于与更新</span>
      </div>

      <div className="inset-group">
        <div className="general-inset-row">
          <div className="general-row-copy">
            <div className="general-row-inline">
              <span className="general-row-title">自动检查更新</span>
              <span className="general-row-hint" aria-live="polite">
                {autoCheckError || (updateState.autoCheck === null
                  ? "暂未读取到设置"
                  : updateState.autoCheck
                    ? "定期检查 GitHub 新版本，安装前需确认"
                    : "仅手动检查时访问 GitHub")}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label="自动检查更新">
              {[true, false].map((enabled) => (
                <button
                  key={String(enabled)}
                  type="button"
                  className={`theme-seg-btn${updateState.autoCheck === enabled ? " is-active" : ""}`}
                  aria-pressed={updateState.autoCheck === enabled}
                  disabled={savingAutoCheck}
                  onClick={() => void saveAutoCheck(enabled)}
                >
                  <span>{enabled ? "开启" : "关闭"}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="inset-div" />
        <div className="general-inset-row">
          <div className="general-row-copy">
            <div className="general-row-inline">
              <span className="general-row-title">更新频道</span>
              <span className="general-row-hint" aria-live="polite">
                {channelError || (updateState.channel === null
                  ? "暂未读取到设置"
                  : updateState.channel === "beta"
                    ? "接收团队日常协作的 Beta 预发布版与正式版"
                    : isPrereleaseVersion(updateState.status.currentVersion)
                      ? "当前为 Beta 版，将在下个正式版发布时自动切回"
                      : "仅接收经过验证的正式版（推荐）")}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="theme-seg" role="group" aria-label="更新频道">
              {(
                [
                  ["stable", "正式版"],
                  ["beta", "Beta 版"],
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
              updateState.status.available
                ? `发现${updateState.status.latestPrerelease || isPrereleaseVersion(updateState.status.latestVersion) ? " Beta " : ""}新版本 ${updateState.status.latestVersion}，可查看更新内容并一键升级`
                : updateState.status.state === "up_to_date"
                  ? "当前已是最新版本"
                  : updateState.status.error
                    ? `检查失败：${updateState.status.error}`
                    : desktopApp
                      ? (updateState.status.supportsHotHandover ?? getDesktopPlatform() !== "windows")
                        ? "桌面客户端支持应用内下载校验并无中断热切换重启"
                        : "桌面客户端支持应用内下载校验并自动重启更新"
                      : (updateState.status.supportsHotHandover ?? true)
                        ? "Web 服务支持检查更新与无中断热交接升级"
                        : "Web 服务支持检查更新与自动升级"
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
                  ? `发现${updateState.status.latestPrerelease || isPrereleaseVersion(updateState.status.latestVersion) ? " Beta " : ""}新版本 ${updateState.status.latestVersion}`
                  : updateState.status.state === "up_to_date"
                    ? "已是最新版本"
                    : updateState.status.error
                      ? `检查失败：${updateState.status.error}`
                      : (updateState.status.supportsHotHandover ??
                          !(desktopApp && getDesktopPlatform() === "windows"))
                        ? "支持无中断热更新"
                        : "支持应用内自动更新"}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => openChangelogModal()}
            >
              <span>更新日志</span>
            </button>
            {updateState.autoCheck && updateState.status.available ? (
              <button
                type="button"
                className="btn btn-sm primary"
                onClick={() => openUpdateModal()}
              >
                <RefreshCw size={12} />
                <span>查看更新</span>
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                disabled={updateState.checking}
                onClick={() => void checkForAppUpdate({ openModalOnAvailable: true })}
              >
                <RefreshCw
                  size={12}
                  className={updateState.checking ? "is-spinning" : undefined}
                />
                <span>{updateState.checking ? "检查中…" : "检查更新"}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
