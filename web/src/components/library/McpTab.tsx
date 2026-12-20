import { RefreshSpinner } from "../WorkingIndicator";
import {
  ArrowUpRight,
  Brain,
  ChevronRight,
  FolderOpen,
  Globe,
  Layers,
  Pencil,
  Plug,
  Plus,
  Router,
  Search,
  Terminal,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type Agent,
  type BrowserOpenResult,
  type BrowserStatus,
  type LibraryDiscoveredMCP,
  type LibraryMCPServer,
  type LibraryViewData,
  type MemoryConfig,
  type WebSearchConfig,
  type WebSearchStatus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { AgentAvatar, AVATAR_SIZE } from "../AgentAvatar";
import { AgentBrandIcon, AgentHandChips, groupTwinTargets } from "../LibraryAgentIcons";
import { errorText, memorySummary } from "../memoryViewUtils";
import { WebSearchConfigModal } from "../WebSearchConfigModal";
import { BrowserMcpModals, type BrowserUninstallState } from "./BrowserMcpModals";
import { BuiltinMcpSection } from "./BuiltinMcpSection";
import { McpFormModal, type McpFormTarget } from "./McpFormModal";
import { McpRouterSubpage } from "./McpRouterSubpage";
import {
  detectClientBrowserHint,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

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

export function McpTab({
  data,
  agents,
  busy,
  setBusy,
  setNotice,
  applyView,
  runMutation,
  onOpenMemorySettings,
  onOpenMemory,
  onOpenWorks,
  onOpenCLITools,
}: McpTabProps) {
  const { L } = useI18n();
  const cachedBrowserStatus = getCached<BrowserStatus>(VIEW_CACHE_KEYS.browserStatus) ?? null;
  const cachedWebSearchStatus = getCached<WebSearchStatus>(VIEW_CACHE_KEYS.webSearchStatus) ?? null;

  const [routerSubpage, setRouterSubpage] = useState(false);
  const [routerRefreshing, setRouterRefreshing] = useState(false);
  const [mcpFormTarget, setMcpFormTarget] = useState<McpFormTarget | null>(null);

  const [browserStatus, setBrowserStatus] = useState<BrowserStatus | null>(cachedBrowserStatus);
  const [memoryConfig, setMemoryConfig] = useState<MemoryConfig>();
  const [memoryError, setMemoryError] = useState("");
  const [memoryRetry, setMemoryRetry] = useState(0);
  const [memoryGuide, setMemoryGuide] = useState<"builtin" | "library">();
  const [browserOpen, setBrowserOpen] = useState(false);
  const [idleMinDraft, setIdleMinDraft] = useState(() =>
    String(Math.round((cachedBrowserStatus?.config?.idleTimeoutSec ?? 180) / 60)),
  );
  const [maxTabsDraft, setMaxTabsDraft] = useState(() =>
    String(cachedBrowserStatus?.config?.maxTabsPerSession ?? 6),
  );
  const [browserGuideOpen, setBrowserGuideOpen] = useState(false);
  const [browserOpenResult, setBrowserOpenResult] = useState<BrowserOpenResult | null>(null);
  const [selectedBrowserId, setSelectedBrowserId] = useState("");
  const [guideCopiedKey, setGuideCopiedKey] = useState<"url" | "dir" | null>(null);
  const [browserUninstallModal, setBrowserUninstallModal] = useState<BrowserUninstallState | null>(null);

  const [webSearchStatus, setWebSearchStatus] = useState<WebSearchStatus | null>(cachedWebSearchStatus);
  const [webSearchOpen, setWebSearchOpen] = useState(false);
  const [webSearchDraft, setWebSearchDraft] = useState<WebSearchConfig>(() =>
    cachedWebSearchStatus?.config
      ? {
          defaultCount: cachedWebSearchStatus.config.defaultCount || 5,
          codexEnabled: cachedWebSearchStatus.config.codexEnabled,
          contextDevEnabled: cachedWebSearchStatus.config.contextDevEnabled,
          youFreeEnabled: cachedWebSearchStatus.config.youFreeEnabled,
          apis: cachedWebSearchStatus.config.apis ?? [],
          order: cachedWebSearchStatus.config.order,
        }
      : {
          defaultCount: 5,
          codexEnabled: true,
          contextDevEnabled: true,
          youFreeEnabled: true,
          apis: [],
          order: ["codex", "context", "you"],
        },
  );
  const [webSearchSaving, setWebSearchSaving] = useState(false);

  const refreshBrowserStatus = useCallback(async (syncDrafts = false) => {
    try {
      const st = await fetchCached(VIEW_CACHE_KEYS.browserStatus, () => api.getBrowserStatus());
      setBrowserStatus(st);
      if (syncDrafts) {
        setIdleMinDraft(String(Math.round((st.config?.idleTimeoutSec ?? 180) / 60)));
        setMaxTabsDraft(String(st.config?.maxTabsPerSession ?? 6));
      }
    } catch {
      // ignore transient status poll error
    }
  }, []);

  const refreshWebSearchStatus = useCallback(async (syncDraft = false) => {
    try {
      const st = await fetchCached(VIEW_CACHE_KEYS.webSearchStatus, () => api.getWebSearchStatus());
      setWebSearchStatus(st);
      if (syncDraft && st.config) {
        setWebSearchDraft({
          defaultCount: st.config.defaultCount || 5,
          codexEnabled: st.config.codexEnabled,
          contextDevEnabled: st.config.contextDevEnabled,
          youFreeEnabled: st.config.youFreeEnabled,
          apis: st.config.apis ?? [],
          order: st.config.order,
        });
      }
    } catch {
      // ignore transient status poll error
    }
  }, []);

  useEffect(() => {
    if (browserStatus) setCached(VIEW_CACHE_KEYS.browserStatus, browserStatus);
  }, [browserStatus]);

  useEffect(() => {
    if (webSearchStatus) setCached(VIEW_CACHE_KEYS.webSearchStatus, webSearchStatus);
  }, [webSearchStatus]);

  useEffect(() => {
    void refreshBrowserStatus(!browserStatus);
    void refreshWebSearchStatus(!webSearchStatus);
    const intervalMs = browserGuideOpen ? 1500 : 5000;
    const id = window.setInterval(() => void refreshBrowserStatus(false), intervalMs);
    return () => window.clearInterval(id);
  }, [browserGuideOpen, refreshBrowserStatus, refreshWebSearchStatus]);

  useEffect(() => {
    let active = true;
    setMemoryError("");
    setMemoryConfig(undefined);
    void api.getMemoryStatus().then(
      (res) => { if (active) setMemoryConfig(res.config); },
      (err) => { if (active) setMemoryError(errorText(err)); },
    );
    return () => { active = false; };
  }, [memoryRetry]);

  const handleEnableBuiltInWebSearch = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.enableWebSearchMCP();
      applyView(res.view);
      setWebSearchStatus(res.status);
      setNotice({
        kind: "ok",
        text: L(
          `已启用 Clowder Web Search（主源：${res.status.activeBackend || "免 Key"}）并同步配置`,
          `Enabled Clowder Web Search (primary: ${res.status.activeBackend || "Keyless"}) and synced its configuration`,
        ),
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleUninstallBuiltInWebSearch = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.uninstallWebSearchMCP(false);
      applyView(res.view);
      setWebSearchStatus(res.status);
      setWebSearchOpen(false);
      setNotice({
        kind: "ok",
        text: L(
          "已卸载 Clowder Web Search 并从所有 Agent 配置撤回",
          "Uninstalled Clowder Web Search and removed it from all agents",
        ),
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveWebSearchConfig = async (next: WebSearchConfig) => {
    const prev = webSearchDraft;
    setWebSearchDraft(next);
    setWebSearchSaving(true);
    try {
      const st = await api.updateWebSearchConfig(next);
      setWebSearchStatus(st);
      if (st.config) {
        setWebSearchDraft({
          defaultCount: st.config.defaultCount || 5,
          codexEnabled: st.config.codexEnabled,
          contextDevEnabled: st.config.contextDevEnabled,
          youFreeEnabled: st.config.youFreeEnabled,
          apis: st.config.apis ?? [],
          order: st.config.order,
        });
      }
    } catch (e) {
      setWebSearchDraft(prev);
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setWebSearchSaving(false);
    }
  };

  const copyGuideText = useCallback(async (text: string, key: "url" | "dir") => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API may be unavailable in non-secure contexts; backend pbcopy/clip handles fallback
    }
    setGuideCopiedKey(key);
    window.setTimeout(() => {
      setGuideCopiedKey((curr) => (curr === key ? null : curr));
    }, 1800);
  }, []);

  const handleAddBuiltInBrowser = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.enableBrowserMCP(true, {
        browserId: selectedBrowserId || undefined,
        browserHint: detectClientBrowserHint(),
      });
      applyView(res.view);
      setBrowserStatus(res.status);
      setBrowserOpenResult(res.openResult ?? null);
      if (res.openResult?.browserId) {
        setSelectedBrowserId(res.openResult.browserId);
      } else if (!selectedBrowserId && res.status.detectedBrowsers?.[0]?.id) {
        setSelectedBrowserId(res.status.detectedBrowsers[0].id);
      }
      if (res.status.connected) {
        setNotice({
          kind: "ok",
          text: L("已启用 Clowder Browser 并同步配置", "Enabled Clowder Browser and synced its configuration"),
        });
      } else {
        setBrowserGuideOpen(true);
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenBrowserGuide = async () => {
    setBrowserGuideOpen(true);
    try {
      const res = await api.openBrowserChrome({
        revealFolder: true,
        activateOnFallback: false,
        browserId: selectedBrowserId || undefined,
        browserHint: detectClientBrowserHint(),
      });
      setBrowserStatus(res.status);
      setBrowserOpenResult(res.openResult ?? null);
      if (res.openResult?.browserId) {
        setSelectedBrowserId(res.openResult.browserId);
      } else if (!selectedBrowserId && res.status.detectedBrowsers?.[0]?.id) {
        setSelectedBrowserId(res.status.detectedBrowsers[0].id);
      }
    } catch {
      // Guide modal still gives manual URL, copy button and folder reveal
    }
  };

  const handleConfirmUninstallBrowser = async () => {
    if (!browserUninstallModal) return;
    const opts = browserUninstallModal;
    setBrowserUninstallModal(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.uninstallBrowserMCP({
        ...opts,
        browserId: selectedBrowserId || undefined,
        browserHint: detectClientBrowserHint(),
      });
      applyView(res.view);
      setBrowserStatus(res.status);
      setBrowserOpen(false);
      setBrowserGuideOpen(false);
      const parts = [
        L("已卸载 Clowder Browser 并从各 Agent 撤回", "Uninstalled Clowder Browser and removed from all agents"),
      ];
      if (res.closedTabs > 0) parts.push(L(`关闭了 ${res.closedTabs} 个托管标签`, `closed ${res.closedTabs} managed tab(s)`));
      if (res.folderRemoved) parts.push(L("删除了本地扩展目录", "deleted local extension folder"));
      setNotice({ kind: "ok", text: parts.join(L("，", ", ")) });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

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

  const mcpTargets = useMemo(() => data.targets.filter((t) => t.canMcp), [data]);
  const mcpTargetGroups = useMemo(() => groupTwinTargets(mcpTargets), [mcpTargets]);

  const memoryServer = data.mcp.find((m) => m.name === "clowder-memory");
  const summaryStatus = memorySummary(memoryConfig, agents);
  const memoryIssue = data.problems?.find((p) =>
    p.kind === "mcp" &&
    mcpTargets.some((t) =>
      (memoryServer?.allAgents || memoryServer?.agents.includes(t.id)) &&
      !memoryServer.pausedAgents?.includes(t.id) &&
      (p.scope === t.id || p.item === t.mcpPath),
    ),
  );
  const memoryDot = (
    <span
      className={`lib-browser-dot${
        memoryError || memoryIssue || summaryStatus.state === "unavailable"
          ? " is-warn"
          : memoryConfig && !memoryServer?.disabled
            ? " is-on"
            : ""
      }`}
    />
  );
  const memoryTags = (
    <>
      <span className="lib-tag">
        {memoryConfig && L("本机可用 · ", "Local · ")}
        {memoryIssue
          ? L("部分同步失败", "Sync incomplete")
          : !memoryServer
            ? L("外部未添加", "Not added")
            : memoryServer.disabled
              ? L("外部已停用", "External sharing off")
              : L("外部已同步", "Synced externally")}
      </span>
      <span className="lib-tag lib-memory-tag">
        {summaryStatus.agent && <AgentAvatar agent={summaryStatus.agent} size={AVATAR_SIZE.chip} />}
        {memoryError ? L("记忆状态异常", "Status unavailable") : summaryStatus.label}
      </span>
    </>
  );
  const memoryHint = (where: "library" | "builtin") => {
    if ((memoryGuide ?? (memoryServer ? "library" : "builtin")) !== where) return null;
    const issue = memoryIssue?.error || memoryError;
    if (!issue && (!memoryGuide || memoryServer?.disabled || !memoryServer || !memoryConfig || summaryStatus.agent)) {
      return null;
    }
    return (
      <div className="lib-memory-hint" role="status">
        <span>
          {issue ||
            (summaryStatus.state === "unavailable"
              ? summaryStatus.label
              : L("自动摘要尚未开启，猫猫不会自动从对话中提炼记忆。", "Auto summary is off. Conversations won’t be summarized."))}
        </span>
        {issue ? (
          <button
            className="btn btn-sm"
            disabled={busy}
            onClick={() => (memoryIssue ? void runMutation(() => api.syncLibrary()) : setMemoryRetry((n) => n + 1))}
          >
            {L("重试", "Retry")}
          </button>
        ) : (
          <button className="btn btn-sm" onClick={onOpenMemorySettings}>
            {L("设置自动摘要", "Set up auto summary")}
          </button>
        )}
      </div>
    );
  };
  const toggleBuiltInMemory = async (enable: boolean) => {
    const res = await runMutation(
      () => api.setMemoryMCP(enable),
      enable
        ? L("已添加 Clowder Memory", "Added Clowder Memory")
        : L("已卸载外部 MCP，本机记忆仍可用", "External MCP removed. Local memory remains available."),
    );
    if (res) setMemoryGuide(enable ? "builtin" : undefined);
  };

  const artifacts = data.mcp.find((m) => m.name === "clowder-artifacts");
  const hasCLI = mcpTargets.some((t) => t.installed);
  const magpieActive = data.mcp.some((m) => m.name === "magpie-artifacts" && !m.disabled);
  const assigned = mcpTargets.filter((t) => t.installed && (artifacts?.allAgents || artifacts?.agents?.includes(t.id)));
  const syncIssue =
    data.problems?.find((p) => p.kind === "mcp" && assigned.some((t) => t.id === p.scope || t.mcpPath === p.item)) ??
    (assigned.some((t) => !t.appliedMcp?.includes("clowder-artifacts"))
      ? { error: L("部分 CLI 尚未同步", "Some CLIs have not synced yet") }
      : undefined);
  const artifactStatus = artifacts?.disabled
    ? L("已暂停", "Paused")
    : syncIssue
      ? L("部分同步失败", "Sync incomplete")
      : artifacts && !artifacts.allAgents && !artifacts.agents?.length
        ? L("未分配", "Unassigned")
        : assigned.length
          ? L("外部已同步", "Synced externally")
          : artifacts
            ? L("已分配的 CLI 不可用", "Assigned CLIs unavailable")
            : "";
  const artifactDot = (
    <span
      className={`lib-browser-dot${
        artifacts?.disabled || !hasCLI || (artifacts && !assigned.length) ? "" : syncIssue ? " is-warn" : " is-on"
      }`}
    />
  );
  const toggleArtifacts = (enabled: boolean) =>
    runMutation(
      () => api.setArtifactsMCP(enabled),
      enabled
        ? L("已添加 Clowder Artifacts", "Added Clowder Artifacts")
        : L("已卸载外部 MCP，作品全部保留", "External MCP removed. All works kept."),
    );
  const locateMagpie = () => {
    const row = document.getElementById("lib-magpie-artifacts");
    row?.scrollIntoView({ block: "center" });
    row?.querySelector<HTMLButtonElement>('[role="switch"]')?.focus({ preventScroll: true });
    row?.animate([{ background: "var(--blue-tint)" }, { background: "transparent" }], 1800);
  };

  const openNewMCPForm = (prefill?: LibraryDiscoveredMCP) => setMcpFormTarget({ mode: "new", prefill });
  const openEditMCPForm = (server: LibraryMCPServer) => setMcpFormTarget({ mode: "edit", server });

  const routerView = data.mcpRouter;
  const routerEnabled = Boolean(routerView?.enabled);
  const routerAgents = routerView?.agents ?? {};
  const nativeLazy = routerView?.nativeLazy ?? {};
  const serverTools = routerView?.serverTools ?? {};
  const activeServers = data.mcp.filter((m) => !m.disabled);
  const routedServers = activeServers.filter((m) => effectiveRouteMode(m) === "router");
  const directServers = activeServers.filter((m) => effectiveRouteMode(m) === "direct");
  const cachedRoutedTools = routedServers.reduce((sum, m) => sum + (serverTools[m.name]?.toolCount ?? 0), 0);
  const onDemandGroupCount = mcpTargetGroups.filter((g) => (routerAgents[g.primary.id] ?? "ondemand") === "ondemand").length;

  return (
    <>
      {routerSubpage && routerEnabled ? (
        <McpRouterSubpage
          data={data}
          mcpTargetGroups={mcpTargetGroups}
          activeServers={activeServers}
          effectiveRouteMode={effectiveRouteMode}
          busy={busy}
          onBack={() => setRouterSubpage(false)}
          runMutation={runMutation}
        />
      ) : (
        <>
  <p className="lib-intro">
    {L(
      "添加一次，按各 Agent 原生格式安全写回（Claude JSON / Codex TOML / DSH YAML Patch 等），绝不覆盖自有配置。",
      "Add once — safely synced in each agent's native format (Claude JSON, Codex TOML, DSH YAML Patch, etc.) without overwriting your own entries.",
    )}
  </p>

  {/* MCP Router top compact card (Plan A) */}
  <div className="lib-card">
    <div className="lib-router-row">
      <span className={`lib-glyph${routerEnabled ? " is-router-on" : ""}`}>
        <Router size={14} />
      </span>
      <div className="lib-who">
        <div className="lib-name-line">
          <span className="lib-name">{L("MCP 聚合路由", "MCP Router")}</span>
          {routerEnabled ? (
            <span className="lib-tag is-green">
              {cachedRoutedTools > 0
                ? L(
                    `已收拢 ${routedServers.length} 服务 · ${cachedRoutedTools} 工具`,
                    `${routedServers.length} routed · ${cachedRoutedTools} tools`,
                  )
                : L(
                    `已收拢 ${routedServers.length} 服务`,
                    `${routedServers.length} routed`,
                  )}
            </span>
          ) : (
            <span className="lib-tag">{L("已关闭 · 全员直连", "Off · All direct")}</span>
          )}
        </div>
        <div className="lib-sub">
          {routerEnabled
            ? L(
                `共享进程池按需拉起；${onDemandGroupCount} 个端按需检索（find_tools），${directServers.length} 个服务保持直连`,
                `Shared process pool on demand; ${onDemandGroupCount} agent(s) search via find_tools, ${directServers.length} server(s) kept direct`,
              )
            : L(
                "开启后将多个 MCP 收进单入口并支持按需检索，避免无懒加载端上下文膨胀",
                "Collapse multiple MCP servers behind one router with on-demand tool search to save context",
              )}
        </div>
      </div>
      <div className="lib-row-end">
        {routerEnabled && (
          <>
            <div
              className="lib-router-dots"
              title={L("点亮图标为走聚合路由的端，灰显为全部直连", "Lit icons use MCP Router; dimmed icons stay direct")}
            >
              {mcpTargetGroups.map((g) => {
                const agMode = routerAgents[g.primary.id] ?? (nativeLazy[g.primary.id] ? "passthrough" : "ondemand");
                return (
                  <span
                    key={g.key}
                    className={`lib-router-dot${agMode === "direct" ? " is-direct" : ""}`}
                    title={`${g.label}: ${agMode}`}
                  >
                    <AgentBrandIcon
                      id={g.primary.id}
                      name={g.primary.name}
                      iconUrl={g.primary.iconUrl}
                      size={14}
                    />
                  </span>
                );
              })}
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setRouterSubpage(true)}
            >
              <span>{L("按端配置", "Per-agent")}</span>
              <ChevronRight size={13} />
            </button>
          </>
        )}
        <button
          type="button"
          role="switch"
          aria-checked={routerEnabled}
          aria-label={L("开关 MCP 聚合路由", "Toggle MCP Router")}
          className={`lib-switch${routerEnabled ? " is-on" : ""}`}
          disabled={busy}
          onClick={() => {
            const next = !routerEnabled;
            if (!next) setRouterSubpage(false);
            void runMutation(
              () => api.setLibraryMCPRouter(next),
              next
                ? L("已开启 MCP 聚合路由并同步至本机端", "Enabled MCP Router and synced")
                : L("已关闭 MCP 聚合路由并恢复直连配置", "Disabled MCP Router and restored direct entries"),
            );
          }}
        />
      </div>
    </div>
  </div>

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
          onClick={() => void handleRefreshRouterCatalog()}
        >
          <RefreshSpinner active={routerRefreshing} size={12} />
          <span>{routerRefreshing ? L("刷新中…", "Refreshing…") : L("刷新目录", "Refresh catalog")}</span>
        </button>
      )}
      <button type="button" className="btn btn-sm" onClick={() => openNewMCPForm()}>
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
      {data.mcp.map((srv) => {
        const isRemote = srv.transport === "http" || srv.transport === "sse";
        const isBuiltInBrowser = srv.name === "clowder-browser";
        const isArtifacts = srv === artifacts;
        const isBuiltInMemory = srv.name === "clowder-memory";
        const isBuiltInSearch = srv.name === "clowder-web-search";
        const routeMode = effectiveRouteMode(srv);
        const toolInfo = serverTools[srv.name];
        const manage = isBuiltInBrowser ? () => {
          setBrowserOpen(true);
          document.getElementById("lib-built-in-browser")?.scrollIntoView({ block: "start" });
        } : isBuiltInSearch ? () => setWebSearchOpen(true) : isBuiltInMemory ? onOpenMemory : isArtifacts ? onOpenWorks : undefined;
        const note = srv.note || (isBuiltInMemory && L("本机记忆可按需读写，自动摘要需单独设置。", "Local memory is available on demand. Set up auto summary separately."));
        const summary = isRemote
          ? srv.url
          : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");
        return (
          <div
            key={srv.name}
            id={srv.name === "magpie-artifacts" ? "lib-magpie-artifacts" : undefined}
            onClick={manage ? (e) => {
              if (!(e.target as Element).closest("button, a, input, label, .lib-row-foot")) manage();
            } : undefined}
            className={`lib-row is-stacked lib-mcp-row${isBuiltInMemory ? " lib-memory-server" : ""}${manage ? " is-clickable" : ""}${srv.disabled ? " is-off" : ""}`}
          >
            <div className="lib-row-main">
              <span
                className={`lib-glyph${isBuiltInBrowser || isBuiltInSearch || isBuiltInMemory || isArtifacts ? " lib-browser-glyph" : ""}`}
              >
                {isArtifacts ? <><FolderOpen size={14} />{artifactDot}</> : isBuiltInMemory ? <Brain size={14} /> : isBuiltInSearch ? (
                  <Search size={14} />
                ) : isBuiltInBrowser || isRemote ? (
                  <Globe size={14} />
                ) : (
                  <Terminal size={14} />
                )}
                {isBuiltInMemory && memoryDot}
                {isBuiltInBrowser && (
                  <span
                    className={`lib-browser-dot${browserStatus?.connected ? " is-on" : ""}`}
                  />
                )}
                {isBuiltInSearch && (
                  <span
                    className={`lib-browser-dot${webSearchStatus?.ready ? " is-on" : ""}`}
                  />
                )}
              </span>
              <div className="lib-who">
                <div className="lib-name-line">
                  <span className="lib-name is-mono-name" title={srv.name}>
                    {srv.name}
                  </span>
                  <span className="lib-tag">{srv.transport}</span>
                  {routerEnabled && routeMode === "router" && toolInfo && toolInfo.toolCount > 0 && (
                    <span className="lib-tag">
                      {L(`${toolInfo.toolCount} 工具`, `${toolInfo.toolCount} tools`)}
                    </span>
                  )}
                  {routerEnabled && routeMode === "router" && toolInfo?.status === "error" && (
                    <span className="lib-tag is-warn" title={toolInfo.lastError || L("探测失败", "Probe failed")}>
                      {L("目录探测失败", "Probe failed")}
                    </span>
                  )}
                  {isBuiltInMemory && memoryTags}
                  {isBuiltInBrowser && browserStatus && (
                    <span
                      className={`lib-tag${browserStatus.connected ? " is-green" : " is-warn"}`}
                    >
                      {browserStatus.connected
                        ? L(
                            `已连接 ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ") || "浏览器"}`,
                            `Connected ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ") || "Browser"}`,
                          )
                        : L("等待扩展连接", "Waiting for extension")}
                    </span>
                  )}
                  {isBuiltInSearch && webSearchStatus && (
                    <span
                      className={`lib-tag${webSearchStatus.ready ? " is-green" : " is-warn"}`}
                    >
                      {webSearchStatus.ready
                        ? L(`免 Key · ${webSearchStatus.activeBackend}`, `Keyless · ${webSearchStatus.activeBackend}`)
                        : L("无可用引擎", "No active engine")}
                    </span>
                  )}
                  {isArtifacts && artifactStatus && <span className="lib-tag">{artifactStatus}</span>}
                  {srv.local && !isArtifacts && !isBuiltInBrowser && !isBuiltInSearch && !isBuiltInMemory && (
                    <span className="lib-tag">{L("仅本机", "Local only")}</span>
                  )}
                </div>
                <div className="lib-sub is-mono" title={summary}>
                  {summary}
                </div>
                {note && (
                  <div className="lib-sub" title={note}>
                    {note}
                  </div>
                )}
              </div>

              <div className="lib-row-end">
                <div className={isBuiltInMemory ? "lib-rowacts is-visible" : "lib-rowacts"}>
                  {manage ? (
                    <button type="button" className="btn btn-sm" onClick={manage}>
                      {L("管理", "Manage")}
                    </button>
                  ) : (
                  <button
                    type="button"
                    className="lib-icon-btn"
                    title={L("编辑", "Edit")}
                    aria-label={L(`编辑 ${srv.name}`, `Edit ${srv.name}`)}
                    onClick={() => openEditMCPForm(srv)}
                  >
                    <Pencil size={13} />
                  </button>
                  )}
                  <button
                    type="button"
                    className="lib-icon-btn is-danger"
                    title={
                      isBuiltInBrowser
                        ? L("卸载 Clowder Browser", "Uninstall Clowder Browser")
                        : isArtifacts ? L("卸载 Clowder Artifacts", "Uninstall Clowder Artifacts")
                        : isBuiltInMemory ? L("卸载 Clowder Memory", "Uninstall Clowder Memory")
                        : isBuiltInSearch
                          ? L("卸载 Clowder Web Search", "Uninstall Clowder Web Search")
                          : L("删除并从已分配 Agent 撤回", "Delete and remove from assigned agents")
                    }
                    aria-label={isArtifacts ? L("卸载 Clowder Artifacts", "Uninstall Clowder Artifacts") : isBuiltInMemory ? L("卸载 Clowder Memory", "Uninstall Clowder Memory") : L(`删除 ${srv.name}`, `Delete ${srv.name}`)}
                    disabled={busy}
                    onClick={() => {
                      if (isBuiltInBrowser) {
                        setBrowserUninstallModal({
                          removeFolder: true,
                          openChrome: Boolean(browserStatus?.connected),
                        });
                        return;
                      }
                      if (isArtifacts) { void toggleArtifacts(false); return; }
                      if (isBuiltInMemory) { void toggleBuiltInMemory(false); return; }
                      if (isBuiltInSearch) {
                        void handleUninstallBuiltInWebSearch();
                        return;
                      }
                      void runMutation(
                        () => api.deleteLibraryMCP(srv.name),
                        L(`已删除 MCP「${srv.name}」`, `Deleted MCP "${srv.name}"`),
                      );
                    }}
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
                        api.setLibraryMCPRouteMode(
                          srv.name,
                          routeMode === "router" ? "direct" : "router",
                        ),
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
                    if (res && isBuiltInMemory) setMemoryGuide(srv.disabled ? "library" : undefined);
                  }}
                />
              </div>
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
                  onChange={(next, all) =>
                    void runMutation(() => api.setLibraryMCPAgents(srv.name, next, all))
                  }
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  )}

  {data.discoveredMcp && data.discoveredMcp.length > 0 && (
    <>
      <div className="lib-group-head">
        <span className="lib-group-label">{L("在本机 Agent 中发现", "Discovered in Local Agents")}</span>
        <span className="lib-group-right">{L("未入库 · 猫咖绝不主动修改", "Not in library · untouched by Clowder")}</span>
      </div>
      <div className="lib-card">
        {data.discoveredMcp.map((d) => (
          <div key={`${d.agentId}-${d.name}`} className="lib-row">
            <AgentBrandIcon
              id={d.agentId}
              name={d.agentName}
              size={18}
              className="lib-row-brand"
            />
            <div className="lib-who">
              <div className="lib-name-line">
                <span className="lib-name is-mono-name">{d.name}</span>
                <span className="lib-tag">{d.agentName}</span>
                <span className="lib-tag">{d.transport}</span>
              </div>
              <div className="lib-sub is-mono">
                {d.url || [d.command, ...(d.args ?? [])].filter(Boolean).join(" ")}
              </div>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => openNewMCPForm(d)}
            >
              <Plus size={12} />
              <span>{L("收入库中", "Add to library")}</span>
            </button>
          </div>
        ))}
      </div>
    </>
  )}

          <BuiltinMcpSection
            data={data}
            busy={busy}
            setBusy={setBusy}
            setNotice={setNotice}
            browserStatus={browserStatus}
            setBrowserStatus={setBrowserStatus}
            browserOpen={browserOpen}
            setBrowserOpen={setBrowserOpen}
            idleMinDraft={idleMinDraft}
            setIdleMinDraft={setIdleMinDraft}
            maxTabsDraft={maxTabsDraft}
            setMaxTabsDraft={setMaxTabsDraft}
            setBrowserUninstallModal={setBrowserUninstallModal}
            handleAddBuiltInBrowser={handleAddBuiltInBrowser}
            handleOpenBrowserGuide={handleOpenBrowserGuide}
            webSearchStatus={webSearchStatus}
            webSearchDraft={webSearchDraft}
            setWebSearchOpen={setWebSearchOpen}
            handleEnableBuiltInWebSearch={handleEnableBuiltInWebSearch}
            handleUninstallBuiltInWebSearch={handleUninstallBuiltInWebSearch}
            memoryServer={memoryServer}
            memoryDot={memoryDot}
            memoryTags={memoryTags}
            memoryHint={memoryHint}
            toggleBuiltInMemory={toggleBuiltInMemory}
            artifacts={artifacts}
            artifactDot={artifactDot}
            artifactStatus={artifactStatus}
            syncIssue={syncIssue}
            magpieActive={magpieActive}
            hasCLI={hasCLI}
            assigned={assigned}
            runMutation={runMutation}
            toggleArtifacts={toggleArtifacts}
            locateMagpie={locateMagpie}
            onOpenMemory={onOpenMemory}
            onOpenWorks={onOpenWorks}
            onOpenCLITools={onOpenCLITools}
          />
        </>
      )}

      <McpFormModal
        target={mcpFormTarget}
        data={data}
        mcpTargets={mcpTargets}
        busy={busy}
        onClose={() => setMcpFormTarget(null)}
        runMutation={runMutation}
      />

      <BrowserMcpModals
        browserGuideOpen={browserGuideOpen}
        setBrowserGuideOpen={setBrowserGuideOpen}
        browserStatus={browserStatus}
        setBrowserStatus={setBrowserStatus}
        browserOpenResult={browserOpenResult}
        setBrowserOpenResult={setBrowserOpenResult}
        selectedBrowserId={selectedBrowserId}
        setSelectedBrowserId={setSelectedBrowserId}
        guideCopiedKey={guideCopiedKey}
        copyGuideText={copyGuideText}
        browserUninstallModal={browserUninstallModal}
        setBrowserUninstallModal={setBrowserUninstallModal}
        handleConfirmUninstallBrowser={handleConfirmUninstallBrowser}
        setNotice={setNotice}
        busy={busy}
      />

      <WebSearchConfigModal
        open={webSearchOpen}
        status={webSearchStatus}
        config={webSearchDraft}
        saving={webSearchSaving}
        onSaveConfig={handleSaveWebSearchConfig}
        onClose={() => setWebSearchOpen(false)}
      />
    </>
  );
}
