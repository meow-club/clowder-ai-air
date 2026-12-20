import { ChevronDown } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import type { Agent, Locale, LocalePref, Topic, UpdateChannel } from "../../lib/api";
import {
  checkForAppUpdate,
  getAppUpdateState,
  isPrereleaseVersion,
  openChangelogModal,
  openUpdateModal,
  setAutoCheck,
  setUpdateChannel,
  subscribeAppUpdateState,
} from "../../lib/appUpdate";
import { getDesktopPlatform, isDesktopApp } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import { LegacyMigration } from "../LegacyMigration";
import { RefreshSpinner } from "../WorkingIndicator";

export interface SystemSectionProps {
  migrationAgents: Agent[];
  localePref: LocalePref;
  resolvedLocale: Locale;
  switchingStyle: boolean;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onMigrationStarted: (topic: Topic) => void;
  onOpenMigrationTopic?: (topicId: string) => void;
  onConfigureMembers: () => void;
}

export function SystemSection({
  migrationAgents,
  localePref,
  resolvedLocale,
  switchingStyle,
  onSelectLocale,
  onMigrationStarted,
  onOpenMigrationTopic,
  onConfigureMembers,
}: SystemSectionProps) {
  const { t, L } = useI18n();
  const [legacyMigrationOpen, setLegacyMigrationOpen] = useState(false);
  const [savingAutoCheck, setSavingAutoCheck] = useState(false);
  const [autoCheckError, setAutoCheckError] = useState("");
  const [savingChannel, setSavingChannel] = useState(false);
  const [channelError, setChannelError] = useState("");

  const desktopApp = isDesktopApp();
  const updateState = useSyncExternalStore(
    subscribeAppUpdateState,
    getAppUpdateState,
    getAppUpdateState,
  );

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

  return (
    <>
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
            <div className="seg" role="group" aria-label={t("general.language.title")}>
              <button
                type="button"
                className={`seg-btn${localePref === "auto" ? " is-active" : ""}`}
                aria-pressed={localePref === "auto"}
                disabled={switchingStyle}
                onClick={() => void onSelectLocale("auto")}
              >
                <span>{t("general.language.auto")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${localePref === "zh-CN" ? " is-active" : ""}`}
                aria-pressed={localePref === "zh-CN"}
                disabled={switchingStyle}
                onClick={() => void onSelectLocale("zh-CN")}
              >
                <span>{t("general.language.zhCN")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${localePref === "en" ? " is-active" : ""}`}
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
                {autoCheckError ||
                  (updateState.autoCheck === null
                    ? L("暂未读取到设置", "Not loaded yet")
                    : updateState.autoCheck
                      ? L(
                          "定期检查 GitHub 新版本，安装前需确认",
                          "Checks GitHub periodically; always confirms before installing",
                        )
                      : L("仅手动检查时访问 GitHub", "Only contacts GitHub when you check manually"))}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="seg" role="group" aria-label={L("自动检查更新", "Auto-check updates")}>
              {[true, false].map((enabled) => (
                <button
                  key={String(enabled)}
                  type="button"
                  className={`seg-btn${updateState.autoCheck === enabled ? " is-active" : ""}`}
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
                {channelError ||
                  (updateState.channel === null
                    ? L("暂未读取到设置", "Not loaded yet")
                    : updateState.channel === "beta"
                      ? L("接收团队日常协作的 Beta 预发布版与正式版", "Receive beta pre-releases and stable releases")
                      : isPrereleaseVersion(updateState.status.currentVersion)
                        ? L(
                            "当前为 Beta 版，将在下个正式版发布时自动切回",
                            "Running beta — will switch back on the next stable release",
                          )
                        : L("仅接收经过验证的正式版（推荐）", "Verified stable releases only (recommended)"))}
              </span>
            </div>
          </div>
          <div className="general-row-ctrl">
            <div className="seg" role="group" aria-label={L("更新频道", "Release channel")}>
              {(
                [
                  ["stable", L("正式版", "Stable")],
                  ["beta", L("Beta 版", "Beta")],
                ] as const
              ).map(([ch, label]) => (
                <button
                  key={ch}
                  type="button"
                  className={`seg-btn${updateState.channel === ch ? " is-active" : ""}`}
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
              updateState.checkError ||
              (updateState.status.available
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
                        ? L(
                            "桌面客户端支持应用内下载校验并无中断热切换重启",
                            "Desktop app supports in-app download, verification, and seamless restart",
                          )
                        : L(
                            "桌面客户端支持应用内下载校验并自动重启更新",
                            "Desktop app supports in-app download, verification, and auto-restart",
                          )
                      : (updateState.status.supportsHotHandover ?? true)
                        ? L(
                            "Web 服务支持检查更新与无中断热交接升级",
                            "Web service supports seamless zero-downtime handover upgrades",
                          )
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
            <button type="button" className="btn btn-sm" onClick={() => openChangelogModal()}>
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
              <RefreshSpinner active={updateState.checking} size={12} />
              <span>{updateState.checking ? t("general.update.checking") : t("general.update.checkNow")}</span>
            </button>
            {updateState.autoCheck && updateState.status.available && (
              <button type="button" className="btn btn-sm primary" onClick={() => openUpdateModal()}>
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
            <ChevronDown size={14} className={legacyMigrationOpen ? "is-open" : undefined} />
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
    </>
  );
}
