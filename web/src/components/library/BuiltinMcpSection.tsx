import {
  ArrowUpRight,
  Brain,
  ChevronRight,
  ExternalLink,
  FolderOpen,
  Globe,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import {
  api,
  type BrowserStatus,
  type LibraryMCPServer,
  type LibraryTargetInfo,
  type LibraryViewData,
  type WebSearchConfig,
  type WebSearchStatus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { NumberField } from "../NumberField";
import { resolveWebSearchSources } from "../WebSearchConfigModal";
import type { BrowserUninstallState } from "./BrowserMcpModals";
import {
  getBrowserIdleMinPresets,
  getBrowserMaxTabsPresets,
  tildePath,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

interface BuiltinMcpSectionProps {
  data: LibraryViewData;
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
  webSearchStatus: WebSearchStatus | null;
  webSearchDraft: WebSearchConfig;
  setWebSearchOpen: Dispatch<SetStateAction<boolean>>;
  handleEnableBuiltInWebSearch: () => Promise<void>;
  handleUninstallBuiltInWebSearch: () => Promise<void>;
  memoryServer: LibraryMCPServer | undefined;
  memoryDot: ReactNode;
  memoryTags: ReactNode;
  memoryHint: (where: "library" | "builtin") => ReactNode;
  toggleBuiltInMemory: (enable: boolean) => Promise<void>;
  artifacts: LibraryMCPServer | undefined;
  artifactDot: ReactNode;
  artifactStatus: string;
  syncIssue: { error: string } | undefined;
  magpieActive: boolean | undefined;
  hasCLI: boolean;
  assigned: LibraryTargetInfo[];
  runMutation: RunLibraryMutation;
  toggleArtifacts: (enabled: boolean) => Promise<unknown>;
  locateMagpie: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

export function BuiltinMcpSection({
  data,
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
  webSearchStatus,
  webSearchDraft,
  setWebSearchOpen,
  handleEnableBuiltInWebSearch,
  handleUninstallBuiltInWebSearch,
  memoryServer,
  memoryDot,
  memoryTags,
  memoryHint,
  toggleBuiltInMemory,
  artifacts,
  artifactDot,
  artifactStatus,
  syncIssue,
  magpieActive,
  hasCLI,
  assigned,
  runMutation,
  toggleArtifacts,
  locateMagpie,
  onOpenMemory,
  onOpenWorks,
  onOpenCLITools,
}: BuiltinMcpSectionProps) {
  const { L } = useI18n();
  return (
    <>
  {/* Built-in Clowder MCP Section (Install / Guide / Configure / Uninstall) */}
  <div className="lib-group-head">
    <span className="lib-group-label">{L("猫咖内置 MCP", "Built-in Clowder MCP")}</span>
    <span className="lib-group-right">{L("随猫咖自带 · 一键添加、引导安装与完整卸载", "Bundled with Clowder · one-click install, setup & removal")}</span>
  </div>
  {(() => {
    const hasBrowserMCP = data.mcp.some((m) => m.name === "clowder-browser");
    const hasWebSearchMCP = data.mcp.some((m) => m.name === "clowder-web-search");
    const connected = Boolean(browserStatus?.connected);
    const managedCount = browserStatus?.managedCount ?? 0;
    const idleMins = Math.round((browserStatus?.config?.idleTimeoutSec ?? 180) / 60);
    const maxTabs = browserStatus?.config?.maxTabsPerSession ?? 6;
    const connectedLabel = connected
      ? L(
          `已连接 ${(browserStatus?.browsers ?? []).map((b) => b.browser).join(" / ")}`,
          `Connected ${(browserStatus?.browsers ?? []).map((b) => b.browser).join(" / ")}`,
        )
      : L("等待扩展连接", "Waiting for extension");
    const wsReady = Boolean(webSearchStatus?.ready);
    const wsActive = webSearchStatus?.activeBackend || L("免 Key", "Keyless");
    return (
      <div className="lib-card">
        <div className="lib-group-item">
          <div id="lib-built-in-browser"
            className={`lib-row is-clickable${browserOpen ? " is-open" : ""}`}
            onClick={() => setBrowserOpen((v) => !v)}
          >
            <span className="lib-glyph lib-browser-glyph">
              <Globe size={14} />
              <span className={`lib-browser-dot${connected ? " is-on" : ""}`} />
            </span>
            <div className="lib-who">
              <div className="lib-name-line">
                <span className="lib-name">Clowder Browser</span>
                {hasBrowserMCP ? (
                  <span className={`lib-tag${connected ? " is-green" : " is-warn"}`}>
                    {connectedLabel}
                  </span>
                ) : connected ? (
                  <span className="lib-tag is-green">{L("扩展已连接", "Extension connected")}</span>
                ) : (
                  <span className="lib-tag">{L("内置", "Built-in")}</span>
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

            <div
              className="lib-browser-acts"
              onClick={(e) => e.stopPropagation()}
            >
              {managedCount > 0 && (
                <button
                  type="button"
                  className="btn danger-ghost btn-sm"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      const res = await api.cleanBrowserTabs();
                      setBrowserStatus(res.status);
                      setNotice({
                        kind: "ok",
                        text: L(`已关闭 ${res.closed} 个 Agent 标签页`, `Closed ${res.closed} agent tab(s)`),
                      });
                    } catch (e) {
                      setNotice({
                        kind: "err",
                        text: e instanceof Error ? e.message : String(e),
                      });
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {L("清空标签", "Close tabs")}
                </button>
              )}
              {hasBrowserMCP ? (
                <>
                  {!connected && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy}
                      onClick={() => void handleOpenBrowserGuide()}
                    >
                      <ExternalLink size={12} />
                      <span>{L("安装引导", "Setup guide")}</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn danger-ghost btn-sm"
                    disabled={busy}
                    onClick={() =>
                      setBrowserUninstallModal({
                        removeFolder: true,
                        openChrome: connected,
                      })
                    }
                  >
                    {L("卸载", "Uninstall")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleAddBuiltInBrowser()}
                >
                  <Plus size={13} />
                  <span>{L("添加", "Add")}</span>
                </button>
              )}
            </div>
            <span className="lib-chev">
              <ChevronRight size={13} />
            </span>
          </div>

          {browserOpen && browserStatus && (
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
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={async () => {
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
                      setNotice({
                        kind: "err",
                        text: e instanceof Error ? e.message : String(e),
                      });
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  {L("保存回收策略", "Save policy")}
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Built-in #2: Clowder Web Search (Clean 1-row entry -> Master-Detail modal) */}
        {(() => {
          const wsSources = resolveWebSearchSources(webSearchDraft, webSearchStatus);
          const wsEnabled = wsSources.filter((s) => s.enabled);
          const wsChainText =
            wsEnabled.length > 0
              ? L(
                  `降级链：${wsEnabled.map((s) => s.name).join(" → ")}`,
                  `Fallback chain: ${wsEnabled.map((s) => s.name).join(" → ")}`,
                )
              : L("暂无启用的搜索引擎，点击右侧配置搜索源", "No search engines enabled; click Configure on the right");
          return (
            <div className="lib-group-item">
              <div
                className="lib-row is-clickable"
                onClick={() => setWebSearchOpen(true)}
              >
                <span className="lib-glyph lib-browser-glyph">
                  <Search size={14} />
                  <span
                    className={`lib-browser-dot${wsReady ? " is-on" : ""}`}
                  />
                </span>
                <div className="lib-who">
                  <div className="lib-name-line">
                    <span className="lib-name">Clowder Web Search</span>
                    {wsReady ? (
                      <span className="lib-tag is-green">
                        {L(`主源 · ${wsActive}`, `Primary · ${wsActive}`)}
                      </span>
                    ) : (
                      <span className="lib-tag is-warn">{L("未启用引擎", "No active engine")}</span>
                    )}
                    <span className="lib-tag">
                      {L(`${wsEnabled.length} / ${wsSources.length} 启用`, `${wsEnabled.length} / ${wsSources.length} enabled`)}
                    </span>
                  </div>
                  <div className="lib-sub">{wsChainText}</div>
                </div>

                <div
                  className="lib-browser-acts"
                  onClick={(e) => e.stopPropagation()}
                >
                  {hasWebSearchMCP ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setWebSearchOpen(true)}
                      >
                        {L("配置搜索源", "Configure")}
                      </button>
                      <button
                        type="button"
                        className="btn danger-ghost btn-sm"
                        disabled={busy}
                        onClick={() => void handleUninstallBuiltInWebSearch()}
                      >
                        {L("卸载", "Uninstall")}
                      </button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn ghost btn-sm"
                        onClick={() => setWebSearchOpen(true)}
                      >
                        {L("配置", "Configure")}
                      </button>
                      <button
                        type="button"
                        className="btn primary btn-sm"
                        disabled={busy}
                        onClick={() => void handleEnableBuiltInWebSearch()}
                      >
                        <Plus size={13} />
                        <span>{L("添加", "Add")}</span>
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          );
        })()}

        {/* Built-in #3: Clowder Memory (built into Clowder, optional external CLI sync) */}
        {(() => {
          const synced = Boolean(memoryServer);
          const openMemory = () => onOpenMemory?.();
          return (
            <div className="lib-group-item">
              <div className="lib-row is-clickable lib-memory" onClick={openMemory}>
                <span className="lib-glyph lib-browser-glyph"><Brain size={14} />
                  {memoryDot}</span>
                <div className="lib-who">
                  <div className="lib-name-line"><span className="lib-name">Clowder Memory</span>
                    <span className="lib-tag">{L("内置", "Built-in")}</span>
                    {memoryTags}</div>
                  <div className="lib-sub">{L("主猫日常默认注入固定主题。长尾记忆按需检索，平时不占上下文。本机 CLI 默认可用，添加 MCP 后可供外部 CLI 共享。", "Daily slots load by default. Long-tail memories only use context when retrieved. Local CLI access is built in. Add MCP for external CLIs.")}</div>
                </div>
                <div className="lib-browser-acts" onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}>
                  <button type="button" className="btn btn-sm" onClick={openMemory}>
                    {L("管理", "Manage")}
                  </button>
                  {synced ? (
                    <button type="button" className="btn danger-ghost btn-sm"
                      disabled={busy} onClick={() => void toggleBuiltInMemory(false)}>
                      {L("卸载", "Uninstall")}</button>
                  ) : (
                    <button type="button" className="btn primary btn-sm" disabled={busy}
                      onClick={() => void toggleBuiltInMemory(true)}>
                      <Plus size={13} /><span>{L("添加", "Add")}</span></button>)}
                </div>
              </div>{memoryHint("builtin")}</div>);
        })()}
        <div className="lib-group-item">
          <div className="lib-row is-clickable lib-artifacts" role="button" tabIndex={0}
            aria-label={L("管理作品库", "Manage works")}
            onClick={(e) => { if (!(e.target as Element).closest("button")) onOpenWorks(); }}
            onKeyDown={(e) => {
              if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                e.preventDefault(); onOpenWorks();
              }
            }}>
            <span className="lib-glyph lib-browser-glyph"><FolderOpen size={14} />{artifactDot}</span>
            <div className="lib-who">
              <div className="lib-name-line">
                <span className="lib-name">Clowder Artifacts</span>
                <span className="lib-tag">{L("内置", "Built-in")}</span>
                <span className="lib-tag is-green">{L("本机可用", "Available locally")}</span>
                {artifactStatus && <span className={syncIssue && !artifacts?.disabled ? "lib-tag is-warn" : "lib-tag"}>{artifactStatus}</span>}
              </div>
              <div className="lib-sub">{artifacts
                ? L("本机作品库和 CLI 仍可用。卸载只撤回外部配置，保留所有作品。", "Local works and CLI remain available. Uninstalling removes only external configuration.")
                : L("本机作品库和 CLI 默认可用。添加后，外部 CLI 可发布、列出、读取、打开和删除作品。", "Local works and CLI are built in. Add MCP to publish, list, read, open and delete works from external CLIs.")}</div>
              {artifacts?.disabled ? <button type="button" className="btn ghost btn-sm" disabled={busy}
                onClick={() => void runMutation(() => api.toggleLibraryMCP("clowder-artifacts", true))}>{L("重新启用", "Resume")}</button>
                : syncIssue && <div className="lib-sub">{syncIssue.error} <button type="button" className="btn ghost btn-sm" disabled={busy}
                  onClick={() => void runMutation(() => api.syncLibrary())}>{L("重试同步", "Retry sync")}</button></div>}
              {!hasCLI && <div className="lib-sub">{L("暂无可用 CLI", "No CLI available")}</div>}
              {magpieActive && <div className="lib-sub">{L("Magpie Artifacts 已启用，作品可能发往 Magpie。", "Magpie Artifacts is enabled and may receive works.")}
                <button type="button" className="btn ghost btn-sm" onClick={locateMagpie}>{L("定位 magpie-artifacts", "Locate magpie-artifacts")}</button></div>}
            </div>
            <div className="lib-browser-acts">
              <button type="button" className="btn btn-sm" onClick={onOpenWorks}>{L("管理", "Manage")}</button>
              {(!hasCLI || (artifacts && artifacts.agents?.length > 0 && !assigned.length)) && <button type="button" className="btn btn-sm" onClick={onOpenCLITools}>{L("前往 CLI 工具", "Go to CLI tools")}</button>}
              {artifacts ? <button type="button" className="btn danger-ghost btn-sm" disabled={busy}
                onClick={() => void toggleArtifacts(false)}>{L("卸载", "Uninstall")}</button>
                : hasCLI && <button type="button" className="btn primary btn-sm" disabled={busy}
                  onClick={() => void toggleArtifacts(true)}><Plus size={13} />{L("添加", "Add")}</button>}
            </div>
          </div>
        </div>
      </div>
    );
  })()}
    </>
  );
}
