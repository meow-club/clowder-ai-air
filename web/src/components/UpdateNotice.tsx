import { ArrowUp, RefreshCw, WifiOff, X } from "lucide-react";
import { useEffect, useSyncExternalStore } from "react";
import {
  applyAppUpdate,
  dismissUpdateNotice,
  getAppUpdateState,
  isPrereleaseVersion,
  openUpdateModal,
  startAppUpdateMonitor,
  subscribeAppUpdateState,
} from "../lib/appUpdate";
import {
  getBackendConnectionState,
  retryBackendConnection,
  startBackendConnectionMonitor,
  subscribeBackendConnection,
} from "../lib/backendConnection";
import {
  dismissCLIUpdateNotice,
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  startCLIUpdateMonitor,
  subscribeCLIUpdateState,
} from "../lib/cliUpdate";
import { shouldShowAppCornerPill } from "../lib/titlebarUpdate";
import { UpdateModal } from "./UpdateModal";
import "./UpdateNotice.css";

function formatTag(raw?: string): string {
  const s = (raw || "").trim();
  if (!s) return "";
  return /^[vV]/.test(s) ? s : `v${s}`;
}

interface UpdateNoticeProps {
  onOpenCLISettings?: () => void;
  hideAppCornerPill?: boolean;
}

/** Quiet HeiNote-style bottom-right corner pills (app update + local CLI updates) + app changelog modal. */
export function UpdateNotice({ onOpenCLISettings, hideAppCornerPill = false }: UpdateNoticeProps) {
  const update = useSyncExternalStore(
    subscribeAppUpdateState,
    getAppUpdateState,
    getAppUpdateState,
  );
  const cliUpdate = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const backendConn = useSyncExternalStore(
    subscribeBackendConnection,
    getBackendConnectionState,
    getBackendConnectionState,
  );

  useEffect(() => startAppUpdateMonitor(), []);
  useEffect(() => startCLIUpdateMonitor(), []);
  useEffect(() => startBackendConnectionMonitor(), []);

  const { status, modalOpen, reloadNeeded, reloadVersion } = update;
  const isBusy =
    status.state === "downloading" ||
    status.state === "installing" ||
    status.state === "restarting";
  const isWaitingIdle = status.state === "waiting_idle";
  const showAppPill = shouldShowAppCornerPill(update, hideAppCornerPill);

  const cliSnap = cliUpdate.snapshot;
  const clis = cliSnap.clis ?? [];
  const busyCLIs = clis.filter((c) => c.state === "updating" || c.state === "verifying");
  const batchRunning = Boolean(cliSnap.batch?.running);
  const cliBusy = batchRunning || busyCLIs.length > 0;
  const noticeableCLIs = cliUpdate.noticeableCLIs;
  const showCLIPill = cliBusy || getCLIUpdateBadgeCount(cliUpdate) > 0;
  const showConnPill = backendConn.status !== "connected";

  if (!showConnPill && !showAppPill && !showCLIPill && !modalOpen) return null;

  const latestTag = formatTag(reloadNeeded ? reloadVersion : status.latestVersion);
  const isDesktop = status.runtimeKind === "desktop";

  let label = "发现新版本";
  if (reloadNeeded) {
    label = latestTag ? `服务已更新至 ${latestTag}` : "服务已更新";
  } else if (status.state === "downloading" || status.state === "installing") {
    label = latestTag ? `正在更新 ${latestTag}…` : "正在更新…";
  } else if (status.state === "restarting") {
    label = latestTag ? `正在重启切换 ${latestTag}…` : "正在重启…";
  } else if (isWaitingIdle) {
    label = latestTag ? `新版本 ${latestTag} 已就绪` : "新版本已就绪";
  } else if (status.state === "error" && status.available) {
    label = latestTag ? `更新 ${latestTag} 失败` : "更新失败";
  } else if (latestTag) {
    const isBeta = Boolean(status.latestPrerelease) || isPrereleaseVersion(latestTag);
    label = isBeta
      ? `发现 Beta 新版本 ${latestTag}`
      : isDesktop
        ? `发现新版客户端 ${latestTag}`
        : `发现新版本 ${latestTag}`;
  }

  const actionLabel = reloadNeeded
    ? "刷新页面"
    : isBusy
      ? "查看进度"
      : isWaitingIdle
        ? "立即重启"
        : "查看更新";

  const onAction = () => {
    if (reloadNeeded) {
      void applyAppUpdate();
    } else if (isWaitingIdle) {
      openUpdateModal();
    } else {
      openUpdateModal();
    }
  };

  let cliLabel = "";
  if (batchRunning && cliSnap.batch) {
    const total = Math.max(1, cliSnap.batch.total);
    if (busyCLIs.length > 1) {
      cliLabel = `正在并行升级 ${busyCLIs.length} 个 CLI（${cliSnap.batch.done}/${total}）…`;
    } else {
      const idx = Math.min(cliSnap.batch.done + 1, total);
      cliLabel = `正在升级 ${busyCLIs[0]?.label || cliSnap.batch.currentLabel || "CLI"} (${idx}/${total})…`;
    }
  } else if (busyCLIs.length > 1) {
    cliLabel = `正在并行升级 ${busyCLIs.length} 个 CLI…`;
  } else if (busyCLIs.length === 1) {
    cliLabel = `正在升级 ${busyCLIs[0].label}…`;
  } else if (noticeableCLIs.length === 1) {
    const only = noticeableCLIs[0];
    cliLabel = only.latest ? `${only.label} 有新版本 ${only.latest}` : `${only.label} 有新版本`;
  } else if (noticeableCLIs.length > 1) {
    cliLabel = `${noticeableCLIs.length} 个 CLI 有新版本`;
  }

  return (
    <>
      {(showConnPill || showAppPill || showCLIPill) && (
        <div className="update-corner-stack" role="region" aria-label="状态与版本通知">
          {showConnPill && (
            <div
              className={`update-pill${backendConn.status === "disconnected" ? " is-error" : ""}`}
              role="status"
              aria-live="assertive"
            >
              {backendConn.status === "reconnecting" ? (
                <RefreshCw size={13} aria-hidden="true" className="update-spin" />
              ) : (
                <WifiOff size={13} aria-hidden="true" />
              )}
              <span className="update-pill__text">
                {backendConn.status === "reconnecting"
                  ? backendConn.handoverInProgress
                    ? "本地服务热切换中…"
                    : "正在重连本地服务…"
                  : "与本地服务失去连接"}
              </span>
              {backendConn.status === "disconnected" && (
                <button
                  type="button"
                  className="update-pill__action"
                  disabled={backendConn.checking}
                  onClick={() => void retryBackendConnection()}
                >
                  重试连接
                </button>
              )}
            </div>
          )}

          {showAppPill && (
            <div
              className={`update-pill${status.state === "error" ? " is-error" : ""}`}
              role="status"
              aria-live="polite"
            >
              <RefreshCw
                size={13}
                aria-hidden="true"
                className={isBusy ? "update-spin" : undefined}
              />
              <span className="update-pill__text">{label}</span>
              <button
                type="button"
                className="update-pill__action"
                onClick={onAction}
              >
                {actionLabel}
              </button>
              {!isBusy && !isWaitingIdle && (
                <button
                  type="button"
                  className="update-pill__close"
                  aria-label="暂不更新"
                  title="暂不提醒此版本"
                  onClick={() => dismissUpdateNotice()}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {showCLIPill && (
            <div className="update-pill" role="status" aria-live="polite">
              {cliBusy ? (
                <RefreshCw size={13} aria-hidden="true" className="update-spin" />
              ) : (
                <ArrowUp size={13} aria-hidden="true" />
              )}
              <span className="update-pill__text">{cliLabel}</span>
              {onOpenCLISettings && (
                <button
                  type="button"
                  className="update-pill__action"
                  onClick={() => onOpenCLISettings()}
                >
                  {cliBusy ? "查看进度" : "查看升级"}
                </button>
              )}
              {!cliBusy && (
                <button
                  type="button"
                  className="update-pill__close"
                  aria-label="暂不提醒 CLI 更新"
                  title="不再提醒当前版本"
                  onClick={() => void dismissCLIUpdateNotice()}
                >
                  <X size={12} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        </div>
      )}
      <UpdateModal update={update} />
    </>
  );
}
