import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Info,
  LoaderCircle,
  RefreshCw,
  X,
} from "lucide-react";
import { useEffect } from "react";
import {
  applyAppUpdate,
  checkForAppUpdate,
  closeUpdateModal,
  dismissUpdateNotice,
  isPrereleaseVersion,
  openUpdateReleasePage,
  type AppUpdateViewState,
} from "../lib/appUpdate";
import { getDesktopPlatform } from "../lib/desktopBridge";
import { MarkdownContent } from "./markdown/MarkdownContent";
import "./UpdateModal.css";

function formatTag(raw?: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  return /^[vV]/.test(s) ? s : `v${s}`;
}

function formatDate(raw?: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : s;
}

export function UpdateModal({ update }: { update: AppUpdateViewState }) {
  const { status, modalOpen, checking, actionError, reloadNeeded, reloadVersion } = update;
  const isBusy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";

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

  if (!modalOpen) return null;

  const currentTag = formatTag(status.currentVersion);
  const latestTag = formatTag(reloadNeeded ? reloadVersion : status.latestVersion);
  const releases =
    status.releases && status.releases.length > 0
      ? status.releases
      : status.latestVersion && status.releaseBody
        ? [
            {
              tag: status.latestVersion,
              name: status.releaseName,
              body: status.releaseBody,
              htmlUrl: status.releaseUrl,
              publishedAt: status.publishedAt,
            },
          ]
        : [];

  const title = reloadNeeded
    ? `服务已更新至 ${latestTag || "最新版本"}`
    : status.available && latestTag
      ? `更新到 ${latestTag}`
      : "版本与更新";

  const subtitle = status.available
    ? currentTag && currentTag !== latestTag
      ? `自 ${currentTag} 以来的更新内容`
      : "新版本更新内容"
    : currentTag
      ? `当前版本 ${currentTag}`
      : "";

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
        : isDesktop
          ? "立即更新"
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
            {(status.latestPrerelease || isPrereleaseVersion(latestTag)) && (
              <span className="update-release-badge">Beta</span>
            )}
            {subtitle && <span className="update-modal__subtitle">{subtitle}</span>}
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="关闭更新弹窗"
            onClick={() => closeUpdateModal()}
          >
            <X size={16} />
          </button>
        </header>

        <div className="update-modal__body">
          {checking && (
            <div className="update-banner" role="status">
              <LoaderCircle size={15} className="update-spin" />
              <span>正在检查最新版本与更新日志…</span>
            </div>
          )}

          {isBusy && (
            <div className="update-banner" role="status">
              <LoaderCircle size={15} className="update-spin" />
              <span>{busyBannerText}</span>
            </div>
          )}

          {status.state === "waiting_idle" && (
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

          {effectiveErr && (
            <div className="update-banner is-error" role="alert">
              <AlertCircle size={15} />
              <span>{effectiveErr}</span>
            </div>
          )}

          {status.available && !status.canSelfUpdate && status.unsupportedReason && !isBusy && (
            <div className="update-banner is-muted">
              <Info size={15} />
              <span>{status.unsupportedReason}</span>
            </div>
          )}

          {!status.available && !checking && !reloadNeeded && status.state === "up_to_date" && (
            <div className="update-banner is-muted" role="status">
              <CheckCircle2 size={15} />
              <span>当前已是最新版本 {latestTag || currentTag}。</span>
            </div>
          )}

          {releases.length > 0 ? (
            <div className="update-releases">
              {releases.map((rel) => {
                const tag = formatTag(rel.tag);
                const dateStr = formatDate(rel.publishedAt);
                const showName =
                  rel.name &&
                  rel.name.trim() !== rel.tag &&
                  rel.name.trim() !== `Clowder AI ${rel.tag}`;
                return (
                  <section key={rel.tag} className="update-release-block">
                    <div className="update-release-head">
                      <span className="update-release-ver">{tag}</span>
                      {(rel.prerelease || isPrereleaseVersion(rel.tag)) && (
                        <span className="update-release-badge">Beta</span>
                      )}
                      {showName && <span className="update-release-name">{rel.name}</span>}
                      {dateStr && <span className="update-release-date">{dateStr}</span>}
                    </div>
                    {rel.body ? (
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
          {status.releaseUrl ? (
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
            {status.available || reloadNeeded ? (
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
