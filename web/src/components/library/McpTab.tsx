import { RefreshSpinner } from "../../ui/WorkingIndicator";
import {
  ArrowUpRight,
  Brain,
  FolderOpen,
  Globe,
  Layers,
  Pencil,
  Plus,
  Search,
  Terminal,
  Trash2,
} from "lucide-react";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import {
  api,
  type Agent,
  type BrowserStatus,
  type LibraryDiscoveredMCP,
  type LibraryDiscoveredMCPGroup,
  type LibraryMCPServer,
  type LibraryTargetInfo,
  type LibraryViewData,
  type WebSearchStatus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips, groupTwinTargets } from "./LibraryAgentIcons";
import { WebSearchConfigModal } from "./WebSearchConfigModal";
import { BrowserMcpModals, type BrowserUninstallState } from "./BrowserMcpModals";
import { BuiltinMcpSection } from "./BuiltinMcpSection";
import { McpFormModal, type McpFormTarget } from "./McpFormModal";
import { McpRouterCard } from "./McpRouterCard";
import { DiscoveredMcpSection, McpVariantDiffPanel } from "./DiscoveredMcpSection";
import { collectFailedMcpAgents } from "./mcpDedupHelpers";
import { McpRouterSubpage } from "./McpRouterSubpage";
import {
  defaultBrowserUninstallState,
  resolveBrowserConnState,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";
import {
  useArtifactsMcpState,
  useBrowserMcpState,
  useMemoryMcpState,
  useWebSearchMcpState,
} from "./useMcpBuiltins";

interface McpTabProps {
  data: LibraryViewData;
  agents: Agent[];
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData, resetDrafts?: boolean) => void;
  runMutation: RunLibraryMutation;
  onOpenMemorySettings: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

interface McpServerTagsProps {
  srv: LibraryMCPServer;
  routerEnabled: boolean;
  routeMode: "router" | "direct";
  toolInfo?: { toolCount: number; status?: string; lastError?: string };
  isBuiltInMemory: boolean;
  isBuiltInBrowser: boolean;
  isBuiltInSearch: boolean;
  isArtifacts: boolean;
  hasLocalDiff?: boolean;
  memoryTags: ReactNode;
  browserStatus: BrowserStatus | null;
  webSearchStatus: WebSearchStatus | null;
  artifactStatus: string;
}

function McpServerTags({
  srv, routerEnabled, routeMode, toolInfo, isBuiltInMemory, isBuiltInBrowser,
  isBuiltInSearch, isArtifacts, hasLocalDiff, memoryTags, browserStatus, webSearchStatus, artifactStatus,
}: McpServerTagsProps) {
  const { L } = useI18n();
  return (
    <div className="lib-name-line">
      <span className="lib-name is-mono-name" title={srv.name}>{srv.name}</span>
      <span className="lib-tag">{srv.transport}</span>
      {routerEnabled && routeMode === "router" && toolInfo && toolInfo.toolCount > 0 && (
        <span className="lib-tag">{L(`${toolInfo.toolCount} 工具`, `${toolInfo.toolCount} tools`)}</span>
      )}
      {routerEnabled && routeMode === "router" && toolInfo?.status === "error" && (
        <span className="lib-tag is-warn" title={toolInfo.lastError || L("探测失败", "Probe failed")}>
          {L("目录探测失败", "Probe failed")}
        </span>
      )}
      {isBuiltInMemory && memoryTags}
      {isBuiltInBrowser && browserStatus && (() => {
        const { embeddedConnected, extensionConnected, extensionNames } = resolveBrowserConnState(browserStatus);
        const extText = extensionNames.join(" / ") || "Chrome / Edge";
        if (embeddedConnected && extensionConnected) {
          return (
            <>
              <span className="lib-tag is-green">{L("内置浏览器", "Built-in browser")}</span>
              <span className="lib-tag is-green">{L(`外置扩展 · ${extText}`, `Extension · ${extText}`)}</span>
            </>
          );
        }
        if (embeddedConnected) {
          return <span className="lib-tag is-green">{L("已连接 · 内置浏览器", "Connected · Built-in")}</span>;
        }
        if (extensionConnected) {
          return <span className="lib-tag is-green">{L(`已连接 ${extText}`, `Connected ${extText}`)}</span>;
        }
        return <span className="lib-tag is-warn">{L("等待扩展连接", "Waiting for extension")}</span>;
      })()}
      {isBuiltInSearch && webSearchStatus && (
        <span className={`lib-tag${webSearchStatus.ready ? " is-green" : " is-warn"}`}>
          {webSearchStatus.ready
            ? L(`免 Key · ${webSearchStatus.activeBackend}`, `Keyless · ${webSearchStatus.activeBackend}`)
            : L("无可用引擎", "No active engine")}
        </span>
      )}
      {isArtifacts && artifactStatus && <span className="lib-tag">{artifactStatus}</span>}
      {hasLocalDiff && (
        <span className="lib-tag is-warn">{L("其他端配置有差异", "Local config differs")}</span>
      )}
      {srv.local && !isArtifacts && !isBuiltInBrowser && !isBuiltInSearch && !isBuiltInMemory && (
        <span className="lib-tag">{L("仅本机", "Local only")}</span>
      )}
    </div>
  );
}

interface McpServerRowActionsProps {
  srv: LibraryMCPServer;
  isBuiltInBrowser: boolean;
  isBuiltInMemory: boolean;
  isBuiltInSearch: boolean;
  isArtifacts: boolean;
  manage?: () => void;
  routerEnabled: boolean;
  routeMode: "router" | "direct";
  busy: boolean;
  onEdit: (srv: LibraryMCPServer) => void;
  onDelete: () => void;
  onSetMemoryGuide: (where: "library" | undefined) => void;
  runMutation: RunLibraryMutation;
}

function McpServerRowActions({
  srv, isBuiltInBrowser, isBuiltInMemory, isBuiltInSearch, isArtifacts,
  manage, routerEnabled, routeMode, busy, onEdit, onDelete, onSetMemoryGuide, runMutation,
}: McpServerRowActionsProps) {
  const { L } = useI18n();
  const deleteTitle = isBuiltInBrowser
    ? L("卸载 Clowder Browser", "Uninstall Clowder Browser")
    : isArtifacts
      ? L("卸载 Clowder Artifacts", "Uninstall Clowder Artifacts")
      : isBuiltInMemory
        ? L("卸载 Clowder Memory", "Uninstall Clowder Memory")
        : isBuiltInSearch
          ? L("卸载 Clowder Web Search", "Uninstall Clowder Web Search")
          : L("删除并从已分配 Agent 撤回", "Delete and remove from assigned agents");

  return (
    <div className="lib-row-end">
      <div className={isBuiltInMemory ? "lib-rowacts is-visible" : "lib-rowacts"}>
        {manage ? (
          <button type="button" className="btn btn-sm" onClick={manage}>{L("管理", "Manage")}</button>
        ) : (
          <button
            type="button"
            className="lib-icon-btn"
            title={L("编辑", "Edit")}
            aria-label={L(`编辑 ${srv.name}`, `Edit ${srv.name}`)}
            onClick={() => onEdit(srv)}
          >
            <Pencil size={13} />
          </button>
        )}
        <button
          type="button"
          className="lib-icon-btn is-danger"
          title={deleteTitle}
          aria-label={
            isArtifacts
              ? L("卸载 Clowder Artifacts", "Uninstall Clowder Artifacts")
              : isBuiltInMemory
                ? L("卸载 Clowder Memory", "Uninstall Clowder Memory")
                : L(`删除 ${srv.name}`, `Delete ${srv.name}`)
          }
          disabled={busy}
          onClick={onDelete}
        >
          <Trash2 size={13} />
        </button>
      </div>

      {routerEnabled && !srv.disabled && (
        <button
          type="button"
          disabled={busy}
          className={`lib-route-pill${routeMode === "router" ? " is-router" : " is-direct"}`}
          title={
            routeMode === "router"
              ? L("已收进聚合路由 · 点击改为直连暴露", "Routed via MCP Router · Click to switch to Direct")
              : L("直连写入各端配置 · 点击收进聚合路由", "Written directly to agents · Click to fold into Router")
          }
          onClick={() =>
            void runMutation(() =>
              api.setLibraryMCPRouteMode(srv.name, routeMode === "router" ? "direct" : "router"),
            )
          }
        >
          {routeMode === "router" ? <Layers size={12} /> : <ArrowUpRight size={12} />}
          <span>{routeMode === "router" ? L("进路由", "Routed") : L("直连", "Direct")}</span>
        </button>
      )}

      <button
        type="button"
        role="switch"
        aria-checked={!srv.disabled}
        aria-label={L(`开关 ${srv.name}`, `Toggle ${srv.name}`)}
        className={`lib-switch${!srv.disabled ? " is-on" : ""}`}
        disabled={busy}
        onClick={async () => {
          const res = await runMutation(() => api.toggleLibraryMCP(srv.name, Boolean(srv.disabled)));
          if (res && isBuiltInMemory) onSetMemoryGuide(srv.disabled ? "library" : undefined);
        }}
      />
    </div>
  );
}

interface McpServerRowProps {
  srv: LibraryMCPServer;
  artifacts: LibraryMCPServer | undefined;
  routerEnabled: boolean;
  routeMode: "router" | "direct";
  toolInfo?: { toolCount: number; status?: string; lastError?: string };
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  browserStatus: BrowserStatus | null;
  webSearchStatus: WebSearchStatus | null;
  memoryDot: ReactNode;
  memoryTags: ReactNode;
  memoryHint: (where: "library" | "builtin") => ReactNode;
  artifactDot: ReactNode;
  artifactStatus: string;
  onManageBrowser: () => void;
  onManageSearch: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onEdit: (srv: LibraryMCPServer) => void;
  onUninstallBrowser: (opts: BrowserUninstallState) => void;
  onToggleArtifacts: (enabled: boolean) => Promise<unknown>;
  onToggleBuiltInMemory: (enable: boolean) => Promise<void>;
  onUninstallWebSearch: () => Promise<void>;
  onSetMemoryGuide: (where: "library" | undefined) => void;
  runMutation: RunLibraryMutation;
  localDiff?: LibraryDiscoveredMCPGroup;
  problems?: LibraryViewData["problems"];
  libraryDir: string;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
}

function McpServerRow({
  srv, artifacts, routerEnabled, routeMode, toolInfo, mcpTargets, busy,
  browserStatus, webSearchStatus, memoryDot, memoryTags, memoryHint,
  artifactDot, artifactStatus, onManageBrowser, onManageSearch, onOpenMemory,
  onOpenWorks, onEdit, onUninstallBrowser, onToggleArtifacts,
  onToggleBuiltInMemory, onUninstallWebSearch, onSetMemoryGuide, runMutation,
  localDiff, problems, libraryDir, setBusy, setNotice, applyView,
}: McpServerRowProps) {
  const { L } = useI18n();
  const [diffOpen, setDiffOpen] = useState(false);
  const targetById = useMemo(() => new Map(mcpTargets.map((t) => [t.id, t])), [mcpTargets]);
  const failedAgents = useMemo(
    () =>
      collectFailedMcpAgents(
        problems,
        mcpTargets,
        srv.name,
        srv.allAgents ? undefined : srv.agents,
      ),
    [problems, mcpTargets, srv.name, srv.allAgents, srv.agents],
  );
  const backupRoot = `${libraryDir.replace(/[\\/]+$/, "")}/backups/`;
  const isRemote = srv.transport === "http" || srv.transport === "sse";
  const isBuiltInBrowser = srv.name === "clowder-browser";
  const isArtifacts = srv === artifacts;
  const isBuiltInMemory = srv.name === "clowder-memory";
  const isBuiltInSearch = srv.name === "clowder-web-search";
  const manage = isBuiltInBrowser
    ? onManageBrowser
    : isBuiltInSearch
      ? onManageSearch
      : isBuiltInMemory
        ? onOpenMemory
        : isArtifacts
          ? onOpenWorks
          : undefined;
  const note =
    srv.note ||
    (isBuiltInMemory && L("本机记忆可按需读写，自动摘要需单独设置。", "Local memory is available on demand. Set up auto summary separately."));
  const summary = isRemote ? srv.url : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");

  const browserConn = resolveBrowserConnState(browserStatus);
  const handleDelete = () => {
    if (isBuiltInBrowser) {
      onUninstallBrowser(defaultBrowserUninstallState(browserConn.extensionConnected));
      return;
    }
    if (isArtifacts) { void onToggleArtifacts(false); return; }
    if (isBuiltInMemory) { void onToggleBuiltInMemory(false); return; }
    if (isBuiltInSearch) { void onUninstallWebSearch(); return; }
    void runMutation(() => api.deleteLibraryMCP(srv.name), L(`已删除 MCP「${srv.name}」`, `Deleted MCP "${srv.name}"`));
  };

  return (
    <div
      id={srv.name === "magpie-artifacts" ? "lib-magpie-artifacts" : undefined}
      onClick={manage ? (e) => {
        if (!(e.target as Element).closest("button, a, input, label, .lib-row-foot")) manage();
      } : undefined}
      className={`lib-row is-stacked lib-mcp-row${isBuiltInMemory ? " lib-memory-server" : ""}${manage ? " is-clickable" : ""}${srv.disabled ? " is-off" : ""}`}
    >
      <div className="lib-row-main">
        <span className={`lib-glyph${isBuiltInBrowser || isBuiltInSearch || isBuiltInMemory || isArtifacts ? " lib-browser-glyph" : ""}`}>
          {isArtifacts ? <><FolderOpen size={14} />{artifactDot}</>
            : isBuiltInMemory ? <Brain size={14} />
              : isBuiltInSearch ? <Search size={14} />
                : isBuiltInBrowser || isRemote ? <Globe size={14} />
                  : <Terminal size={14} />}
          {isBuiltInMemory && memoryDot}
          {isBuiltInBrowser && <span className={`lib-browser-dot${browserStatus?.connected ? " is-on" : ""}`} />}
          {isBuiltInSearch && <span className={`lib-browser-dot${webSearchStatus?.ready ? " is-on" : ""}`} />}
        </span>
        <div className="lib-who">
          <McpServerTags
            srv={srv} routerEnabled={routerEnabled} routeMode={routeMode} toolInfo={toolInfo}
            isBuiltInMemory={isBuiltInMemory} isBuiltInBrowser={isBuiltInBrowser}
            isBuiltInSearch={isBuiltInSearch} isArtifacts={isArtifacts}
            hasLocalDiff={Boolean(localDiff)}
            memoryTags={memoryTags} browserStatus={browserStatus}
            webSearchStatus={webSearchStatus} artifactStatus={artifactStatus}
          />
          <div className="lib-sub is-mono" title={summary}>{summary}</div>
          {note && <div className="lib-sub" title={note}>{note}</div>}
        </div>
        <McpServerRowActions
          srv={srv} isBuiltInBrowser={isBuiltInBrowser} isBuiltInMemory={isBuiltInMemory}
          isBuiltInSearch={isBuiltInSearch} isArtifacts={isArtifacts} manage={manage}
          routerEnabled={routerEnabled} routeMode={routeMode} busy={busy}
          onEdit={onEdit} onDelete={handleDelete} onSetMemoryGuide={onSetMemoryGuide}
          runMutation={runMutation}
        />
      </div>

      {isBuiltInMemory && memoryHint("library")}
      {srv.disabled ? (
        <div className="lib-row-foot">{L("已停用", "Disabled")}</div>
      ) : (
        <div className="lib-row-foot">
          <AgentHandChips
            targets={mcpTargets}
            selected={srv.agents}
            allAgents={Boolean(srv.allAgents)}
            disabled={busy}
            failedAgents={failedAgents}
            onChange={(next, all) =>
              void runMutation(() => api.setLibraryMCPAgents(srv.name, next, all))
            }
          />
          {failedAgents.size > 0 && (
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy}
              onClick={() => void runMutation(() => api.syncLibrary())}
            >
              {L("重试同步", "Retry sync")}
            </button>
          )}
          {localDiff && (
            <button
              type="button"
              className="btn ghost btn-sm"
              onClick={() => setDiffOpen((v) => !v)}
            >
              <span>{diffOpen ? L("收起差异", "Hide diff") : L("查看差异", "View diff")}</span>
            </button>
          )}
        </div>
      )}
      {localDiff && diffOpen && (
        <McpVariantDiffPanel
          group={localDiff}
          targetById={targetById}
          backupRoot={backupRoot}
          busy={busy}
          setBusy={setBusy}
          setNotice={setNotice}
          applyView={applyView}
          onDone={() => setDiffOpen(false)}
        />
      )}
    </div>
  );
}

interface McpLibraryServersSectionProps {
  data: LibraryViewData;
  routerEnabled: boolean;
  routerRefreshing: boolean;
  serverTools: NonNullable<LibraryViewData["mcpRouter"]>["serverTools"];
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct";
  browser: ReturnType<typeof useBrowserMcpState>;
  webSearch: ReturnType<typeof useWebSearchMcpState>;
  memory: ReturnType<typeof useMemoryMcpState>;
  art: ReturnType<typeof useArtifactsMcpState>;
  onRefreshCatalog: () => void;
  onAddNew: () => void;
  onEdit: (srv: LibraryMCPServer) => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  runMutation: RunLibraryMutation;
  setBusy: (b: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
}

function McpLibraryServersSection({
  data, routerEnabled, routerRefreshing, serverTools, mcpTargets, busy,
  effectiveRouteMode, browser, webSearch, memory, art,
  onRefreshCatalog, onAddNew, onEdit, onOpenMemory, onOpenWorks, runMutation,
  setBusy, setNotice, applyView,
}: McpLibraryServersSectionProps) {
  const { L } = useI18n();
  const libDiffByName = useMemo(() => {
    const map = new Map<string, LibraryDiscoveredMCPGroup>();
    for (const g of data.discoveredMcpGroups ?? []) {
      if (g.inLibrary) map.set(g.name, g);
    }
    return map;
  }, [data.discoveredMcpGroups]);
  return (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("库内服务器", "Library Servers")}</span>
        {routerEnabled && (
          <span className="lib-group-note">
            {L("点击行尾标签可一键切换「进路由 / 直连」", "Click a row pill to switch between Router and Direct")}
          </span>
        )}
        <span className="lib-group-right">
          {routerEnabled && (
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy || routerRefreshing}
              title={L("重新探测已收进路由的服务工具目录", "Re-probe tool catalog for routed servers")}
              onClick={onRefreshCatalog}
            >
              <RefreshSpinner active={routerRefreshing} size={12} />
              <span>{routerRefreshing ? L("刷新中…", "Refreshing…") : L("刷新目录", "Refresh catalog")}</span>
            </button>
          )}
          <button type="button" className="btn btn-sm" onClick={onAddNew}>
            <Plus size={13} />
            <span>{L("添加 MCP", "Add MCP")}</span>
          </button>
        </span>
      </div>

      {data.mcp.length === 0 ? (
        <div className="lib-empty">
          <b>{L("还没有 MCP 服务器", "No MCP servers yet")}</b>
          <p>{L("点击右上角「添加 MCP」，或从下方「猫咖内置 MCP」一键启用。", "Click \"Add MCP\" above, or enable a built-in Clowder MCP below.")}</p>
        </div>
      ) : (
        <div className="lib-card">
          {data.mcp.map((srv) => (
            <McpServerRow
              key={srv.name}
              srv={srv}
              artifacts={art.artifacts}
              routerEnabled={routerEnabled}
              routeMode={effectiveRouteMode(srv)}
              toolInfo={serverTools?.[srv.name]}
              mcpTargets={mcpTargets}
              busy={busy}
              browserStatus={browser.browserStatus}
              webSearchStatus={webSearch.webSearchStatus}
              memoryDot={memory.memoryDot}
              memoryTags={memory.memoryTags}
              memoryHint={memory.memoryHint}
              artifactDot={art.artifactDot}
              artifactStatus={art.artifactStatus}
              onManageBrowser={() => {
                browser.setBrowserOpen(true);
                document.getElementById("lib-built-in-browser")?.scrollIntoView({ block: "start" });
              }}
              onManageSearch={() => webSearch.setWebSearchOpen(true)}
              onOpenMemory={onOpenMemory}
              onOpenWorks={onOpenWorks}
              onEdit={onEdit}
              onUninstallBrowser={browser.setBrowserUninstallModal}
              onToggleArtifacts={art.toggleArtifacts}
              onToggleBuiltInMemory={memory.toggleBuiltInMemory}
              onUninstallWebSearch={webSearch.handleUninstallBuiltInWebSearch}
              onSetMemoryGuide={memory.setMemoryGuide}
              runMutation={runMutation}
              localDiff={libDiffByName.get(srv.name)}
              problems={data.problems}
              libraryDir={data.dir}
              setBusy={setBusy}
              setNotice={setNotice}
              applyView={applyView}
            />
          ))}
        </div>
      )}
    </>
  );
}

interface McpTabModalsProps {
  data: LibraryViewData;
  mcpTargets: LibraryTargetInfo[];
  mcpFormTarget: McpFormTarget | null;
  setMcpFormTarget: (t: McpFormTarget | null) => void;
  busy: boolean;
  setNotice: (notice: LibraryNotice | null) => void;
  runMutation: RunLibraryMutation;
  browser: ReturnType<typeof useBrowserMcpState>;
  webSearch: ReturnType<typeof useWebSearchMcpState>;
}

function McpTabModals({
  data, mcpTargets, mcpFormTarget, setMcpFormTarget, busy, setNotice, runMutation, browser, webSearch,
}: McpTabModalsProps) {
  return (
    <>
      <McpFormModal
        target={mcpFormTarget}
        data={data}
        mcpTargets={mcpTargets}
        busy={busy}
        onClose={() => setMcpFormTarget(null)}
        runMutation={runMutation}
      />
      <BrowserMcpModals
        browserGuideOpen={browser.browserGuideOpen}
        setBrowserGuideOpen={browser.setBrowserGuideOpen}
        browserStatus={browser.browserStatus}
        setBrowserStatus={browser.setBrowserStatus}
        browserOpenResult={browser.browserOpenResult}
        setBrowserOpenResult={browser.setBrowserOpenResult}
        selectedBrowserId={browser.selectedBrowserId}
        setSelectedBrowserId={browser.setSelectedBrowserId}
        guideCopiedKey={browser.guideCopiedKey}
        copyGuideText={browser.copyGuideText}
        browserUninstallModal={browser.browserUninstallModal}
        setBrowserUninstallModal={browser.setBrowserUninstallModal}
        handleConfirmUninstallBrowser={browser.handleConfirmUninstallBrowser}
        setNotice={setNotice}
        busy={busy}
      />
      <WebSearchConfigModal
        open={webSearch.webSearchOpen}
        status={webSearch.webSearchStatus}
        config={webSearch.webSearchDraft}
        saving={webSearch.webSearchSaving}
        onSaveConfig={webSearch.handleSaveWebSearchConfig}
        onClose={() => webSearch.setWebSearchOpen(false)}
      />
    </>
  );
}

function computeMcpRouterSummary(
  data: LibraryViewData,
  mcpTargetGroups: ReturnType<typeof groupTwinTargets>,
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct",
) {
  const routerView = data.mcpRouter;
  const routerEnabled = Boolean(routerView?.enabled);
  const routerAgents = routerView?.agents ?? {};
  const nativeLazy = routerView?.nativeLazy ?? {};
  const serverTools = routerView?.serverTools ?? {};
  const activeServers = data.mcp.filter((m) => !m.disabled);
  const routedServers = activeServers.filter((m) => effectiveRouteMode(m) === "router");
  const directServers = activeServers.filter((m) => effectiveRouteMode(m) === "direct");
  const cachedRoutedTools = routedServers.reduce((sum, m) => sum + (serverTools[m.name]?.toolCount ?? 0), 0);
  const onDemandGroupCount = mcpTargetGroups.filter(
    (g) => (routerAgents[g.primary.id] ?? "ondemand") === "ondemand",
  ).length;
  return {
    routerEnabled,
    routerAgents,
    nativeLazy,
    serverTools,
    activeServers,
    routedServers,
    directServers,
    cachedRoutedTools,
    onDemandGroupCount,
  };
}

interface McpTabMainContentProps {
  data: LibraryViewData;
  busy: boolean;
  setBusy: (v: boolean) => void;
  setNotice: (n: LibraryNotice | null) => void;
  routerRefreshing: boolean;
  summary: ReturnType<typeof computeMcpRouterSummary>;
  mcpTargets: LibraryViewData["targets"];
  mcpTargetGroups: ReturnType<typeof groupTwinTargets>;
  effectiveRouteMode: (srv: LibraryMCPServer) => "router" | "direct";
  browser: ReturnType<typeof useBrowserMcpState>;
  webSearch: ReturnType<typeof useWebSearchMcpState>;
  memory: ReturnType<typeof useMemoryMcpState>;
  art: ReturnType<typeof useArtifactsMcpState>;
  onOpenRouterSubpage: () => void;
  onCloseRouterSubpage: () => void;
  onRefreshCatalog: () => void;
  onOpenNewMCPForm: (prefill?: LibraryDiscoveredMCP) => void;
  onOpenEditMCPForm: (server: LibraryMCPServer) => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
  applyView: (v: LibraryViewData, resetDrafts?: boolean) => void;
  runMutation: RunLibraryMutation;
}

function McpTabMainContent({
  data, busy, setBusy, setNotice, routerRefreshing, summary,
  mcpTargets, mcpTargetGroups, effectiveRouteMode,
  browser, webSearch, memory, art,
  onOpenRouterSubpage, onCloseRouterSubpage, onRefreshCatalog,
  onOpenNewMCPForm, onOpenEditMCPForm,
  onOpenMemory, onOpenWorks, onOpenCLITools, applyView, runMutation,
}: McpTabMainContentProps) {
  const { L } = useI18n();
  return (
    <>
      <p className="lib-intro">
        {L(
          "添加一次，按各 Agent 原生格式安全写回（Claude JSON / Codex TOML / DSH YAML Patch 等），绝不覆盖自有配置。",
          "Add once — safely synced in each agent's native format (Claude JSON, Codex TOML, DSH YAML Patch, etc.) without overwriting your own entries.",
        )}
      </p>

      <McpRouterCard
        routerEnabled={summary.routerEnabled} routedServers={summary.routedServers}
        directServers={summary.directServers} cachedRoutedTools={summary.cachedRoutedTools}
        onDemandGroupCount={summary.onDemandGroupCount} mcpTargetGroups={mcpTargetGroups}
        routerAgents={summary.routerAgents} nativeLazy={summary.nativeLazy}
        busy={busy} onOpenSubpage={onOpenRouterSubpage}
        onCloseSubpage={onCloseRouterSubpage} runMutation={runMutation}
      />

      <McpLibraryServersSection
        data={data} routerEnabled={summary.routerEnabled} routerRefreshing={routerRefreshing}
        serverTools={summary.serverTools} mcpTargets={mcpTargets} busy={busy}
        effectiveRouteMode={effectiveRouteMode} browser={browser} webSearch={webSearch}
        memory={memory} art={art} onRefreshCatalog={onRefreshCatalog}
        onAddNew={() => onOpenNewMCPForm()} onEdit={onOpenEditMCPForm}
        onOpenMemory={onOpenMemory} onOpenWorks={onOpenWorks} runMutation={runMutation}
        setBusy={setBusy} setNotice={setNotice} applyView={applyView}
      />

      <DiscoveredMcpSection
        groups={data.discoveredMcpGroups ?? []}
        targets={data.targets}
        libraryDir={data.dir}
        busy={busy}
        setBusy={setBusy}
        setNotice={setNotice}
        applyView={applyView}
      />

      <BuiltinMcpSection
        data={data} busy={busy} setBusy={setBusy} setNotice={setNotice}
        applyView={applyView}
        browserStatus={browser.browserStatus} setBrowserStatus={browser.setBrowserStatus}
        browserOpen={browser.browserOpen} setBrowserOpen={browser.setBrowserOpen}
        idleMinDraft={browser.idleMinDraft} setIdleMinDraft={browser.setIdleMinDraft}
        maxTabsDraft={browser.maxTabsDraft} setMaxTabsDraft={browser.setMaxTabsDraft}
        setBrowserUninstallModal={browser.setBrowserUninstallModal}
        handleAddBuiltInBrowser={browser.handleAddBuiltInBrowser}
        handleOpenBrowserGuide={browser.handleOpenBrowserGuide}
        webSearchStatus={webSearch.webSearchStatus} webSearchDraft={webSearch.webSearchDraft}
        setWebSearchOpen={webSearch.setWebSearchOpen}
        handleEnableBuiltInWebSearch={webSearch.handleEnableBuiltInWebSearch}
        handleUninstallBuiltInWebSearch={webSearch.handleUninstallBuiltInWebSearch}
        memoryServer={memory.memoryServer} memoryDot={memory.memoryDot}
        memoryTags={memory.memoryTags} memoryHint={memory.memoryHint}
        toggleBuiltInMemory={memory.toggleBuiltInMemory}
        artifacts={art.artifacts} artifactDot={art.artifactDot}
        artifactStatus={art.artifactStatus} syncIssue={art.syncIssue}
        magpieActive={art.magpieActive} hasCLI={art.hasCLI} assigned={art.assigned}
        runMutation={runMutation} toggleArtifacts={art.toggleArtifacts}
        locateMagpie={art.locateMagpie} onOpenMemory={onOpenMemory}
        onOpenWorks={onOpenWorks} onOpenCLITools={onOpenCLITools}
      />
    </>
  );
}

export function McpTab({
  data, agents, busy, setBusy, setNotice, applyView, runMutation,
  onOpenMemorySettings, onOpenMemory, onOpenWorks, onOpenCLITools,
}: McpTabProps) {
  const { L } = useI18n();
  const [routerSubpage, setRouterSubpage] = useState(false);
  const [routerRefreshing, setRouterRefreshing] = useState(false);
  const [mcpFormTarget, setMcpFormTarget] = useState<McpFormTarget | null>(null);

  const mcpTargets = useMemo(() => data.targets.filter((t) => t.canMcp), [data]);
  const mcpTargetGroups = useMemo(() => groupTwinTargets(mcpTargets), [mcpTargets]);

  const browser = useBrowserMcpState({ setBusy, setNotice, applyView });
  const webSearch = useWebSearchMcpState({ setBusy, setNotice, applyView });
  const memory = useMemoryMcpState({ data, agents, mcpTargets, busy, runMutation, onOpenMemorySettings });
  const art = useArtifactsMcpState(data, mcpTargets, runMutation);

  const effectiveRouteMode = useCallback((srv: LibraryMCPServer): "router" | "direct" => {
    if (srv.routeMode === "direct") return "direct";
    if (srv.routeMode === "router") return "router";
    return srv.name === "clowder-browser" ? "direct" : "router";
  }, []);

  const handleRefreshRouterCatalog = useCallback(async () => {
    setRouterRefreshing(true);
    setNotice(null);
    try {
      const res = await api.refreshLibraryMCPRouter();
      applyView(res.view, false);
      setNotice({ kind: "ok", text: L("已刷新聚合路由工具目录", "Refreshed MCP router tool catalog") });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setRouterRefreshing(false);
    }
  }, [applyView, L, setNotice]);

  const openNewMCPForm = (prefill?: LibraryDiscoveredMCP) => setMcpFormTarget({ mode: "new", prefill });
  const openEditMCPForm = (server: LibraryMCPServer) => setMcpFormTarget({ mode: "edit", server });
  const summary = computeMcpRouterSummary(data, mcpTargetGroups, effectiveRouteMode);

  return (
    <>
      {routerSubpage && summary.routerEnabled ? (
        <McpRouterSubpage
          data={data} mcpTargetGroups={mcpTargetGroups} activeServers={summary.activeServers}
          effectiveRouteMode={effectiveRouteMode} busy={busy}
          onBack={() => setRouterSubpage(false)} runMutation={runMutation}
        />
      ) : (
        <McpTabMainContent
          data={data} busy={busy} setBusy={setBusy} setNotice={setNotice}
          routerRefreshing={routerRefreshing} summary={summary}
          mcpTargets={mcpTargets} mcpTargetGroups={mcpTargetGroups}
          effectiveRouteMode={effectiveRouteMode}
          browser={browser} webSearch={webSearch} memory={memory} art={art}
          onOpenRouterSubpage={() => setRouterSubpage(true)}
          onCloseRouterSubpage={() => setRouterSubpage(false)}
          onRefreshCatalog={() => void handleRefreshRouterCatalog()}
          onOpenNewMCPForm={openNewMCPForm} onOpenEditMCPForm={openEditMCPForm}
          onOpenMemory={onOpenMemory} onOpenWorks={onOpenWorks}
          onOpenCLITools={onOpenCLITools} applyView={applyView} runMutation={runMutation}
        />
      )}

      <McpTabModals
        data={data} mcpTargets={mcpTargets} mcpFormTarget={mcpFormTarget}
        setMcpFormTarget={setMcpFormTarget} busy={busy} setNotice={setNotice}
        runMutation={runMutation} browser={browser} webSearch={webSearch}
      />
    </>
  );
}
