import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Info,
  LoaderCircle,
  RefreshCw,
  X,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { api, type ChangelogResponse } from "../lib/api";
import {
  applyAppUpdate,
  checkForAppUpdate,
  closeUpdateModal,
  dismissUpdateNotice,
  isPrereleaseVersion,
  openUpdateModal,
  openUpdateReleasePage,
  type AppUpdateViewState,
} from "../lib/appUpdate";
import {
  CATEGORY_LABELS,
  defaultChangelogView,
  formatChangelogSummary,
  formatVersionTag,
  groupChangelogByCategory,
  hasStructuredChangelogItems,
  splitInlineCode,
  structuredReleasesFromEntries,
  structuredReleasesFromUpdateStatus,
  type ChangelogViewMode,
  type StructuredRelease,
} from "../lib/changelogView";
import { getDesktopPlatform, type ChangelogCategory } from "../lib/desktopBridge";
import { MarkdownContent } from "./markdown/MarkdownContent";
import "./UpdateModal.css";

const CATEGORY_BADGE_CLASS: Record<ChangelogCategory, string> = {
  feature: "changelog-badge--feature",
  improvement: "changelog-badge--improvement",
  fix: "changelog-badge--fix",
};

function ChangelogItemText({ text }: { text: string }) {
  const parts = splitInlineCode(text);
  return (
    <span className="changelog-list__text">
      {parts.map((part, idx) =>
        part.code ? (
          <code key={idx} className="changelog-inline-code">
            {part.text}
          </code>
        ) : (
          <Fragment key={idx}>{part.text}</Fragment>
        ),
      )}
    </span>
  );
}

export function UpdateModal({ update }: { update: AppUpdateViewState }) {
  const { status, modalOpen, modalMode, channel, checking, actionError, reloadNeeded, reloadVersion } = update;
  const isHistory = modalMode === "history";
  const isBusy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";

  const [view, setView] = useState<ChangelogViewMode>(() => defaultChangelogView(modalMode));
  const [historyData, setHistoryData] = useState<ChangelogResponse | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (modalOpen) {
      setView(defaultChangelogView(modalMode));
    }
  }, [modalOpen, modalMode]);

  useEffect(() => {
    if (!modalOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeUpdateModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [modalOpen]);

  useEffect(() => {
    if (!modalOpen || !isHistory) return;
    const controller = new AbortController();
    setHistoryLoading(true);
    setHistoryError("");
    void api
      .getChangelog(
        {
          limit: 40,
          channel: channel ?? undefined,
        },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) {
          setHistoryData(res);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setHistoryError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setHistoryLoading(false);
        }
      });
    return () => controller.abort();
  }, [modalOpen, isHistory, channel, status.currentVersion, status.latestVersion, reloadTick]);

  const updateReleases = useMemo(() => structuredReleasesFromUpdateStatus(status), [status]);
  const historyReleases = useMemo(
    () => (historyData ? structuredReleasesFromEntries(historyData.releases) : []),
    [historyData],
  );

  const releases: StructuredRelease[] = isHistory ? historyReleases : updateReleases;
  const canToggleViews = useMemo(() => hasStructuredChangelogItems(releases), [releases]);
  const effectiveView: ChangelogViewMode = canToggleViews ? view : "version";
  const groupedByCategory = useMemo(
    () => (canToggleViews ? groupChangelogByCategory(releases) : []),
    [canToggleViews, releases],
  );

  const summaryText = useMemo(() => {
    if (isHistory && historyData) {
      return formatChangelogSummary({
        totalReleases: historyData.totalReleases,
        displayedReleases: historyData.displayedReleases,
        rangeStart: historyData.rangeStart,
        rangeEnd: historyData.rangeEnd,
      });
    }
    if (releases.length === 0) return "";
    return formatChangelogSummary({
      totalReleases: releases.length,
      displayedReleases: releases.length,
      rangeStart: releases[releases.length - 1]?.version,
      rangeEnd: releases[0]?.version,
    });
  }, [isHistory, historyData, releases]);

  if (!modalOpen) return null;

  const currentTag = formatVersionTag(historyData?.currentVersion || status.currentVersion);
  const latestTag = formatVersionTag(reloadNeeded ? reloadVersion : status.latestVersion);

  const title = isHistory
    ? "更新日志"
    : reloadNeeded
      ? `服务已更新至 ${latestTag || "最新版本"}`
      : status.available && latestTag
        ? `更新到 ${latestTag}`
        : "版本与更新";

  const subtitle = isHistory
    ? currentTag
      ? `当前版本 ${currentTag}`
      : ""
    : status.available
      ? currentTag && currentTag !== latestTag
        ? `自 ${currentTag} 以来的更新内容`
        : "新版本更新内容"
      : currentTag
        ? `当前版本 ${currentTag}`
        : "";

  const showBetaHeaderBadge =
    !isHistory && Boolean(status.latestPrerelease || isPrereleaseVersion(latestTag));

  const isDesktop = status.runtimeKind === "desktop";
  const supportsHotHandover =
    typeof status.supportsHotHandover === "boolean"
      ? status.supportsHotHandover
      : !(isDesktop && getDesktopPlatform() === "windows");

  let busyLabel = "正在更新…";
  let busyBannerText = "正在准备自动更新…";
  if (status.state === "downloading") {
    busyLabel = "正在下载更新…";
    busyBannerText = isDesktop
      ? "正在从 GitHub Release 下载桌面端安装包并校验 SHA-256…"
      : "正在下载更新包并校验 SHA-256…";
  } else if (status.state === "installing") {
    busyLabel = "正在安装更新…";
    busyBannerText = "校验通过，正在原子替换程序文件…";
  } else if (status.state === "restarting") {
    busyLabel = "正在切换版本…";
    busyBannerText = isDesktop
      ? supportsHotHandover
        ? "新版本已安装完成，正在通过无中断热切换重启客户端…"
        : "新版本已安装完成，正在重启客户端…"
      : supportsHotHandover
        ? "新版本已安装完成，正在热交接重启并自动刷新页面…"
        : "新版本已安装完成，正在重启服务并自动刷新页面…";
  }

  const effectiveErr = actionError || (status.state === "error" ? status.error : "") || "";

  const confirmLabel = reloadNeeded
    ? "刷新页面"
    : status.state === "waiting_idle"
      ? "立即重启"
      : status.error || actionError
        ? "重试更新"
        : "立即更新";

  return (
    <div
      className="update-modal-backdrop"
      onClick={() => closeUpdateModal()}
      role="presentation"
    >
      <div
        className="update-modal"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="update-modal__head">
          <div className="update-modal__title-wrap">
            <h2>{title}</h2>
            {showBetaHeaderBadge && <span className="update-release-badge">Beta</span>}
            {subtitle && <span className="update-modal__subtitle">{subtitle}</span>}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={isHistory ? "关闭更新日志" : "关闭更新弹窗"}
            onClick={() => closeUpdateModal()}
          >
            <X size={16} />
          </button>
        </header>

        <div className="update-modal__body">
          {!isHistory && checking && (
            <div className="update-banner" role="status">
              <LoaderCircle size={15} className="update-spin" />
              <span>正在检查最新版本与更新日志…</span>
            </div>
          )}

          {!isHistory && isBusy && (
            <div className="update-banner" role="status">
              <LoaderCircle size={15} className="update-spin" />
              <span>{busyBannerText}</span>
            </div>
          )}

          {!isHistory && status.state === "waiting_idle" && (
            <div className="update-banner is-warn" role="status">
              <Info size={15} />
              <span>
                新版本 {latestTag} 已安装完成
                {status.workingTopics && status.workingTopics.length > 0
                  ? `，但当前有 ${status.workingTopics.length} 个话题正在干活中（${status.workingTopics.join("、")}）。可等空闲后再切换，或点击下方「立即重启」。`
                  : "，点击下方「立即重启」或刷新页面即可切换到新版本。"}
              </span>
            </div>
          )}

          {!isHistory && effectiveErr && (
            <div className="update-banner is-error" role="alert">
              <AlertCircle size={15} />
              <span>{effectiveErr}</span>
            </div>
          )}

          {!isHistory &&
            status.available &&
            !status.canSelfUpdate &&
            status.unsupportedReason &&
            !isBusy && (
              <div className="update-banner is-muted">
                <Info size={15} />
                <span>{status.unsupportedReason}</span>
              </div>
            )}

          {!isHistory &&
            !status.available &&
            !checking &&
            !reloadNeeded &&
            status.state === "up_to_date" && (
              <div className="update-banner is-muted" role="status">
                <CheckCircle2 size={15} />
                <span>当前已是最新版本 {latestTag || currentTag}。</span>
              </div>
            )}

          {isHistory && historyLoading ? (
            <div className="update-modal__status" role="status">
              <LoaderCircle size={15} className="update-spin" aria-hidden="true" />
              <span>正在读取更新日志…</span>
            </div>
          ) : isHistory && historyError ? (
            <div className="update-banner is-error" role="alert">
              <AlertCircle size={15} />
              <span>{historyError}</span>
              <button
                type="button"
                className="btn btn-sm update-modal__retry"
                onClick={() => setReloadTick((v) => v + 1)}
              >
                重试
              </button>
            </div>
          ) : releases.length > 0 ? (
            <>
              {(summaryText || canToggleViews) && (
                <div className="update-modal__meta">
                  <span className="update-modal__summary">{summaryText}</span>
                  {canToggleViews && (
                    <div
                      className="theme-seg update-modal__seg"
                      role="radiogroup"
                      aria-label="更新日志视图"
                    >
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveView === "category"}
                        className={`theme-seg-btn${effectiveView === "category" ? " is-active" : ""}`}
                        onClick={() => setView("category")}
                      >
                        按类别
                      </button>
                      <button
                        type="button"
                        role="radio"
                        aria-checked={effectiveView === "version"}
                        className={`theme-seg-btn${effectiveView === "version" ? " is-active" : ""}`}
                        onClick={() => setView("version")}
                      >
                        按版本
                      </button>
                    </div>
                  )}
                </div>
              )}

              {effectiveView === "category" ? (
                <div className="changelog-groups">
                  {groupedByCategory.map((group) => (
                    <section key={group.key} className="changelog-group" aria-label={group.label}>
                      <h3 className="changelog-group__title">
                        <span>{group.label}</span>
                        <span className="changelog-group__count">{group.items.length}</span>
                      </h3>
                      <ul className="changelog-list">
                        {group.items.map((item, idx) => (
                          <li
                            key={`${group.key}-${item.version}-${idx}`}
                            className="changelog-list__item"
                          >
                            <ChangelogItemText text={item.text} />
                            <span className="changelog-list__ver">{item.tag}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))}
                </div>
              ) : (
                <div className="changelog-groups">
                  {releases.map((rel) => {
                    const showName =
                      rel.name &&
                      rel.name.trim() !== rel.tag &&
                      rel.name.trim() !== `Clowder AI ${rel.tag}`;
                    return (
                      <section key={rel.tag} className="changelog-group" aria-label={rel.tag}>
                        <h3 className="changelog-group__title">
                          <span className="changelog-group__ver">{rel.tag}</span>
                          {rel.prerelease && <span className="update-release-badge">Beta</span>}
                          {showName && <span className="update-release-name">{rel.name}</span>}
                          {rel.date && <span className="changelog-group__date">{rel.date}</span>}
                        </h3>
                        {rel.items.length > 0 ? (
                          <ul className="changelog-list">
                            {rel.items.map((item, idx) => (
                              <li
                                key={`${rel.tag}-${idx}`}
                                className="changelog-list__item changelog-list__item--tagged"
                              >
                                <span
                                  className={`changelog-badge ${CATEGORY_BADGE_CLASS[item.category]}`}
                                >
                                  {CATEGORY_LABELS[item.category]}
                                </span>
                                <ChangelogItemText text={item.text} />
                              </li>
                            ))}
                          </ul>
                        ) : rel.body ? (
                          <div className="update-release-body">
                            <MarkdownContent content={rel.body} compact />
                          </div>
                        ) : (
                          <p className="update-empty" style={{ margin: 0 }}>
                            该版本未附带详细更新说明。
                          </p>
                        )}
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          ) : isHistory ? (
            <p className="update-empty">暂无可显示的更新记录。</p>
          ) : !checking ? (
            <p className="update-empty">
              {reloadNeeded
                ? "服务端已切换到新版本，刷新页面即可加载最新前端资源。"
                : status.available
                  ? supportsHotHandover
                    ? "点击下方按钮将自动下载并校验新版本，然后通过无中断热切换重启生效。"
                    : "点击下方按钮将自动下载并校验新版本，然后重启客户端生效。"
                  : "点击下方「检查更新」可拉取最新 Release 与更新日志。"}
            </p>
          ) : null}
        </div>

        <footer className="update-modal__foot">
          {!isHistory && status.releaseUrl ? (
            <button
              type="button"
              className="btn ghost btn-sm"
              onClick={() => void openUpdateReleasePage()}
            >
              <span>在 GitHub 查看</span>
              <ExternalLink size={12} />
            </button>
          ) : (
            <span />
          )}

          <div className="update-modal__foot-actions">
            {isHistory ? (
              <>
                {status.available && latestTag ? (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => openUpdateModal()}
                  >
                    <span>查看新版本 {latestTag}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn"
                    disabled={checking}
                    onClick={() => void checkForAppUpdate({ openModalOnAvailable: true })}
                  >
                    <RefreshCw size={13} className={checking ? "update-spin" : undefined} />
                    <span>{checking ? "检查中…" : "检查更新"}</span>
                  </button>
                )}
                <button
                  type="button"
                  className={status.available ? "btn" : "btn primary"}
                  onClick={() => closeUpdateModal()}
                >
                  关闭
                </button>
              </>
            ) : status.available || reloadNeeded ? (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={isBusy}
                  onClick={() => dismissUpdateNotice()}
                >
                  稍后
                </button>
                {reloadNeeded || status.canSelfUpdate || status.state === "waiting_idle" ? (
                  <button
                    type="button"
                    className="btn primary"
                    disabled={isBusy}
                    onClick={() => void applyAppUpdate()}
                  >
                    {isBusy ? (
                      <>
                        <RefreshCw size={13} className="update-spin" />
                        <span>{busyLabel}</span>
                      </>
                    ) : (
                      <span>{confirmLabel}</span>
                    )}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => void openUpdateReleasePage()}
                  >
                    <span>前往发布页</span>
                    <ExternalLink size={13} />
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn"
                  disabled={checking}
                  onClick={() => void checkForAppUpdate()}
                >
                  <RefreshCw size={13} className={checking ? "update-spin" : undefined} />
                  <span>{checking ? "检查中…" : "检查更新"}</span>
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => closeUpdateModal()}
                >
                  关闭
                </button>
              </>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
