import { ChevronRight, ExternalLink, FolderOpen, Globe, Plus } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import { api, type BrowserStatus, type LibraryBuiltinMCPResidual, type LibraryTargetInfo } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { NumberField } from "../../ui/NumberField";
import type { BrowserUninstallState } from "./BrowserMcpModals";
import { DetectedAgentBadges } from "./DiscoveredMcpSection";
import {
  defaultBrowserUninstallState,
  getBrowserIdleMinPresets,
  getBrowserMaxTabsPresets,
  tildePath,
  type LibraryNotice,
} from "./helpers";

interface BuiltinBrowserDetailProps {
  browserStatus: BrowserStatus;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>;
  idleMinDraft: string;
  setIdleMinDraft: Dispatch<SetStateAction<string>>;
  maxTabsDraft: string;
  setMaxTabsDraft: Dispatch<SetStateAction<string>>;
  handleOpenBrowserGuide: () => Promise<void>;
}

function BuiltinBrowserPolicyFields({
  idleMinDraft,
  setIdleMinDraft,
  maxTabsDraft,
  setMaxTabsDraft,
  busy,
  onSavePolicy,
}: {
  idleMinDraft: string;
  setIdleMinDraft: Dispatch<SetStateAction<string>>;
  maxTabsDraft: string;
  setMaxTabsDraft: Dispatch<SetStateAction<string>>;
  busy: boolean;
  onSavePolicy: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="lib-browser-cfg">
      <div className="lib-browser-cfg-item">
        <span>{L("空闲自动关闭", "Idle auto-close")}</span>
        <NumberField
          value={Math.max(0, Number(idleMinDraft) || 0)}
          min={0}
          max={60}
          step={5}
          unit={L("分钟", "min")}
          sentinel={{ value: 0, label: L("不关闭", "Never") }}
          variant="recessed"
          size="sm"
          popTitle={L("空闲自动关闭", "Idle auto-close")}
          rangeHint={L("0 = 不关闭", "0 = never")}
          presets={getBrowserIdleMinPresets(L)}
          slider={{ min: 5, max: 60, step: 5 }}
          disabled={busy}
          ariaLabel={L("空闲自动关闭分钟数", "Idle auto-close minutes")}
          onChange={(next: number) => setIdleMinDraft(String(next))}
        />
      </div>
      <div className="lib-browser-cfg-item">
        <span>{L("单会话上限", "Max tabs/session")}</span>
        <NumberField
          value={Math.max(0, Number(maxTabsDraft) || 0)}
          min={0}
          max={50}
          step={1}
          unit={L("页", "tabs")}
          variant="recessed"
          size="sm"
          popTitle={L("单会话标签页上限", "Max tabs per session")}
          rangeHint={L("1 – 50 页", "1 – 50 tabs")}
          presets={getBrowserMaxTabsPresets(L)}
          slider={{ min: 1, max: 30, step: 1 }}
          disabled={busy}
          ariaLabel={L("单会话标签页上限", "Max tabs per session")}
          onChange={(next: number) => setMaxTabsDraft(String(next))}
        />
      </div>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={onSavePolicy}>
        {L("保存回收策略", "Save policy")}
      </button>
    </div>
  );
}

function BuiltinBrowserDetail({
  browserStatus,
  busy,
  setBusy,
  setNotice,
  setBrowserStatus,
  idleMinDraft,
  setIdleMinDraft,
  maxTabsDraft,
  setMaxTabsDraft,
  handleOpenBrowserGuide,
}: BuiltinBrowserDetailProps) {
  const { L } = useI18n();
  const handleSavePolicy = async () => {
    setBusy(true);
    try {
      const mins = Math.max(0, Number(idleMinDraft) || 0);
      const cap = Math.max(0, Number(maxTabsDraft) || 0);
      const st = await api.updateBrowserConfig({
        idleTimeoutSec: mins * 60,
        maxTabsPerSession: cap,
      });
      setBrowserStatus(st);
      setNotice({ kind: "ok", text: L("已更新浏览器自动回收策略", "Updated browser tab cleanup policy") });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
      <div className="lib-detail-row-head">
        <div className="lib-aside">
          {L("扩展目录：", "Extension dir: ")}
          <span className="lib-mono">{tildePath(browserStatus.extensionDir)}</span>
          {" · "}ID: <span className="lib-mono">{browserStatus.extensionId}</span>
        </div>
        <div className="lib-detail-acts">
          <button
            type="button"
            className="btn ghost btn-sm"
            disabled={busy}
            onClick={() => void handleOpenBrowserGuide()}
          >
            <FolderOpen size={12} />
            <span>
              {L(
                `安装 / 打开 ${browserStatus.detectedBrowsers?.[0]?.name || "浏览器"}`,
                `Install / open ${browserStatus.detectedBrowsers?.[0]?.name || "Browser"}`,
              )}
            </span>
          </button>
        </div>
      </div>
      <BuiltinBrowserPolicyFields
        idleMinDraft={idleMinDraft}
        setIdleMinDraft={setIdleMinDraft}
        maxTabsDraft={maxTabsDraft}
        setMaxTabsDraft={setMaxTabsDraft}
        busy={busy}
        onSavePolicy={() => void handleSavePolicy()}
      />
    </div>
  );
}

interface BuiltinBrowserActionsProps {
  hasBrowserMCP: boolean;
  connected: boolean;
  managedCount: number;
  busy: boolean;
  onCleanTabs: () => void;
  onOpenGuide: () => void;
  onUninstall: () => void;
  onAdd: () => void;
  hasResidual?: boolean;
  onCleanupResidual?: () => void;
}

function BuiltinBrowserActions({
  hasBrowserMCP,
  connected,
  managedCount,
  busy,
  onCleanTabs,
  onOpenGuide,
  onUninstall,
  onAdd,
  hasResidual,
  onCleanupResidual,
}: BuiltinBrowserActionsProps) {
  const { L } = useI18n();
  return (
    <div className="lib-browser-acts" onClick={(e) => e.stopPropagation()}>
      {managedCount > 0 && (
        <button type="button" className="btn danger-ghost btn-sm" disabled={busy} onClick={onCleanTabs}>
          {L("清空标签", "Close tabs")}
        </button>
      )}
      {hasBrowserMCP ? (
        <>
          {!connected && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={onOpenGuide}>
              <ExternalLink size={12} />
              <span>{L("安装引导", "Setup guide")}</span>
            </button>
          )}
          <button type="button" className="btn danger-ghost btn-sm" disabled={busy} onClick={onUninstall}>
            {L("卸载", "Uninstall")}
          </button>
        </>
      ) : (
        <>
          {hasResidual && onCleanupResidual && (
            <button type="button" className="btn danger-ghost btn-sm" disabled={busy} onClick={onCleanupResidual}>
              {L("清理", "Clean up")}
            </button>
          )}
          <button type="button" className="btn primary btn-sm" disabled={busy} onClick={onAdd}>
            <Plus size={13} />
            <span>{L("添加", "Add")}</span>
          </button>
        </>
      )}
    </div>
  );
}

function BuiltinBrowserSummary({
  hasBrowserMCP,
  connected,
  managedCount,
  browserStatus,
  residual,
}: {
  hasBrowserMCP: boolean;
  connected: boolean;
  managedCount: number;
  browserStatus: BrowserStatus | null;
  residual?: LibraryBuiltinMCPResidual;
}) {
  const { L } = useI18n();
  const idleMins = Math.round((browserStatus?.config?.idleTimeoutSec ?? 180) / 60);
  const maxTabs = browserStatus?.config?.maxTabsPerSession ?? 6;
  const connectedLabel = connected
    ? L(
        `已连接 ${(browserStatus?.browsers ?? []).map((b) => b.browser).join(" / ")}`,
        `Connected ${(browserStatus?.browsers ?? []).map((b) => b.browser).join(" / ")}`,
      )
    : L("等待扩展连接", "Waiting for extension");

  return (
    <div className="lib-who">
      <div className="lib-name-line">
        <span className="lib-name">Clowder Browser</span>
        {hasBrowserMCP ? (
          <span className={`lib-tag${connected ? " is-green" : " is-warn"}`}>{connectedLabel}</span>
        ) : connected ? (
          <span className="lib-tag is-green">{L("扩展已连接", "Extension connected")}</span>
        ) : (
          <span className="lib-tag">{L("内置", "Built-in")}</span>
        )}
        {!hasBrowserMCP && residual && (
          <span className="lib-tag is-blue">{L("检测到已有配置", "Existing config detected")}</span>
        )}
        {!hasBrowserMCP && residual?.stalePath && (
          <span className="lib-tag is-warn">{L("原安装路径已失效", "Previous path missing")}</span>
        )}
        {managedCount > 0 && (
          <span className="lib-tag">{L(`托管 ${managedCount} 页`, `${managedCount} managed tab(s)`)}</span>
        )}
      </div>
      <div className="lib-sub">
        {L("复用日常浏览器登录态 · ", "Reuse your browser sessions · ")}
        {idleMins > 0
          ? L(`空闲 ${idleMins} 分钟自动关闭`, `Auto-close after ${idleMins}m idle`)
          : L("已关闭空闲回收", "Idle auto-close off")}
        {maxTabs > 0 ? L(` · 单会话上限 ${maxTabs} 页`, ` · Max ${maxTabs} tabs/session`) : ""}
      </div>
    </div>
  );
}

export interface BuiltinBrowserRowProps {
  hasBrowserMCP: boolean;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  browserStatus: BrowserStatus | null;
  setBrowserStatus: Dispatch<SetStateAction<BrowserStatus | null>>;
  browserOpen: boolean;
  setBrowserOpen: Dispatch<SetStateAction<boolean>>;
  idleMinDraft: string;
  setIdleMinDraft: Dispatch<SetStateAction<string>>;
  maxTabsDraft: string;
  setMaxTabsDraft: Dispatch<SetStateAction<string>>;
  setBrowserUninstallModal: Dispatch<SetStateAction<BrowserUninstallState | null>>;
  handleAddBuiltInBrowser: () => Promise<void>;
  handleOpenBrowserGuide: () => Promise<void>;
  residual?: LibraryBuiltinMCPResidual;
  targetById?: Map<string, LibraryTargetInfo>;
  failedAgents?: Set<string>;
  onCleanupResidual?: () => void;
}

export function BuiltinBrowserRow({
  hasBrowserMCP,
  busy,
  setBusy,
  setNotice,
  browserStatus,
  setBrowserStatus,
  browserOpen,
  setBrowserOpen,
  idleMinDraft,
  setIdleMinDraft,
  maxTabsDraft,
  setMaxTabsDraft,
  setBrowserUninstallModal,
  handleAddBuiltInBrowser,
  handleOpenBrowserGuide,
  residual,
  targetById,
  failedAgents,
  onCleanupResidual,
}: BuiltinBrowserRowProps) {
  const { L } = useI18n();
  const connected = Boolean(browserStatus?.connected);
  const managedCount = browserStatus?.managedCount ?? 0;

  const handleCleanTabs = async () => {
    setBusy(true);
    try {
      const res = await api.cleanBrowserTabs();
      setBrowserStatus(res.status);
      setNotice({
        kind: "ok",
        text: L(`已关闭 ${res.closed} 个 Agent 标签页`, `Closed ${res.closed} agent tab(s)`),
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lib-group-item">
      <div
        id="lib-built-in-browser"
        className={`lib-row is-clickable${browserOpen ? " is-open" : ""}`}
        onClick={() => setBrowserOpen((v) => !v)}
      >
        <span className="lib-glyph lib-browser-glyph">
          <Globe size={14} />
          <span className={`lib-browser-dot${connected ? " is-on" : ""}`} />
        </span>
        <BuiltinBrowserSummary
          hasBrowserMCP={hasBrowserMCP}
          connected={connected}
          managedCount={managedCount}
          browserStatus={browserStatus}
          residual={residual}
        />
        <BuiltinBrowserActions
          hasBrowserMCP={hasBrowserMCP}
          connected={connected}
          managedCount={managedCount}
          busy={busy}
          onCleanTabs={() => void handleCleanTabs()}
          onOpenGuide={() => void handleOpenBrowserGuide()}
          onUninstall={() => setBrowserUninstallModal(defaultBrowserUninstallState(connected))}
          onAdd={() => void handleAddBuiltInBrowser()}
          hasResidual={Boolean(residual)}
          onCleanupResidual={onCleanupResidual}
        />
        <span className="lib-chev"><ChevronRight size={13} /></span>
      </div>
      {!hasBrowserMCP && residual && targetById && (
        <div className="lib-residual-foot">
          <DetectedAgentBadges
            agentIds={residual.agents}
            targetById={targetById}
            failedAgents={failedAgents}
          />
        </div>
      )}

      {browserOpen && browserStatus && (
        <BuiltinBrowserDetail
          browserStatus={browserStatus}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          setBrowserStatus={setBrowserStatus}
          idleMinDraft={idleMinDraft}
          setIdleMinDraft={setIdleMinDraft}
          maxTabsDraft={maxTabsDraft}
          setMaxTabsDraft={setMaxTabsDraft}
          handleOpenBrowserGuide={handleOpenBrowserGuide}
        />
      )}
    </div>
  );
}
