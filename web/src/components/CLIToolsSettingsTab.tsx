import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Agent, CLIUpdateStatus, CLIWorkingTopicRef } from "../lib/api";
import {
  cancelOneCLI,
  checkCLIUpdatesNow,
  fetchCLIUpdatesOnce,
  getCLIUpdateState,
  installOneCLI,
  setCLIAutoCheck,
  subscribeCLIUpdateState,
  upgradeAllCLIsNow,
  upgradeOneCLI,
} from "../lib/cliUpdate";
import { openExternalLink } from "../lib/externalLink";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "./AgentAvatar";
import "./CLIToolsSettingsTab.css";

interface CLIToolsSettingsTabProps {
  agents: Agent[];
  onClose: () => void;
  onUpgraded?: () => void;
}

export function CLIToolsSettingsTab({
  agents,
  onClose,
  onUpgraded,
}: CLIToolsSettingsTabProps) {
  const view = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const { snapshot, loaded, actionError } = view;
  const clis = snapshot.clis ?? [];

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [showMissing, setShowMissing] = useState(false);
  const [savingAuto, setSavingAuto] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [installConfirmId, setInstallConfirmId] = useState<string | null>(null);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
  const cancellingIdsRef = useRef<Set<string>>(new Set());
  const [warnConfirm, setWarnConfirm] = useState<{
    id: string;
    topics: CLIWorkingTopicRef[];
  } | null>(null);
  const prevBusyRef = useRef(false);

  useEffect(() => {
    void fetchCLIUpdatesOnce();
  }, []);

  const busyCLIs = useMemo(
    () =>
      clis.filter(
        (c) => c.state === "installing" || c.state === "updating" || c.state === "verifying",
      ),
    [clis],
  );
  const anyBusy = Boolean(snapshot.batch?.running) || busyCLIs.length > 0;

  useEffect(() => {
    if (prevBusyRef.current && !anyBusy) {
      onUpgraded?.();
    }
    prevBusyRef.current = anyBusy;
  }, [anyBusy, onUpgraded]);

  const agentsByAdapter = useMemo(() => {
    const map = new Map<string, Agent[]>();
    for (const a of agents) {
      const list = map.get(a.adapter) ?? [];
      list.push(a);
      map.set(a.adapter, list);
    }
    return map;
  }, [agents]);

  const installed = useMemo(() => clis.filter((c) => c.installed), [clis]);
  const missing = useMemo(() => clis.filter((c) => !c.installed), [clis]);
  const anyMissingActive = useMemo(
    () => missing.some((c) => c.state === "installing" || c.state === "verifying" || c.state === "error"),
    [missing],
  );
  const isMissingExpanded = showMissing || installed.length === 0 || anyMissingActive;
  const updatable = useMemo(
    () =>
      installed.filter(
        (c) =>
          c.updateAvailable &&
          c.state !== "installing" &&
          c.state !== "updating" &&
          c.state !== "verifying",
      ),
    [installed],
  );

  const handleToggleAutoCheck = async () => {
    setSavingAuto(true);
    try {
      await setCLIAutoCheck(!snapshot.autoCheck);
    } finally {
      setSavingAuto(false);
    }
  };

  const handleUpgradeOne = async (c: CLIUpdateStatus, force = false) => {
    if (!force && c.workingTopics && c.workingTopics.length > 0) {
      setWarnConfirm({ id: c.id, topics: c.workingTopics });
      return;
    }
    setWarnConfirm(null);
    const res = await upgradeOneCLI(c.id, force);
    if (!res.ok && res.workingTopics.length > 0) {
      setWarnConfirm({ id: c.id, topics: res.workingTopics });
    }
  };

  const handleCopy = (id: string, text: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => {
      setCopiedId((cur) => (cur === id ? null : cur));
    }, 1500);
  };

  const handleInstallOne = async (id: string) => {
    setInstallConfirmId(null);
    setShowMissing(true);
    await installOneCLI(id);
  };

  const handleCancelOne = async (id: string) => {
    if (cancellingIdsRef.current.has(id)) return;
    cancellingIdsRef.current.add(id);
    setCancellingIds(new Set(cancellingIdsRef.current));
    try {
      await cancelOneCLI(id);
    } finally {
      cancellingIdsRef.current.delete(id);
      setCancellingIds(new Set(cancellingIdsRef.current));
    }
  };

  const renderBusyAction = (c: CLIUpdateStatus) => {
    if (c.state === "verifying") {
      return (
        <button type="button" className="cli-btn-soft" disabled>
          <RefreshCw size={12} className="cli-spin" />
          <span>校验中</span>
        </button>
      );
    }
    const isCancelling = cancellingIds.has(c.id);
    return (
      <button
        type="button"
        className="cli-btn-soft"
        disabled={isCancelling}
        onClick={() => void handleCancelOne(c.id)}
      >
        {isCancelling ? <RefreshCw size={12} className="cli-spin" /> : <X size={12} />}
        <span>{isCancelling ? "取消中…" : "取消"}</span>
      </button>
    );
  };

  const batch = snapshot.batch;
  const showBatchRunning = Boolean(batch?.running);
  const showBatchResult =
    !showBatchRunning &&
    Boolean(
      batch &&
        ((batch.changed && batch.changed.length > 0) ||
          (batch.skipped && batch.skipped.length > 0) ||
          (batch.failed && batch.failed.length > 0)),
    );
  const showBatchPrompt = !showBatchRunning && !showBatchResult && updatable.length >= 2;
  const hasTopPrimaryCTA = showBatchPrompt || (showBatchResult && updatable.length >= 2);

  return (
    <div className="cli-tab-wrap">
      <div className="settings-head">
        <span>CLI 工具</span>
        <div className="cli-head-right">
          <button
            type="button"
            className="cli-autocheck-pill"
            disabled={savingAuto}
            title="开启后后台每 15 分钟静默检测本机 CLI 新版本，仅提醒不自动升级"
            onClick={() => void handleToggleAutoCheck()}
          >
            <span
              className={`cli-autocheck-dot${snapshot.autoCheck ? " is-on" : ""}`}
              aria-hidden="true"
            />
            <span>自动检测：{snapshot.autoCheck ? "开" : "关"}</span>
          </button>
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={snapshot.checking}
            onClick={() => void checkCLIUpdatesNow(true)}
          >
            <RefreshCw size={12} className={snapshot.checking ? "cli-spin" : undefined} />
            <span>{snapshot.checking ? "检测中…" : "重新检测"}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title="关闭"
            aria-label="关闭设置"
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="cli-body">
        {actionError && (
          <div className="cli-summary-bar is-err" role="alert">
            <div className="cli-summary-line is-danger">
              <AlertTriangle size={13} />
              <span>{actionError}</span>
            </div>
          </div>
        )}

        {showBatchRunning && batch && (
          <div className="cli-summary-bar" role="status">
            <div className="cli-summary-copy">
              <div className="cli-summary-line is-blue">
                <RefreshCw size={13} className="cli-spin" />
                <span>
                  {busyCLIs.length > 1
                    ? `正在并行升级 ${busyCLIs.map((c) => c.label).join("、")}（已完成 ${batch.done}/${Math.max(1, batch.total)}）`
                    : `正在升级 ${busyCLIs[0]?.label || batch.currentLabel || "CLI"}（${Math.min(batch.done + 1, Math.max(1, batch.total))}/${Math.max(1, batch.total)}）`}
                </span>
              </div>
              <div className="cli-progress-track">
                <div
                  className="cli-progress-fill"
                  style={{
                    width: `${Math.min(
                      96,
                      Math.max(
                        12,
                        Math.round(
                          ((batch.done + Math.max(1, busyCLIs.length) * 0.5) /
                            Math.max(1, batch.total)) *
                            100,
                        ),
                      ),
                    )}%`,
                  }}
                />
              </div>
            </div>
          </div>
        )}

        {showBatchResult && batch && (
          <div
            className={`cli-summary-bar${batch.failed && batch.failed.length > 0 ? " is-err" : " is-done"}`}
            role="status"
          >
            <div
              className={`cli-summary-line${batch.failed && batch.failed.length > 0 ? " is-danger" : " is-green"}`}
            >
              {batch.failed && batch.failed.length > 0 ? (
                <AlertTriangle size={13} />
              ) : (
                <Check size={13} />
              )}
              <span>
                {[
                  batch.changed && batch.changed.length > 0
                    ? `已升级 ${batch.changed.join("、")}`
                    : "",
                  batch.skipped && batch.skipped.length > 0
                    ? `跳过 ${batch.skipped.join("、")}`
                    : "",
                  batch.failed && batch.failed.length > 0
                    ? `${batch.failed.length} 个失败`
                    : "",
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </div>
            {updatable.length >= 2 && (
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={anyBusy}
                onClick={() => void upgradeAllCLIsNow(false)}
              >
                <ArrowUp size={12} />
                <span>升级剩余 ({updatable.length})</span>
              </button>
            )}
          </div>
        )}

        {showBatchPrompt && (
          <div className="cli-summary-bar" role="status">
            <div className="cli-summary-line is-blue">
              <ArrowUp size={13} />
              <span>{updatable.map((u) => u.label).join("、")} 有新版本</span>
            </div>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={anyBusy}
              onClick={() => void upgradeAllCLIsNow(false)}
            >
              <ArrowUp size={12} />
              <span>全部升级 ({updatable.length})</span>
            </button>
          </div>
        )}

        {!loaded && clis.length === 0 ? (
          <div className="cli-empty-note">正在读取本机 CLI 版本信息…</div>
        ) : (
          <>
            <div className="cli-sec-head">
              <span>已安装（{installed.length}）</span>
              <span className="cli-sec-hint">点击条目查看路径与升级命令</span>
            </div>

            {installed.length > 0 ? (
              <div className="cli-inset-group">
                {installed.map((c, idx) => {
                  const expanded = expandedId === c.id;
                  const isBusy = c.state === "updating" || c.state === "verifying";
                  const rowAgents = agentsByAdapter.get(c.id) ?? [];
                  const isWorking = Boolean(c.workingTopics && c.workingTopics.length > 0);
                  const showWarn = warnConfirm?.id === c.id;
                  const pathDisplay =
                    c.realPath && c.realPath !== c.path
                      ? `${c.path} → ${c.realPath}`
                      : c.path || "";

                  return (
                    <div key={c.id} className="cli-row-wrap">
                      {idx > 0 && <div className="cli-inset-div" />}
                      <div
                        className="cli-row is-clickable"
                        role="button"
                        tabIndex={0}
                        aria-expanded={expanded}
                        onClick={() => setExpandedId(expanded ? null : c.id)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setExpandedId(expanded ? null : c.id);
                          }
                        }}
                      >
                        <span className="cli-icon-box">
                          <HarnessGlyph adapter={c.id} size={16} />
                        </span>

                        <div className="cli-main">
                          <div className="cli-name-line">
                            <span className="cli-name">{c.label}</span>
                            {c.via && c.via !== "unknown" && c.viaLabel && (
                              <span className="cli-via">{c.viaLabel}</span>
                            )}
                            {rowAgents.length > 0 && (
                              <span className="cli-ava-stack">
                                {rowAgents.map((ag) => (
                                  <span
                                    key={ag.id}
                                    className="cli-ava-item"
                                    title={
                                      isWorking
                                        ? `${ag.displayName || ag.name}（${c.workingTopics?.length} 个话题干活中）`
                                        : ag.displayName || ag.name
                                    }
                                  >
                                    <AgentAvatar agent={ag} size={AVATAR_SIZE.compact} />
                                    {isWorking && (
                                      <span className="cli-ava-work-dot" aria-hidden="true" />
                                    )}
                                  </span>
                                ))}
                              </span>
                            )}
                          </div>

                          <div className="cli-ver-line">
                            <span>{c.version || "未知版本"}</span>
                            {c.updateAvailable && c.latest && (
                              <>
                                <span className="cli-ver-arrow">→</span>
                                <span className="cli-ver-new">{c.latest}</span>
                              </>
                            )}
                            {isBusy && c.step && (
                              <span className="cli-ver-step">· {c.step}</span>
                            )}
                          </div>
                        </div>

                        <div
                          className="cli-right"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {isBusy ? (
                            renderBusyAction(c)
                          ) : c.updateAvailable ? (
                            <button
                              type="button"
                              className={
                                hasTopPrimaryCTA || isWorking
                                  ? "cli-btn-soft"
                                  : "btn primary btn-sm"
                              }
                              title={c.command ? `执行 ${c.command}` : `升级 ${c.label}`}
                              onClick={() => void handleUpgradeOne(c, false)}
                            >
                              <ArrowUp size={12} />
                              <span>升级</span>
                            </button>
                          ) : c.latest ? (
                            <span className="cli-status-ok">
                              <Check size={12} />
                              <span>已最新</span>
                            </span>
                          ) : c.command ? (
                            <button
                              type="button"
                              className="btn btn-sm"
                              title={`无法提前获取最新版本号，点击将直接运行 ${c.command} 检查并升级`}
                              onClick={() => void handleUpgradeOne(c, false)}
                            >
                              <RefreshCw size={11} />
                              <span>检查并升级</span>
                            </button>
                          ) : (
                            <span
                              className="cli-status-muted"
                              title="未识别安装来源或无公开升级入口，请按原安装方式手动更新"
                            >
                              需手动更新
                            </span>
                          )}
                        </div>
                      </div>

                      {showWarn && warnConfirm && (
                        <div className="cli-warn-strip" role="alert">
                          <span className="cli-warn-text">
                            <AlertTriangle size={12} />
                            <span>
                              {warnConfirm.topics.map((t) => `「${t.title}」`).join("、")} 正在使用{" "}
                              {c.label}，建议空闲后再升级
                            </span>
                          </span>
                          <span className="cli-warn-actions">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setWarnConfirm(null)}
                            >
                              稍后
                            </button>
                            <button
                              type="button"
                              className="btn primary btn-sm"
                              onClick={() => void handleUpgradeOne(c, true)}
                            >
                              仍要升级
                            </button>
                          </span>
                        </div>
                      )}

                      {c.state === "error" && c.error && (
                        <div className="cli-err-strip" role="alert">
                          <div className="cli-err-head">
                            <span className="cli-err-title">
                              <AlertTriangle size={12} />
                              <span>{c.error}</span>
                            </span>
                            <span className="cli-warn-actions">
                              {c.command && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => handleCopy(c.id, c.command || "")}
                                >
                                  <Copy size={11} />
                                  <span>{copiedId === c.id ? "已复制" : "复制命令"}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn primary btn-sm"
                                onClick={() => void handleUpgradeOne(c, false)}
                              >
                                重试
                              </button>
                            </span>
                          </div>
                          {c.errorOutput && (
                            <pre className="cli-err-log">{c.errorOutput}</pre>
                          )}
                        </div>
                      )}

                      {expanded && (
                        <div className="cli-detail">
                          {pathDisplay && (
                            <div className="cli-detail-row">
                              <span className="cli-detail-lbl">路径</span>
                              <span className="cli-detail-val" title={pathDisplay}>
                                {pathDisplay}
                              </span>
                            </div>
                          )}
                          <div className="cli-detail-row">
                            <span className="cli-detail-lbl">命令</span>
                            <span
                              className="cli-detail-val"
                              title={c.command || "未识别安装来源，请按原方式手动更新"}
                            >
                              {c.command || "未识别安装来源，请按原方式手动更新"}
                            </span>
                            {c.command && (
                              <button
                                type="button"
                                className="btn ghost btn-sm"
                                onClick={() => handleCopy(c.id, c.command || "")}
                              >
                                <Copy size={11} />
                                <span>{copiedId === c.id ? "已复制" : "复制"}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="cli-empty-note">未检测到本机已安装的内置 CLI</div>
            )}

            {missing.length > 0 && (
              <>
                <button
                  type="button"
                  className="cli-missing-toggle"
                  aria-expanded={isMissingExpanded}
                  onClick={() => setShowMissing((v) => !v)}
                >
                  <ChevronDown
                    size={12}
                    className={`cli-missing-chev${isMissingExpanded ? " is-open" : ""}`}
                  />
                  <span>未安装（{missing.length}）</span>
                </button>

                {isMissingExpanded && (
                  <div className="cli-inset-group is-missing">
                    {missing.map((c, idx) => {
                      const inst = c.install;
                      const isInstalling = c.state === "installing" || c.state === "verifying";
                      const isConfirming = installConfirmId === c.id && !isInstalling;
                      const copyCmd = inst?.command || "";
                      const terminalLabel = inst?.terminalLabel || "";
                      const noteText = inst?.note || (!copyCmd ? c.installHint || "" : "");
                      const pct = typeof c.progress === "number" && c.progress > 0 ? Math.min(100, c.progress) : 0;

                      return (
                        <div key={c.id} className="cli-row-wrap">
                          {idx > 0 && <div className="cli-inset-div" />}
                          <div className="cli-row">
                            <span className="cli-icon-box">
                              <HarnessGlyph adapter={c.id} size={16} />
                            </span>
                            <div className="cli-main">
                              <div className="cli-name-line">
                                <span className="cli-name">{c.label}</span>
                                {inst?.methodLabel && (
                                  <span
                                    className={`cli-via${inst.missingPrereq ? " is-warn" : ""}`}
                                  >
                                    {inst.methodLabel}
                                  </span>
                                )}
                              </div>

                              {isInstalling ? (
                                <div className="cli-install-progress">
                                  <span className="cli-ver-step">
                                    {c.step || (c.state === "verifying" ? "校验安装结果…" : "正在安装…")}
                                  </span>
                                  <div className="cli-progress-track">
                                    <div
                                      className={`cli-progress-fill${pct === 0 ? " is-indeterminate" : ""}`}
                                      style={pct > 0 ? { width: `${pct}%` } : undefined}
                                    />
                                  </div>
                                </div>
                              ) : copyCmd ? (
                                <div className="cli-missing-sub">
                                  {terminalLabel && (
                                    <span className="cli-term-tag">{terminalLabel}</span>
                                  )}
                                  <span className="cli-missing-cmd" title={copyCmd}>
                                    {copyCmd}
                                  </span>
                                </div>
                              ) : noteText ? (
                                <span className="cli-missing-note" title={noteText}>
                                  {noteText}
                                </span>
                              ) : null}
                            </div>

                            <div className="cli-right">
                              {isInstalling ? (
                                renderBusyAction(c)
                              ) : inst?.canInstall ? (
                                <>
                                  {copyCmd && (
                                    <button
                                      type="button"
                                      className="btn ghost btn-sm cli-copy-icon-btn"
                                      title={
                                        copiedId === c.id
                                          ? "已复制安装命令"
                                          : `复制${terminalLabel ? ` ${terminalLabel} ` : ""}安装命令`
                                      }
                                      aria-label={`复制 ${c.label} 安装命令`}
                                      onClick={() => handleCopy(c.id, copyCmd)}
                                    >
                                      {copiedId === c.id ? (
                                        <Check size={12} />
                                      ) : (
                                        <Copy size={12} />
                                      )}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className={isConfirming ? "cli-btn-soft" : "btn primary btn-sm"}
                                    onClick={() =>
                                      setInstallConfirmId(isConfirming ? null : c.id)
                                    }
                                  >
                                    <Download size={12} />
                                    <span>下载安装</span>
                                  </button>
                                </>
                              ) : inst?.missingPrereq ? (
                                <>
                                  {copyCmd && (
                                    <button
                                      type="button"
                                      className="btn ghost btn-sm cli-copy-icon-btn"
                                      title={
                                        copiedId === c.id
                                          ? "已复制安装命令"
                                          : `复制${terminalLabel ? ` ${terminalLabel} ` : ""}命令`
                                      }
                                      aria-label={`复制 ${c.label} 命令`}
                                      onClick={() => handleCopy(c.id, copyCmd)}
                                    >
                                      {copiedId === c.id ? (
                                        <Check size={12} />
                                      ) : (
                                        <Copy size={12} />
                                      )}
                                    </button>
                                  )}
                                  {inst.prereqUrl ? (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      title={`需先安装 ${inst.missingPrereq}，点击打开官方下载页`}
                                      onClick={() => void openExternalLink(inst.prereqUrl!)}
                                    >
                                      <ExternalLink size={11} />
                                      <span>安装 {inst.missingPrereq}</span>
                                    </button>
                                  ) : (
                                    <span className="cli-status-muted">
                                      缺少 {inst.missingPrereq}
                                    </span>
                                  )}
                                </>
                              ) : (
                                <>
                                  {copyCmd && (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      title={`复制${terminalLabel ? ` ${terminalLabel} ` : ""}命令`}
                                      onClick={() => handleCopy(c.id, copyCmd)}
                                    >
                                      {copiedId === c.id ? (
                                        <Check size={11} />
                                      ) : (
                                        <Copy size={11} />
                                      )}
                                      <span>{copiedId === c.id ? "已复制" : "复制命令"}</span>
                                    </button>
                                  )}
                                  {inst?.url ? (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      title={`打开 ${c.label} 官方下载页`}
                                      onClick={() => void openExternalLink(inst.url!)}
                                    >
                                      <ExternalLink size={11} />
                                      <span>{inst.urlLabel || "官方下载页"}</span>
                                    </button>
                                  ) : !copyCmd ? (
                                    <span className="cli-status-muted">需手动安装</span>
                                  ) : null}
                                </>
                              )}
                            </div>
                          </div>

                          {isConfirming && inst?.canInstall && (
                            <div className="cli-confirm-strip" role="region" aria-label="确认安装来源">
                              <div className="cli-confirm-copy">
                                <span className="cli-confirm-title">
                                  通过 {inst.methodLabel || "官方方式"} 安装 {c.label}
                                  {inst.source ? `（来源：${inst.source}）` : ""}
                                </span>
                                {copyCmd && (
                                  <span className="cli-confirm-cmd" title={copyCmd}>
                                    {terminalLabel ? `${terminalLabel} · ` : ""}
                                    {copyCmd}
                                  </span>
                                )}
                              </div>
                              <span className="cli-warn-actions">
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() => setInstallConfirmId(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="btn primary btn-sm"
                                  onClick={() => void handleInstallOne(c.id)}
                                >
                                  确认安装
                                </button>
                              </span>
                            </div>
                          )}

                          {c.state === "error" && c.error && (
                            <div className="cli-err-strip" role="alert">
                              <div className="cli-err-head">
                                <span className="cli-err-title">
                                  <AlertTriangle size={12} />
                                  <span>{c.error}</span>
                                </span>
                                <span className="cli-warn-actions">
                                  {copyCmd && (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      onClick={() => handleCopy(c.id, copyCmd)}
                                    >
                                      <Copy size={11} />
                                      <span>{copiedId === c.id ? "已复制" : "复制命令"}</span>
                                    </button>
                                  )}
                                  {inst?.canInstall ? (
                                    <button
                                      type="button"
                                      className="btn primary btn-sm"
                                      onClick={() => void handleInstallOne(c.id)}
                                    >
                                      重试
                                    </button>
                                  ) : inst?.url ? (
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      onClick={() => void openExternalLink(inst.url!)}
                                    >
                                      <ExternalLink size={11} />
                                      <span>{inst.urlLabel || "官方下载页"}</span>
                                    </button>
                                  ) : null}
                                </span>
                              </div>
                              {c.errorOutput && (
                                <pre className="cli-err-log">{c.errorOutput}</pre>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
