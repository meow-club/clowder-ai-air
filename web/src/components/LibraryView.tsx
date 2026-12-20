import {
  AlertTriangle,
  ArrowUpRight,
  BookOpen,
  Brain,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Globe,
  Layers,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Router,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { AgentAvatar, AVATAR_SIZE } from "./AgentAvatar";
import { memorySummary, errorText } from "./memoryViewUtils";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api, type Agent, type MemoryConfig, type LibraryProblem,
  subscribeGlobalEvents,
  type BrowserOpenResult,
  type BrowserStatus,
  type LibraryDiscoveredMCP,
  type LibraryImportMagpieResult,
  type LibraryMCPServer,
  type LibraryProject,
  type LibraryViewData,
  type Project,
  type WebSearchConfig,
  type WebSearchStatus,
} from "../lib/api";
import { editLibraryScope } from "../lib/librarySelection";
import { isImeComposing } from "../lib/ime";
import { useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import {
  AgentBrandIcon,
  AgentHandChips,
  groupTwinTargets,
  type TargetGroup,
} from "./LibraryAgentIcons";
import {
  resolveWebSearchSources,
  WebSearchConfigModal,
} from "./WebSearchConfigModal";
import { NumberField } from "./NumberField";
import { SearchField } from "./SearchField";
import { SelectField, type SelectOption } from "./SelectField";
import "./LibraryView.css";
import "./LibraryRouter.css";
import "./LibraryModals.css";

function getMcpTransportOptions(L: <T>(zh: T, en: T) => T): SelectOption<"stdio" | "http" | "sse">[] {
  return [
    { value: "stdio", label: "stdio", sub: L("本地命令", "Local command") },
    { value: "http", label: "http", sub: "Streamable HTTP" },
    { value: "sse", label: "sse", sub: "SSE" },
  ];
}

function getBrowserIdleMinPresets(L: <T>(zh: T, en: T) => T): { value: number; label: string; sub?: string }[] {
  return [
    { value: 0, label: L("不关闭", "Never"), sub: L("常驻", "Persistent") },
    { value: 5, label: L("5 分钟", "5 min"), sub: L("省内存", "Low RAM") },
    { value: 15, label: L("15 分钟", "15 min"), sub: L("推荐", "Recommended") },
    { value: 30, label: L("30 分钟", "30 min"), sub: L("宽松", "Relaxed") },
  ];
}

function getBrowserMaxTabsPresets(L: <T>(zh: T, en: T) => T): { value: number; label: string; sub?: string }[] {
  return [
    { value: 5, label: L("5 页", "5 tabs"), sub: L("轻量", "Light") },
    { value: 10, label: L("10 页", "10 tabs"), sub: L("标准", "Standard") },
    { value: 20, label: L("20 页", "20 tabs"), sub: L("多任务", "Multitask") },
    { value: 50, label: L("50 页", "50 tabs"), sub: L("上限", "Max") },
  ];
}

type LibraryTab = "instructions" | "skills" | "mcp" | "projects";

interface LibraryViewProps {
  workspaceProjects: Project[];
  onSummaryChange?: (count: number) => void;
  agents: Agent[];
  onOpenMemorySettings: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
}

function detectClientBrowserHint(): string | undefined {
  if (typeof navigator === "undefined") return undefined;
  const nav = navigator as Navigator & { brave?: unknown };
  const ua = nav.userAgent || "";
  if (ua.includes("Edg/")) return "edge";
  if (nav.brave || ua.includes("Brave")) return "brave";
  if (ua.includes("Vivaldi")) return "vivaldi";
  if (ua.includes("OPR/")) return "opera";
  if (ua.includes("Arc/")) return "arc";
  if (ua.includes("Chrome/")) return "chrome";
  return undefined;
}

function parseKVLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim();
    const v = t.slice(eq + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function formatKVLines(map?: Record<string, string>): string {
  if (!map) return "";
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function tildePath(p?: string): string {
  if (!p) return "";
  return p.replace(/^\/Users\/[^/]+(?=\/|$)/, "~").replace(/^\/home\/[^/]+(?=\/|$)/, "~");
}

function firstContentLine(text: string): string {
  for (const line of (text || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.replace(/^#+\s*/, "");
  }
  return "";
}

export function LibraryView({ agents, onOpenMemorySettings, workspaceProjects, onSummaryChange, onOpenMemory, onOpenWorks, onOpenCLITools }: LibraryViewProps) {
  const { L } = useI18n();
  const cachedView = getCached<LibraryViewData>(VIEW_CACHE_KEYS.library) ?? null;
  const cachedBrowserStatus = getCached<BrowserStatus>(VIEW_CACHE_KEYS.browserStatus) ?? null;
  const cachedWebSearchStatus = getCached<WebSearchStatus>(VIEW_CACHE_KEYS.webSearchStatus) ?? null;
  const [tab, setTab] = useState<LibraryTab>("instructions");
  const [data, setData] = useState<LibraryViewData | null>(cachedView);
  const [loading, setLoading] = useState(!cachedView);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);

  // Instructions state
  const [openSetId, setOpenSetId] = useState<string | null>(null);
  const [openAgentKey, setOpenAgentKey] = useState<string | null>(null);
  const [setDrafts, setSetDrafts] = useState<Record<string, { name: string; text: string }>>(() => {
    const init: Record<string, { name: string; text: string }> = {};
    for (const s of cachedView?.instrSets ?? []) {
      init[s.id] = { name: s.name, text: s.text };
    }
    return init;
  });
  const [addingSet, setAddingSet] = useState(false);
  const [newSetName, setNewSetName] = useState("");
  const [confirmRemoveSetId, setConfirmRemoveSetId] = useState<string | null>(null);
  const [confirmResetSetId, setConfirmResetSetId] = useState<string | null>(null);

  // Skills state
  const [skillQuery, setSkillQuery] = useState("");
  const [skillAgentFilter, setSkillAgentFilter] = useState<string>("all");
  const [addingSkill, setAddingSkill] = useState(false);
  const [skillSource, setSkillSource] = useState("");
  const [skillPreview, setSkillPreview] = useState<{ name: string; content: string } | null>(null);

  // MCP state
  const [routerSubpage, setRouterSubpage] = useState(false);
  const [routerRefreshing, setRouterRefreshing] = useState(false);
  const [mcpFormOpen, setMcpFormOpen] = useState(false);
  const [mcpEditingName, setMcpEditingName] = useState<string | null>(null);
  const [mcpName, setMcpName] = useState("");
  const [mcpTransport, setMcpTransport] = useState<"stdio" | "http" | "sse">("stdio");
  const [mcpCommand, setMcpCommand] = useState("");
  const [mcpArgsText, setMcpArgsText] = useState("");
  const [mcpURL, setMcpURL] = useState("");
  const [mcpEnvText, setMcpEnvText] = useState("");
  const [mcpHeadersText, setMcpHeadersText] = useState("");
  const [mcpNote, setMcpNote] = useState("");
  const [mcpLocal, setMcpLocal] = useState(false);
  const [mcpScope, setMcpScope] = useState({ agents: [] as string[], allAgents: false });

  // Projects state
  const [openProjectDir, setOpenProjectDir] = useState<string | null>(null);
  const [projPathInput, setProjPathInput] = useState("");
  const [projInstrDrafts, setProjInstrDrafts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const p of cachedView?.projects ?? []) {
      init[p.dir] = p.instr;
    }
    return init;
  });

  // Magpie import modal
  const [magpieModal, setMagpieModal] = useState<{
    preview: LibraryImportMagpieResult | null;
    takeover: boolean;
  } | null>(null);

  // Built-in Clowder Browser MCP status, config & install/uninstall modals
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
  const [browserUninstallModal, setBrowserUninstallModal] = useState<{
    removeFolder: boolean;
    openChrome: boolean;
  } | null>(null);

  // Built-in Clowder Web Search MCP status & Master-Detail config modal
  const [webSearchStatus, setWebSearchStatus] = useState<WebSearchStatus | null>(
    cachedWebSearchStatus,
  );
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

  const applyView = useCallback(
    (v: LibraryViewData, resetDrafts = false) => {
      const normalized: LibraryViewData = {
        ...v,
        targets: v.targets ?? [],
        instrAgents: v.instrAgents ?? [],
        instrSets: (v.instrSets ?? []).map((s) => ({ ...s, agents: s.agents ?? [] })),
        mcp: (v.mcp ?? []).map((m) => ({ ...m, agents: m.agents ?? [] })),
        skills: (v.skills ?? []).map((sk) => ({ ...sk, agents: sk.agents ?? [] })),
        projects: (v.projects ?? []).map((p) => ({
          ...p,
          instrAgents: p.instrAgents ?? [],
          skills: p.skills ?? {},
          servers: p.servers ?? {},
        })),
      };
      setCached(VIEW_CACHE_KEYS.library, normalized);
      setData(normalized);
      const total = normalized.instrSets.length + normalized.skills.length + normalized.mcp.length;
      onSummaryChange?.(total);
      setSetDrafts((prev) => {
        const next: Record<string, { name: string; text: string }> = resetDrafts ? {} : { ...prev };
        for (const s of normalized.instrSets) {
          if (resetDrafts || !(s.id in next)) {
            next[s.id] = { name: s.name, text: s.text };
          }
        }
        return next;
      });
      setProjInstrDrafts((prev) => {
        const next: Record<string, string> = resetDrafts ? {} : { ...prev };
        for (const p of normalized.projects) {
          if (resetDrafts || !(p.dir in next)) {
            next[p.dir] = p.instr;
          }
        }
        return next;
      });
    },
    [onSummaryChange],
  );

  const load = useCallback(async (force = false) => {
    if (!getCached<LibraryViewData>(VIEW_CACHE_KEYS.library)) {
      setLoading(true);
    }
    try {
      const v = await fetchCached(VIEW_CACHE_KEYS.library, () => api.getLibrary(), { force });
      if (getCached(VIEW_CACHE_KEYS.library) !== v) return;
      applyView(v);
      return v;
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setLoading(false);
    }
  }, [applyView]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => subscribeGlobalEvents({
    onLibraryChanged: async ({ problems, targets }) => {
      const view = await load(true);
      if (!view || problems || !targets?.length) return;
      const names = groupTwinTargets(view.targets)
        .filter((group) => group.ids.some((id) => targets.includes(id)))
        .map((group) => group.primary.name);
      const label = [...new Set(names)].join(", ");
      if (label) setNotice({ kind: "ok", text: L(`已为新增 CLI 同步资源（${label}）`, `Synced resources for ${label}`) });
    },
  }), [load, L]);

  const refreshBrowserStatus = useCallback(async (syncDrafts = false) => {
    try {
      const st = await fetchCached(
        VIEW_CACHE_KEYS.browserStatus,
        () => api.getBrowserStatus(),
      );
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
      const st = await fetchCached(
        VIEW_CACHE_KEYS.webSearchStatus,
        () => api.getWebSearchStatus(),
      );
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
    if (browserStatus) {
      setCached(VIEW_CACHE_KEYS.browserStatus, browserStatus);
    }
  }, [browserStatus]);

  useEffect(() => {
    if (webSearchStatus) {
      setCached(VIEW_CACHE_KEYS.webSearchStatus, webSearchStatus);
    }
  }, [webSearchStatus]);

  useEffect(() => {
    if (tab !== "mcp" && !browserGuideOpen) return;
    void refreshBrowserStatus(!browserStatus);
    if (tab === "mcp") void refreshWebSearchStatus(!webSearchStatus);
    const intervalMs = browserGuideOpen ? 1500 : 5000;
    const id = window.setInterval(() => void refreshBrowserStatus(false), intervalMs);
    return () => window.clearInterval(id);
  }, [tab, browserGuideOpen, refreshBrowserStatus, refreshWebSearchStatus]);

  useEffect(() => {
    if (tab !== "mcp") return;
    let active = true;
    setMemoryError("");
    setMemoryConfig(undefined);
    void api.getMemoryStatus().then(
      (res) => { if (active) setMemoryConfig(res.config); },
      (err) => { if (active) setMemoryError(errorText(err)); },
    );
    return () => { active = false; };
  }, [tab, memoryRetry]);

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
      setNotice({ kind: "ok", text: L("已卸载 Clowder Web Search 并从所有 Agent 配置撤回", "Uninstalled Clowder Web Search and removed it from all agents") });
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
      setNotice({
        kind: "err",
        text: e instanceof Error ? e.message : String(e),
      });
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
        setNotice({ kind: "ok", text: L("已启用 Clowder Browser 并同步配置", "Enabled Clowder Browser and synced its configuration") });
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
      const parts = [L("已卸载 Clowder Browser 并从各 Agent 撤回", "Uninstalled Clowder Browser and removed from all agents")];
      if (res.closedTabs > 0) parts.push(L(`关闭了 ${res.closedTabs} 个托管标签`, `closed ${res.closedTabs} managed tab(s)`));
      if (res.folderRemoved) parts.push(L("删除了本地扩展目录", "deleted local extension folder"));
      setNotice({ kind: "ok", text: parts.join(L("，", ", ")) });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const runMutation = useCallback(
    async (
      fn: () => Promise<{ sync?: { changed: number; problems?: LibraryProblem[] }; view: LibraryViewData }>,
      okText?: string,
      opts?: { resetDrafts?: boolean },
    ) => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await fn();
        const problems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
        applyView({ ...res.view, problems }, opts?.resetDrafts);
        const probCount = problems?.length ?? 0;
        if (probCount > 0) {
          setNotice({ kind: "warn", text: L(`已保存，但有 ${probCount} 项同步提示（详见下方）`, `Saved with ${probCount} sync warning(s) (see below)`) });
        } else if (okText) {
          setNotice({ kind: "ok", text: okText });
        }
        return res;
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [applyView],
  );

  const effectiveRouteMode = useCallback((srv: LibraryMCPServer): "router" | "direct" => {
    if (srv.routeMode === "direct") return "direct";
    if (srv.routeMode === "router") return "router";
    return srv.name === "clowder-browser" ? "direct" : "router";
  }, []);

  useEffect(() => {
    if (tab !== "mcp") setRouterSubpage(false);
  }, [tab]);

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
  }, [applyView, L]);

  const instrTargets = useMemo(() => (data?.targets ?? []).filter((t) => t.canInstructions), [data]);
  const mcpTargets = useMemo(() => (data?.targets ?? []).filter((t) => t.canMcp), [data]);
  const mcpTargetGroups = useMemo(() => groupTwinTargets(mcpTargets), [mcpTargets]);
  const memoryServer = data?.mcp.find((m) => m.name === "clowder-memory");
  const summaryStatus = memorySummary(memoryConfig, agents);
  const memoryIssue = data?.problems?.find((p) => p.kind === "mcp" &&
    mcpTargets.some((t) => (memoryServer?.allAgents || memoryServer?.agents.includes(t.id)) &&
      !memoryServer.pausedAgents?.includes(t.id) && (p.scope === t.id || p.item === t.mcpPath)));
  const memoryDot = <span className={`lib-browser-dot${memoryError || memoryIssue || summaryStatus.state === "unavailable"
    ? " is-warn" : memoryConfig && !memoryServer?.disabled ? " is-on" : ""}`} />;
  const memoryTags = <>
    <span className="lib-tag">{memoryConfig && L("本机可用 · ", "Local · ")}{memoryIssue ? L("部分同步失败", "Sync incomplete") : !memoryServer ? L("外部未添加", "Not added")
      : memoryServer.disabled ? L("外部已停用", "External sharing off") : L("外部已同步", "Synced externally")}</span>
    <span className="lib-tag lib-memory-tag">{summaryStatus.agent && <AgentAvatar agent={summaryStatus.agent} size={AVATAR_SIZE.chip} />}
      {memoryError ? L("记忆状态异常", "Status unavailable") : summaryStatus.label}</span>
  </>;
  const memoryHint = (where: "library" | "builtin") => {
    if ((memoryGuide ?? (memoryServer ? "library" : "builtin")) !== where) return null;
    const issue = memoryIssue?.error || memoryError;
    if (!issue && (!memoryGuide || memoryServer?.disabled || !memoryServer || !memoryConfig || summaryStatus.agent)) return null;
    return <div className="lib-memory-hint" role="status">
      <span>{issue || (summaryStatus.state === "unavailable" ? summaryStatus.label :
        L("自动摘要尚未开启，猫猫不会自动从对话中提炼记忆。", "Auto summary is off. Conversations won’t be summarized."))}</span>
      {issue ? <button className="btn btn-sm" disabled={busy} onClick={() => memoryIssue ? void runMutation(() => api.syncLibrary()) : setMemoryRetry(n => n + 1)}>
        {L("重试", "Retry")}</button> : <button className="btn btn-sm" onClick={onOpenMemorySettings}>{L("设置自动摘要", "Set up auto summary")}</button>}
    </div>;
  };
  const toggleBuiltInMemory = async (enable: boolean) => {
    const res = await runMutation(() => api.setMemoryMCP(enable), enable
      ? L("已添加 Clowder Memory", "Added Clowder Memory") : L("已卸载外部 MCP，本机记忆仍可用", "External MCP removed. Local memory remains available."));
    if (res) setMemoryGuide(enable ? "builtin" : undefined);
  };
  const artifacts = data?.mcp.find((m) => m.name === "clowder-artifacts");
  const hasCLI = mcpTargets.some((t) => t.installed);
  const magpieActive = data?.mcp.some((m) => m.name === "magpie-artifacts" && !m.disabled);
  const assigned = mcpTargets.filter((t) => t.installed && (artifacts?.allAgents || artifacts?.agents?.includes(t.id)));
  const syncIssue = data?.problems?.find((p) => p.kind === "mcp" && assigned.some((t) => t.id === p.scope || t.mcpPath === p.item))
    ?? (assigned.some((t) => !t.appliedMcp?.includes("clowder-artifacts"))
      ? { error: L("部分 CLI 尚未同步", "Some CLIs have not synced yet") } : undefined);
  const artifactStatus = artifacts?.disabled ? L("已暂停", "Paused")
    : syncIssue ? L("部分同步失败", "Sync incomplete")
    : artifacts && !artifacts.allAgents && !artifacts.agents?.length ? L("未分配", "Unassigned")
    : assigned.length ? L("外部已同步", "Synced externally")
    : artifacts ? L("已分配的 CLI 不可用", "Assigned CLIs unavailable") : "";
  const artifactDot = <span className={`lib-browser-dot${artifacts?.disabled || !hasCLI || (artifacts && !assigned.length) ? "" : syncIssue ? " is-warn" : " is-on"}`} />;
  const toggleArtifacts = (enabled: boolean) => runMutation(() => api.setArtifactsMCP(enabled),
    enabled ? L("已添加 Clowder Artifacts", "Added Clowder Artifacts")
      : L("已卸载外部 MCP，作品全部保留", "External MCP removed. All works kept."));
  const locateMagpie = () => {
    const row = document.getElementById("lib-magpie-artifacts");
    row?.scrollIntoView({ block: "center" });
    row?.querySelector<HTMLButtonElement>('[role="switch"]')?.focus({ preventScroll: true });
    row?.animate([{ background: "var(--blue-tint)" }, { background: "transparent" }], 1800);
  };
  const skillTargets = useMemo(() => (data?.targets ?? []).filter((t) => t.canSkills), [data]);

  const enabledInstrTargets = useMemo(
    () => instrTargets.filter((t) => (data?.instrAgents ?? []).includes(t.id)),
    [instrTargets, data],
  );

  const instrAgentGroups = useMemo(() => {
    const groups = groupTwinTargets(instrTargets);
    const activeSet = new Set(data?.instrAgents ?? []);
    return [...groups].sort((a, b) => {
      const aOn = a.ids.some((id) => activeSet.has(id));
      const bOn = b.ids.some((id) => activeSet.has(id));
      if (aOn !== bOn) return aOn ? -1 : 1;
      return 0;
    });
  }, [instrTargets, data]);

  const dirtyInstrSets = useMemo(() => {
    if (!data) return [];
    return data.instrSets.filter((s) => {
      const d = setDrafts[s.id];
      if (!d) return false;
      return d.text !== s.text || d.name !== s.name;
    });
  }, [data, setDrafts]);

  const handleSaveDirtyInstructions = useCallback(async () => {
    if (!data || dirtyInstrSets.length === 0 || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      let lastView: LibraryViewData | null = null;
      let probCount = 0;
      for (const s of dirtyInstrSets) {
        const d = setDrafts[s.id];
        if (!d) continue;
        const res = await api.updateLibraryInstrSet(s.id, {
          name: s.id === "default" ? undefined : d.name,
          text: d.text,
        });
        lastView = res.view;
        probCount = res.view.problems?.length ?? res.sync?.problems?.length ?? 0;
      }
      if (lastView) {
        applyView(lastView, true);
      }
      if (probCount > 0) {
        setNotice({ kind: "warn", text: L(`已保存，但有 ${probCount} 项同步提示`, `Saved with ${probCount} sync warning(s)`) });
      } else {
        setNotice({ kind: "ok", text: L("指令集已保存并同步", "Instruction sets saved and synced") });
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }, [applyView, busy, data, dirtyInstrSets, setDrafts]);

  const handleDiscardDirtyInstructions = useCallback(() => {
    if (!data) return;
    const next: Record<string, { name: string; text: string }> = {};
    for (const s of data.instrSets) {
      next[s.id] = { name: s.name, text: s.text };
    }
    setSetDrafts(next);
  }, [data]);

  // Global Cmd/Ctrl+S shortcut when on Instructions tab with unsaved changes
  useEffect(() => {
    if (tab !== "instructions" || dirtyInstrSets.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSaveDirtyInstructions();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tab, dirtyInstrSets.length, handleSaveDirtyInstructions]);

  const handleToggleInstrAgentGroup = (g: TargetGroup, turnOn: boolean) => {
    if (!data) return;
    const idSet = new Set(g.ids);
    const current = data.instrAgents ?? [];
    const next = turnOn
      ? Array.from(new Set([...current, ...g.ids]))
      : current.filter((id) => !idSet.has(id));
    void runMutation(() => api.setLibraryInstrAgents(next));
  };

  const filteredSkills = useMemo(() => {
    if (!data) return [];
    const q = skillQuery.trim().toLowerCase();
    return (data.skills ?? []).filter((sk) => {
      if (skillAgentFilter !== "all" && !sk.allAgents && !(sk.agents ?? []).includes(skillAgentFilter)) return false;
      if (!q) return true;
      return (sk.name ?? "").toLowerCase().includes(q) || (sk.description ?? "").toLowerCase().includes(q);
    });
  }, [data, skillQuery, skillAgentFilter]);

  const openNewMCPForm = (prefill?: LibraryDiscoveredMCP) => {
    if (prefill) {
      setMcpEditingName(null);
      setMcpName(prefill.name);
      setMcpTransport(prefill.transport === "http" || prefill.transport === "sse" ? prefill.transport : "stdio");
      setMcpCommand(prefill.command ?? "");
      setMcpArgsText((prefill.args ?? []).join("\n"));
      setMcpURL(prefill.url ?? "");
      setMcpEnvText(formatKVLines(prefill.env));
      setMcpHeadersText(formatKVLines(prefill.headers));
      setMcpNote("");
      setMcpLocal(false);
      setMcpScope({ agents: [prefill.agentId], allAgents: false });
    } else {
      setMcpEditingName(null);
      setMcpName("");
      setMcpTransport("stdio");
      setMcpCommand("");
      setMcpArgsText("");
      setMcpURL("");
      setMcpEnvText("");
      setMcpHeadersText("");
      setMcpNote("");
      setMcpLocal(false);
      setMcpScope({ agents: [], allAgents: true });
    }
    setMcpFormOpen(true);
  };

  const openEditMCPForm = (srv: LibraryMCPServer) => {
    setMcpEditingName(srv.name);
    setMcpName(srv.name);
    setMcpTransport(srv.transport === "http" || srv.transport === "sse" ? srv.transport : "stdio");
    setMcpCommand(srv.command ?? "");
    setMcpArgsText((srv.args ?? []).join("\n"));
    setMcpURL(srv.url ?? "");
    setMcpEnvText(formatKVLines(srv.env));
    setMcpHeadersText(formatKVLines(srv.headers));
    setMcpNote(srv.note ?? "");
    setMcpLocal(Boolean(srv.local));
    setMcpScope(editLibraryScope(srv));
    setMcpFormOpen(true);
  };

  const handleSaveMCP = async () => {
    const args = mcpArgsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    const srv: LibraryMCPServer = {
      name: mcpName.trim(),
      transport: mcpTransport,
      command: mcpTransport === "stdio" ? mcpCommand.trim() : undefined,
      args: mcpTransport === "stdio" ? args : undefined,
      env: mcpTransport === "stdio" ? parseKVLines(mcpEnvText) : undefined,
      url: mcpTransport !== "stdio" ? mcpURL.trim() : undefined,
      headers: mcpTransport !== "stdio" ? parseKVLines(mcpHeadersText) : undefined,
      ...mcpScope,
      disabled: data?.mcp.find((m) => m.name === mcpEditingName)?.disabled,
      routeMode: data?.mcp.find((m) => m.name === mcpEditingName)?.routeMode,
      note: mcpNote.trim() || undefined,
      local: mcpLocal,
    };
    const res = await runMutation(() => api.upsertLibraryMCP(srv), L(`已保存 MCP「${srv.name}」并同步`, `Saved and synced MCP "${srv.name}"`));
    if (res) setMcpFormOpen(false);
  };

  const handleOpenMagpieImport = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importMagpieLibrary({ dryRun: true, takeover: false });
      setMagpieModal({ preview: res.result, takeover: true });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmMagpieImport = async () => {
    if (!magpieModal) return;
    const takeover = magpieModal.takeover;
    setMagpieModal(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importMagpieLibrary({ dryRun: false, takeover });
      applyView(res.view, true);
      setNotice({
        kind: (res.view.problems?.length ?? 0) > 0 ? "warn" : "ok",
        text: L(
          `已从 Magpie 导入：${res.result.setsImported} 套指令、${res.result.mcpImported} 个 MCP、${res.result.skillsImported} 个技能${takeover ? "，并完成接管同步" : ""}`,
          `Imported from Magpie: ${res.result.setsImported} instruction set(s), ${res.result.mcpImported} MCP(s), ${res.result.skillsImported} skill(s)${takeover ? " and took over sync" : ""}`,
        ),
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const activeSetNames = useMemo(() => {
    if (!data) return [];
    return data.instrSets.filter((s) => s.on).map((s) => s.name || L("默认全局指令", "Default Global Instructions"));
  }, [data, L]);

  const missingBuiltinTemplates = useMemo(() => {
    if (!data?.builtinInstrTemplates?.length) return [];
    const existingIds = new Set(data.instrSets.map((s) => s.id));
    return data.builtinInstrTemplates.filter((tpl) => !existingIds.has(tpl.id));
  }, [data]);

  const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  const renderProjectRow = (p: LibraryProject) => {
    const isOpen = openProjectDir === p.dir;
    const projInstrTargets = (data?.targets ?? []).filter((t) => Boolean(t.projectInstr));
    const projSkillTargets = (data?.targets ?? []).filter((t) => Boolean(t.projectSkills));
    const projMcpTargets = (data?.targets ?? []).filter((t) => Boolean(t.projectMcp));
    const draftInstr = projInstrDrafts[p.dir] ?? p.instr;
    const instrCount = (p.instrAgents ?? []).length;
    const skillCount = Object.keys(p.skills ?? {}).length;
    const mcpCount = Object.keys(p.servers ?? {}).length;

    return (
      <div key={p.dir} className="lib-group-item">
        <div
          className={`lib-row is-clickable${isOpen ? " is-open" : ""}`}
          onClick={() => setOpenProjectDir(isOpen ? null : p.dir)}
        >
          <span className="lib-glyph">
            <FolderGit2 size={14} />
          </span>
          <div className="lib-who">
            <div className="lib-name-line">
              <span className="lib-name">{p.name}</span>
              {p.inGit && <span className="lib-tag is-green">.git/info/exclude</span>}
              {!p.exists && <span className="lib-tag is-warn">{L("目录不存在", "Folder missing")}</span>}
            </div>
            <div className="lib-sub is-mono">{tildePath(p.dir)}</div>
          </div>
          <div className="lib-tags">
            <span className="lib-tag">
              {L(`指令 ${instrCount} · Skills ${skillCount} · MCP ${mcpCount}`, `Instr ${instrCount} · Skills ${skillCount} · MCP ${mcpCount}`)}
            </span>
          </div>
          <div className="lib-rowacts" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="lib-icon-btn is-danger"
              title={L("移除项目配置并安全清理已写入文件", "Remove project overrides and clean up synced files")}
              aria-label={L(`移除项目 ${p.name}`, `Remove project ${p.name}`)}
              disabled={busy}
              onClick={() =>
                void runMutation(() => api.deleteLibraryProject(p.dir), L(`已清理并移除项目「${p.name}」`, `Cleaned up and removed project "${p.name}"`))
              }
            >
              <Trash2 size={13} />
            </button>
          </div>
          <span className="lib-chev">
            <ChevronRight size={13} />
          </span>
        </div>

        {isOpen && (
          <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
            <div className="lib-detail-block">
              <div className="lib-detail-row-head">
                <span className="lib-lab">{L("项目专属指令（安全写回仓库 AGENTS.md / CLAUDE.md 标记块）", "Project instructions (written inside marker blocks in AGENTS.md / CLAUDE.md)")}</span>
                <AgentHandChips
                  targets={projInstrTargets}
                  selected={p.instrAgents}
                  disabled={busy}
                  onChange={(next) =>
                    void runMutation(() => api.setLibraryProjectInstr(p.dir, draftInstr, next))
                  }
                />
              </div>
              <textarea
                className="lib-textarea"
                style={{ minHeight: 110 }}
                value={draftInstr}
                placeholder={L("只适用于这个项目的规则（保留仓库原有 AGENTS.md / CLAUDE.md 内容）...", "Rules for this project only (preserves existing AGENTS.md / CLAUDE.md content)...")}
                onChange={(e) => setProjInstrDrafts((prev) => ({ ...prev, [p.dir]: e.target.value }))}
              />
              <div className="lib-detail-acts" style={{ justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="btn primary btn-sm"
                  disabled={busy || draftInstr === p.instr}
                  onClick={() =>
                    void runMutation(
                      () => api.setLibraryProjectInstr(p.dir, draftInstr, p.instrAgents),
                      L("已保存并同步项目指令", "Saved and synced project instructions"),
                    )
                  }
                >
                  {L("保存项目指令", "Save project instructions")}
                </button>
              </div>
            </div>

            <div className="lib-detail-block">
              <span className="lib-lab">{L("项目专属 Skills", "Project Skills")}</span>
              {data && data.skills.length > 0 ? (
                <div className="lib-subcard">
                  {data.skills.map((sk) => (
                    <div key={sk.name} className="lib-row is-compact">
                      <div className="lib-who">
                        <div className="lib-name">{sk.name}</div>
                      </div>
                      <AgentHandChips
                        targets={projSkillTargets}
                        selected={p.skills[sk.name] ?? []}
                        disabled={busy}
                        onChange={(next) =>
                          void runMutation(() => api.setLibraryProjectSkill(p.dir, sk.name, next))
                        }
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="lib-aside">{L("先在 Skills 页导入技能，即可按项目分发。", "Import skills in the Skills tab first to assign them per project.")}</div>
              )}
            </div>

            <div className="lib-detail-block">
              <span className="lib-lab">{L("项目专属 MCP 服务器", "Project MCP Servers")}</span>
              {data && data.mcp.length > 0 ? (
                <div className="lib-subcard">
                  {data.mcp.map((srv) => (
                    <div key={srv.name} className="lib-row is-compact">
                      <div className="lib-who">
                        <div className="lib-name">{srv.name}</div>
                      </div>
                      <AgentHandChips
                        targets={projMcpTargets}
                        selected={p.servers[srv.name] ?? []}
                        disabled={busy}
                        onChange={(next) =>
                          void runMutation(() => api.setLibraryProjectMCP(p.dir, srv.name, next))
                        }
                      />
                    </div>
                  ))}
                </div>
              ) : (
                <div className="lib-aside">{L("先在 MCP 页添加服务器，即可按项目分发。", "Add servers in the MCP tab first to assign them per project.")}</div>
              )}
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="lib-island">
      <div className="lib-topbar">
        <div className="lib-topbar-left">
          <span className="lib-topbar-title">{L("资源库", "Library")}</span>
          <div className="lib-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "instructions"}
              className={`lib-tab${tab === "instructions" ? " is-active" : ""}`}
              onClick={() => setTab("instructions")}
            >
              <BookOpen size={13} />
              <span>{L("指令集", "Instructions")}</span>
              {data && <span className="lib-tab-count">{data.instrSets.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "skills"}
              className={`lib-tab${tab === "skills" ? " is-active" : ""}`}
              onClick={() => setTab("skills")}
            >
              <Sparkles size={13} />
              <span>Skills</span>
              {data && <span className="lib-tab-count">{data.skills.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "mcp"}
              className={`lib-tab${tab === "mcp" ? " is-active" : ""}`}
              onClick={() => setTab("mcp")}
            >
              <Plug size={13} />
              <span>MCP</span>
              {data && <span className="lib-tab-count">{data.mcp.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "projects"}
              className={`lib-tab${tab === "projects" ? " is-active" : ""}`}
              onClick={() => setTab("projects")}
            >
              <FolderGit2 size={13} />
              <span>{L("项目", "Projects")}</span>
              {data && <span className="lib-tab-count">{data.projects.length}</span>}
            </button>
          </div>
        </div>

        <div className="lib-topbar-right">
          {data?.magpieDetected && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void handleOpenMagpieImport()}
              title={L("从 ~/.config/magpie 导入指令集、MCP 与 Skills", "Import instructions, MCPs, and Skills from ~/.config/magpie")}
            >
              <Download size={13} />
              <span>{L("从 Magpie 导入", "Import from Magpie")}</span>
            </button>
          )}
          <button
            type="button"
            className="btn primary btn-sm"
            disabled={busy || loading}
            onClick={() => void runMutation(() => api.syncLibrary(), L("全量同步完成", "Full sync complete"))}
          >
            <RefreshCw size={13} className={busy ? "spin" : undefined} />
            <span>{L("立即同步", "Sync now")}</span>
          </button>
        </div>
      </div>

      <div className="lib-body">
        <div className="lib-inner">
          {notice && (
            <div className={`lib-banner is-${notice.kind}`}>
              <span>{notice.text}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label={L("关闭提示", "Dismiss notice")}>
                <X size={13} />
              </button>
            </div>
          )}

          {data && data.targets.length === 0 && (
            <div className="lib-banner">
              <span>{L("尚未检测到可用的 CLI", "No available CLI detected")}</span>
              <button type="button" className="btn btn-sm" onClick={onOpenCLITools}>{L("前往安装 CLI", "Install CLI")}</button>
            </div>
          )}

          {data?.problems && data.problems.length > 0 && (
            <div className="lib-banner is-warn is-stack">
              <div className="lib-banner-head">
                <AlertTriangle size={14} />
                <span>{L(`同步提醒（${data.problems.length}）`, `Sync warnings (${data.problems.length})`)}</span>
                <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void runMutation(() => api.syncLibrary())}>{L("重试", "Retry")}</button>
              </div>
              {data.problems.map((p, idx) => (
                <div key={idx} className="lib-mono">
                  [{p.scope}/{p.kind}] {p.item ? `${p.item}: ` : ""}
                  {p.error}
                </div>
              ))}
            </div>
          )}

          {loading && !data ? (
            <div className="lib-empty">{L("正在读取本机 Agent 与资源库...", "Loading local agents and library...")}</div>
          ) : !data ? (
            <div className="lib-empty">{L("无法加载资源库", "Unable to load library")}</div>
          ) : (
            <>
              {/* ============ TAB 1: INSTRUCTIONS ============ */}
              {tab === "instructions" && (
                <>
                  <p className="lib-intro">
                    {L(
                      "写一次，开启中的指令在猫咖对话里默认生效；下方开启的 Agent 还会同步写入各自的全局指令文件（不会重复注入）。数据目录：",
                      "Write once — enabled instructions apply in Clowder chats by default, and also sync to each enabled agent's global instruction file without duplicating. Data dir: ",
                    )}
                    <span className="lib-mono">{tildePath(data.dir)}</span>
                  </p>

                  {/* Card 1: Shared instruction sets */}
                  <div className="lib-card lib-sets">
                    <div className="lib-cardhead">
                      <span className="lib-glyph">
                        <FileText size={14} />
                      </span>
                      <span className="lib-cardhead-title">{L("共享指令", "Shared Instructions")}</span>
                      <span className="lib-cardhead-note">Markdown · {isMac ? "⌘S" : "Ctrl+S"}</span>
                    </div>

                    {data.instrSets.map((s) => {
                      const isOpen = openSetId === s.id;
                      const draft = setDrafts[s.id] ?? { name: s.name, text: s.text };
                      const dirty = draft.text !== s.text || draft.name !== s.name;
                      const summary = firstContentLine(draft.text);
                      const setAgents = s.agents ?? [];
                      const enabledIds = new Set(enabledInstrTargets.map((t) => t.id));
                      const given = setAgents.filter((id) => enabledIds.has(id));
                      const coversAllEnabled =
                        enabledInstrTargets.length > 0 &&
                        ((!s.picked && given.length === 0) ||
                          enabledInstrTargets.every((t) => given.includes(t.id)));
                      // Match Magpie: only show agent hand inline when scoped to a true subset
                      const showInlineHand =
                        s.on && enabledInstrTargets.length > 0 && !coversAllEnabled;

                      return (
                        <div key={s.id} className="lib-group-item">
                          <div
                            className={`lib-row is-clickable is-stacked lib-set${isOpen ? " is-open" : ""}${s.on ? " is-on" : ""}`}
                            onClick={() => {
                              setOpenSetId(isOpen ? null : s.id);
                              setConfirmRemoveSetId(null);
                              setConfirmResetSetId(null);
                            }}
                          >
                            <div className="lib-row-main">
                              <div className="lib-who">
                                <div className="lib-name-line">
                                  <span className="lib-name">{s.name || L("默认全局指令", "Default Global Instructions")}</span>
                                </div>
                                <div className="lib-sub">{summary || L("空白", "Empty")}</div>
                              </div>

                              <div className="lib-row-end">
                                {dirty && (
                                  <div className="lib-tags">
                                    <span className="lib-tag is-warn">{L("未保存", "Unsaved")}</span>
                                  </div>
                                )}

                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={s.on}
                                  aria-label={L(`开关 ${s.name || "默认全局指令"}`, `Toggle ${s.name || "Default Global Instructions"}`)}
                                  className={`lib-switch${s.on ? " is-on" : ""}`}
                                  disabled={busy}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void runMutation(() =>
                                      api.updateLibraryInstrSet(s.id, { on: !s.on }),
                                    );
                                  }}
                                />
                                <span className="lib-chev">
                                  <ChevronRight size={13} />
                                </span>
                              </div>
                            </div>

                            {showInlineHand && (
                              <div className="lib-row-foot is-no-glyph">
                                <AgentHandChips
                                  targets={enabledInstrTargets}
                                  selected={given}
                                  instructions
                                  allAgents={!s.picked && setAgents.length === 0}
                                  disabled={busy}
                                  onChange={(next, allSelected) =>
                                    void runMutation(() =>
                                      api.updateLibraryInstrSet(s.id, {
                                        agents: allSelected ? [] : next,
                                        picked: !allSelected,
                                      }),
                                    )
                                  }
                                />
                              </div>
                            )}
                          </div>

                          {isOpen && (
                            <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
                              <div className="lib-detail-top">
                                {s.id !== "default" ? (
                                  <input
                                    className="lib-input lib-setname"
                                    value={draft.name}
                                    onChange={(e) =>
                                      setSetDrafts((prev) => ({
                                        ...prev,
                                        [s.id]: { ...draft, name: e.target.value },
                                      }))
                                    }
                                    placeholder={L("指令集名称", "Instruction set name")}
                                  />
                                ) : (
                                  <span className="lib-lab">{L(`主指令集 · ${s.lines} 行`, `Main set · ${s.lines} lines`)}</span>
                                )}
                                {s.id !== "default" && <span className="lib-lab">{L(`${s.lines} 行`, `${s.lines} lines`)}</span>}
                              </div>

                              <textarea
                                className="lib-textarea"
                                value={draft.text}
                                spellCheck={false}
                                onChange={(e) =>
                                  setSetDrafts((prev) => ({
                                    ...prev,
                                    [s.id]: { ...draft, text: e.target.value },
                                  }))
                                }
                                placeholder={L("写所有 Agent 共同遵守的规则、代码风格、工作流或人物画像...", "Write shared rules, coding style, workflows, or persona for all agents...")}
                              />

                              {s.on && enabledInstrTargets.length > 0 && (
                                <div className="lib-detail-row-head">
                                  <span className="lib-lab">
                                    {coversAllEnabled
                                      ? L("分发给下方全部已开启的 Agent", "Synced to all enabled agents below")
                                      : L(
                                          `仅分发给已点亮的 Agent（${given.length}/${enabledInstrTargets.length}）`,
                                          `Synced only to selected agents (${given.length}/${enabledInstrTargets.length})`,
                                        )}
                                  </span>
                                  <AgentHandChips
                                    targets={enabledInstrTargets}
                                    selected={given}
                                    instructions
                                    allAgents={!s.picked && setAgents.length === 0}
                                    disabled={busy}
                                    onChange={(next, allSelected) =>
                                      void runMutation(() =>
                                        api.updateLibraryInstrSet(s.id, {
                                          agents: allSelected ? [] : next,
                                          picked: !allSelected,
                                        }),
                                      )
                                    }
                                  />
                                </div>
                              )}

                              {s.id !== "default" && (
                                <div className="lib-detail-acts">
                                  {s.builtin &&
                                    (confirmResetSetId === s.id ? (
                                      <>
                                        <button
                                          type="button"
                                          className="btn primary btn-sm"
                                          disabled={busy}
                                          onClick={() => {
                                            setConfirmResetSetId(null);
                                            void runMutation(
                                              () => api.restoreLibraryBuiltinInstrSet(s.id),
                                              L(`已恢复「${s.name}」为默认模板`, `Restored "${s.name}" to default template`),
                                              { resetDrafts: true },
                                            );
                                          }}
                                        >
                                          {L("确认恢复默认模板", "Confirm restore template")}
                                        </button>
                                        <button
                                          type="button"
                                          className="btn ghost btn-sm"
                                          onClick={() => setConfirmResetSetId(null)}
                                        >
                                          {L("取消", "Cancel")}
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        className="btn ghost btn-sm"
                                        disabled={busy}
                                        onClick={() => {
                                          setConfirmRemoveSetId(null);
                                          setConfirmResetSetId(s.id);
                                        }}
                                      >
                                        <RotateCcw size={12} />
                                        <span>{L("恢复默认模板", "Restore default template")}</span>
                                      </button>
                                    ))}
                                  {confirmRemoveSetId === s.id ? (
                                    <>
                                      <button
                                        type="button"
                                        className="btn danger-fill btn-sm"
                                        disabled={busy}
                                        onClick={() => {
                                          setConfirmRemoveSetId(null);
                                          setConfirmResetSetId(null);
                                          setOpenSetId(null);
                                          void runMutation(
                                            () => api.deleteLibraryInstrSet(s.id),
                                            L(`已删除指令集「${s.name}」`, `Deleted instruction set "${s.name}"`),
                                            { resetDrafts: true },
                                          );
                                        }}
                                      >
                                        {L(`确认删除「${s.name}」及其正文`, `Confirm delete "${s.name}" and its content`)}
                                      </button>
                                      <button
                                        type="button"
                                        className="btn ghost btn-sm"
                                        onClick={() => setConfirmRemoveSetId(null)}
                                      >
                                        {L("取消", "Cancel")}
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="btn danger-ghost btn-sm"
                                      disabled={busy}
                                      onClick={() => {
                                        setConfirmResetSetId(null);
                                        setConfirmRemoveSetId(s.id);
                                      }}
                                    >
                                      {L("删除指令集", "Delete set")}
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}

                    {addingSet ? (
                      <div className="lib-row lib-setnew">
                        <input
                          className="lib-input lib-setname-grow"
                          autoFocus
                          value={newSetName}
                          onChange={(e) => setNewSetName(e.target.value)}
                          onKeyDown={async (e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === "Escape") {
                              setAddingSet(false);
                              setNewSetName("");
                            } else if (e.key === "Enter" && newSetName.trim() && !busy) {
                              const name = newSetName.trim();
                              const res = await runMutation(
                                () => api.createLibraryInstrSet({ name, text: "", on: true }),
                                L(`已创建指令集「${name}」`, `Created instruction set "${name}"`),
                              );
                              if (res) {
                                const created = res.view.instrSets.find((x) => x.name === name);
                                if (created) setOpenSetId(created.id);
                                setNewSetName("");
                                setAddingSet(false);
                              }
                            }
                          }}
                          placeholder={L("输入名称，例如：代码风格、人物画像...", "Enter a name, e.g. Coding Style, Persona...")}
                        />
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          onClick={() => {
                            setAddingSet(false);
                            setNewSetName("");
                          }}
                        >
                          {L("取消", "Cancel")}
                        </button>
                        <button
                          type="button"
                          className="btn primary btn-sm"
                          disabled={busy || !newSetName.trim()}
                          onClick={async () => {
                            const name = newSetName.trim();
                            const res = await runMutation(
                              () => api.createLibraryInstrSet({ name, text: "", on: true }),
                              L(`已创建指令集「${name}」`, `Created instruction set "${name}"`),
                            );
                            if (res) {
                              const created = res.view.instrSets.find((x) => x.name === name);
                              if (created) setOpenSetId(created.id);
                              setNewSetName("");
                              setAddingSet(false);
                            }
                          }}
                        >
                          {L("添加", "Add")}
                        </button>
                      </div>
                    ) : (
                      <div className="lib-setadd">
                        <button
                          type="button"
                          className="lib-action-link"
                          onClick={() => setAddingSet(true)}
                        >
                          <Plus size={13} />
                          <span>{L("新建指令集", "New instruction set")}</span>
                        </button>
                        {missingBuiltinTemplates.length > 0 && (
                          <div className="lib-setadd-presets">
                            <span className="lib-setadd-presets-label">{L("内置模板：", "Built-in templates:")}</span>
                            {missingBuiltinTemplates.map((tpl) => (
                              <button
                                key={tpl.id}
                                type="button"
                                className="lib-action-link is-preset"
                                disabled={busy}
                                title={tpl.summary}
                                onClick={async () => {
                                  const res = await runMutation(
                                    () => api.restoreLibraryBuiltinInstrSet(tpl.id),
                                    L(`已添加内置指令集「${tpl.name}」`, `Added built-in instruction set "${tpl.name}"`),
                                    { resetDrafts: true },
                                  );
                                  if (res) {
                                    setOpenSetId(tpl.id);
                                  }
                                }}
                              >
                                <RotateCcw size={12} />
                                <span>{tpl.name}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Section header for Agents */}
                  <div className="lib-group-head">
                    <span className="lib-group-label">Agents</span>
                    <span className="lib-group-note">
                      {activeSetNames.length > 0
                        ? L(`正在读取 ${activeSetNames.join("、")}`, `Reading ${activeSetNames.join(", ")}`)
                        : L("当前所有指令集均已关闭", "All instruction sets are currently off")}
                    </span>
                    <span className="lib-group-right">{L("只写标记块之间，保留你手写的内容", "Writes inside marker blocks only; preserves your edits")}</span>
                  </div>

                  {/* Card 2: Installed Agents list */}
                  <div className="lib-card">
                    {instrAgentGroups.length === 0 ? (
                      <div className="lib-none">{L("未检测到支持全局指令文件的本机 Agent。", "No local agents supporting global instruction files detected.")}</div>
                    ) : (
                      instrAgentGroups.map((g) => {
                        const isOn = g.ids.some((id) => (data.instrAgents ?? []).includes(id));
                        const isOpen = openAgentKey === g.key;
                        return (
                          <div key={g.key} className="lib-group-item">
                            <div
                              className={`lib-row is-clickable${isOpen ? " is-open" : ""}${isOn ? "" : " is-dim-icon"}`}
                              onClick={() => setOpenAgentKey(isOpen ? null : g.key)}
                            >
                              <AgentBrandIcon
                                id={g.primary.id}
                                name={g.primary.name}
                                size={20}
                                className="lib-row-brand"
                              />
                              <div className="lib-who">
                                <div className="lib-name-line">
                                  <span className="lib-name">{g.label}</span>
                                </div>
                                <div className="lib-sub is-mono">
                                  {tildePath(g.primary.instructionsPath)}
                                </div>
                              </div>

                              <div className="lib-tags">
                                {g.overrideExists && (
                                  <span
                                    className="lib-tag is-warn"
                                    title={L(`检测到 ${g.overridePath} 存在，会覆盖主指令文件`, `Detected ${g.overridePath}, which overrides the main instruction file`)}
                                  >
                                    {L("存在覆盖文件", "Override file")}
                                  </span>
                                )}
                                {g.ownInstrLines > 0 && (
                                  <span
                                    className="lib-tag"
                                    title={L("该文件含你自己的手写内容，猫咖会完整保留", "Contains your own handwritten notes; Clowder preserves them")}
                                  >
                                    {L(`自有 ${g.ownInstrLines} 行`, `${g.ownInstrLines} custom lines`)}
                                  </span>
                                )}
                              </div>

                              <button
                                type="button"
                                role="switch"
                                aria-checked={isOn}
                                aria-label={L(`${g.label} 同步指令`, `Sync instructions for ${g.label}`)}
                                className={`lib-switch${isOn ? " is-on" : ""}`}
                                disabled={busy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleInstrAgentGroup(g, !isOn);
                                }}
                              />
                              <span className="lib-chev">
                                <ChevronRight size={13} />
                              </span>
                            </div>

                            {isOpen && (
                              <div className="lib-detail is-agent-detail" onClick={(e) => e.stopPropagation()}>
                                {g.overrideExists && (
                                  <div className="lib-warn-box">
                                    {L(
                                      <>检测到 <span className="lib-mono">{tildePath(g.overridePath)}</span> 非空，{g.primary.name} 会优先读取该文件而忽略主文件。</>,
                                      <>Detected non-empty <span className="lib-mono">{tildePath(g.overridePath)}</span>; {g.primary.name} reads it instead of the main file.</>,
                                    )}
                                  </div>
                                )}
                                <div className="lib-aside">
                                  {L("写入位置：", "Target path: ")}<span className="lib-mono">{g.primary.instructionsPath}</span>
                                </div>
                                {g.ids.length > 1 && (
                                  <div className="lib-aside">
                                    {L(`${g.label} 共用同一份全局指令文件，开关会自动保持同步。`, `${g.label} share the same global instruction file and stay toggled together.`)}
                                  </div>
                                )}
                                {g.primary.id === "cursor" && (
                                  <div className="lib-aside">
                                    {L("Cursor 仅对位于用户主目录下的项目自动加载该规则文件。", "Cursor only auto-loads this rule file for projects inside your home directory.")}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>

                  {/* Sticky floating save bar when any instruction set has unsaved edits */}
                  {dirtyInstrSets.length > 0 && (
                    <div className="lib-savebar">
                      <span className="lib-savebar-note">
                        {L(`有 ${dirtyInstrSets.length} 处未保存的指令修改`, `${dirtyInstrSets.length} unsaved instruction edit(s)`)}
                      </span>
                      <div className="lib-savebar-acts">
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          disabled={busy}
                          onClick={handleDiscardDirtyInstructions}
                        >
                          {L("放弃", "Discard")}
                        </button>
                        <button
                          type="button"
                          className="btn primary btn-sm"
                          disabled={busy}
                          onClick={() => void handleSaveDirtyInstructions()}
                        >
                          {L("保存并同步", "Save & sync")}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              )}

              {/* ============ TAB 2: SKILLS ============ */}
              {tab === "skills" && (
                <>
                  <p className="lib-intro">
                    {L("统一存放与分发技能目录，点击下方图标可快速切换每个 Agent 的启用状态。", "Store and distribute skill directories in one place. Click agent icons below to toggle per-agent sync.")}
                  </p>

                  <div className="lib-toolbar">
                    <div className="lib-toolbar-left">
                      <SearchField
                        variant="card"
                        size="sm"
                        className="lib-search"
                        value={skillQuery}
                        onChange={setSkillQuery}
                        placeholder={L("筛选技能...", "Filter skills...")}
                      />
                      <SelectField
                        variant="filter"
                        defaultValue="all"
                        ariaLabel={L("按 Agent 筛选", "Filter by agent")}
                        value={skillAgentFilter}
                        options={[
                          { value: "all", label: L("全部 Agent", "All Agents") },
                          ...skillTargets.map((t) => ({
                            value: t.id,
                            label: L(`已分配给 ${t.name}`, `Assigned to ${t.name}`),
                          })),
                        ]}
                        onChange={setSkillAgentFilter}
                      />
                    </div>

                    <div className="lib-toolbar-right">
                      <div className="lib-tabs">
                        <button
                          type="button"
                          className={`lib-tab${data.skillMode !== "copy" ? " is-active" : ""}`}
                          disabled={busy}
                          onClick={() =>
                            void runMutation(() => api.setLibrarySkillMode("link"), L("已切换为软链分发", "Switched to symlink distribution"))
                          }
                        >
                          {L("软链", "Symlink")}
                        </button>
                        <button
                          type="button"
                          className={`lib-tab${data.skillMode === "copy" ? " is-active" : ""}`}
                          disabled={busy}
                          onClick={() =>
                            void runMutation(() => api.setLibrarySkillMode("copy"), L("已切换为复制分发", "Switched to copy distribution"))
                          }
                        >
                          {L("复制", "Copy")}
                        </button>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setAddingSkill((v) => !v)}
                      >
                        <Plus size={13} />
                        <span>{L("导入技能", "Import skill")}</span>
                      </button>
                    </div>
                  </div>

                  {addingSkill && (
                    <div className="lib-card">
                      <div className="lib-find-row">
                        <input
                          className="lib-find-input"
                          autoFocus
                          value={skillSource}
                          onChange={(e) => setSkillSource(e.target.value)}
                          placeholder={L("输入本地技能目录路径 或 GitHub 仓库（如 owner/repo）...", "Enter a local skill directory or GitHub repo (e.g. owner/repo)...")}
                        />
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          onClick={async () => {
                            try {
                              const r = await api.pickFolder();
                              if (r.path) setSkillSource(r.path);
                            } catch {
                              // user cancelled
                            }
                          }}
                        >
                          <FolderPlus size={13} />
                          <span>{L("选目录", "Browse")}</span>
                        </button>
                        <button
                          type="button"
                          className="btn primary btn-sm"
                          disabled={busy || !skillSource.trim()}
                          onClick={async () => {
                            const res = await runMutation(
                              () =>
                                api.importLibrarySkills(skillSource.trim(), [], true),
                              L("技能导入并同步完成", "Skill imported and synced"),
                            );
                            if (res) {
                              setSkillSource("");
                              setAddingSkill(false);
                            }
                          }}
                        >
                          {L("导入", "Import")}
                        </button>
                      </div>
                    </div>
                  )}

                  {filteredSkills.length === 0 ? (
                    <div className="lib-empty">
                      <b>{data.skills.length === 0 ? L("还没有技能", "No skills yet") : L("没有匹配的技能", "No matching skills")}</b>
                      <p>
                        {data.skills.length === 0
                          ? L("点击上方「导入技能」添加本地或 GitHub 技能，或直接从 Magpie 导入。", "Click \"Import skill\" above to add local or GitHub skills, or import from Magpie.")
                          : L("换个关键词或清空 Agent 筛选试试。", "Try another keyword or clear the agent filter.")}
                      </p>
                    </div>
                  ) : (
                    <div className="lib-card">
                      {filteredSkills.map((sk) => (
                        <div key={sk.name} className="lib-row is-stacked lib-skill-row">
                          <div className="lib-row-main">
                            <span className="lib-glyph">
                              <Sparkles size={13} />
                            </span>
                            <div className="lib-who">
                              <div className="lib-name-line">
                                <button
                                  type="button"
                                  className="lib-name-btn"
                                  title={sk.name}
                                  onClick={async () => {
                                    try {
                                      const res = await api.getLibrarySkillContent(sk.name);
                                      setSkillPreview(res);
                                    } catch {
                                      setNotice({ kind: "warn", text: L(`技能 ${sk.name} 没有 SKILL.md`, `Skill ${sk.name} has no SKILL.md`) });
                                    }
                                  }}
                                >
                                  {sk.name}
                                </button>
                                {sk.source && <span className="lib-tag">{sk.source}</span>}
                              </div>
                              {sk.description && (
                                <div className="lib-sub is-clamp2">{sk.description}</div>
                              )}
                            </div>

                            <div className="lib-row-end">
                              <div className="lib-rowacts">
                                <button
                                  type="button"
                                  className="lib-icon-btn"
                                  title={L("查看 SKILL.md", "View SKILL.md")}
                                  aria-label={L(`查看 ${sk.name} 的 SKILL.md`, `View SKILL.md for ${sk.name}`)}
                                  onClick={async () => {
                                    try {
                                      setSkillPreview(await api.getLibrarySkillContent(sk.name));
                                    } catch {
                                      setNotice({ kind: "warn", text: L(`技能 ${sk.name} 没有 SKILL.md`, `Skill ${sk.name} has no SKILL.md`) });
                                    }
                                  }}
                                >
                                  <FileText size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="lib-icon-btn is-danger"
                                  title={L("删除技能（自动备份）", "Delete skill (auto-backed up)")}
                                  aria-label={L(`删除技能 ${sk.name}`, `Delete skill ${sk.name}`)}
                                  disabled={busy}
                                  onClick={() =>
                                    void runMutation(
                                      () => api.deleteLibrarySkill(sk.name),
                                      L(`已删除技能「${sk.name}」`, `Deleted skill "${sk.name}"`),
                                    )
                                  }
                                >
                                  <Trash2 size={13} />
                                </button>
                              </div>
                            </div>
                          </div>

                          <div className="lib-row-foot">
                            <AgentHandChips
                              targets={skillTargets}
                              selected={sk.agents}
                              allAgents={Boolean(sk.allAgents)}
                              disabled={busy}
                              onChange={(next, all) =>
                                void runMutation(() => api.setLibrarySkillAgents(sk.name, next, all))
                              }
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* ============ TAB 3: MCP SERVERS ============ */}
              {tab === "mcp" && (() => {
                const routerView = data.mcpRouter;
                const routerEnabled = Boolean(routerView?.enabled);
                const routerAgents = routerView?.agents ?? {};
                const nativeLazy = routerView?.nativeLazy ?? {};
                const serverTools = routerView?.serverTools ?? {};
                const activeServers = data.mcp.filter((m) => !m.disabled);
                const routedServers = activeServers.filter((m) => effectiveRouteMode(m) === "router");
                const directServers = activeServers.filter((m) => effectiveRouteMode(m) === "direct");
                const cachedRoutedTools = routedServers.reduce(
                  (sum, m) => sum + (serverTools[m.name]?.toolCount ?? 0),
                  0,
                );
                const onDemandGroupCount = mcpTargetGroups.filter(
                  (g) => (routerAgents[g.primary.id] ?? "ondemand") === "ondemand",
                ).length;

                if (routerSubpage && routerEnabled) {
                  return (
                    <>
                      <div className="lib-subpage-head">
                        <button
                          type="button"
                          className="lib-subpage-back"
                          onClick={() => setRouterSubpage(false)}
                        >
                          <ChevronLeft size={14} />
                          <span>MCP</span>
                        </button>
                        <span className="lib-subpage-crumb">/</span>
                        <span className="lib-subpage-title">{L("按端路由策略", "Per-Agent Routing")}</span>
                        <span className="lib-group-right">
                          <button
                            type="button"
                            className="btn ghost btn-sm"
                            disabled={busy}
                            onClick={() =>
                              void runMutation(
                                () => api.resetLibraryMCPRouterAgents(),
                                L("已恢复推荐默认策略", "Reset agent routing to defaults"),
                              )
                            }
                          >
                            {L("恢复推荐默认", "Reset defaults")}
                          </button>
                        </span>
                      </div>

                      <p className="lib-intro" style={{ marginTop: 0 }}>
                        {L(
                          "决定每个本机 CLI 如何接收库内 MCP：无原生懒加载的端推荐「按需搜索」，只暴露 find_tools + call_tool；自带懒加载的端可选「聚合透传」或「全部直连」。",
                          "Choose how each local CLI receives library MCPs: CLIs without native lazy loading work best with On-Demand (find_tools + call_tool); lazy-loading CLIs can use Passthrough or Direct.",
                        )}
                      </p>

                      <div className="lib-card">
                        {mcpTargetGroups.length === 0 ? (
                          <div className="lib-empty">
                            <b>{L("未检测到支持 MCP 的本机 CLI", "No MCP-capable local CLIs detected")}</b>
                          </div>
                        ) : (
                          mcpTargetGroups.map((g) => {
                            const id = g.primary.id;
                            const mode = (routerAgents[id] as "ondemand" | "passthrough" | "direct" | undefined) ??
                              (nativeLazy[id] ? "passthrough" : "ondemand");
                            const isLazy = Boolean(nativeLazy[id]);
                            const assigned = activeServers.filter(
                              (s) => s.allAgents || g.ids.some((gid) => s.agents.includes(gid)),
                            );
                            const routedForAgent = mode === "direct" ? [] : assigned.filter((s) => effectiveRouteMode(s) === "router");
                            const directForAgent = mode === "direct" ? assigned : assigned.filter((s) => effectiveRouteMode(s) === "direct");
                            const configEntries = directForAgent.length + (routedForAgent.length > 0 ? 1 : 0);
                            const knownTools = routedForAgent.reduce((sum, s) => sum + (serverTools[s.name]?.toolCount ?? 0), 0);

                            return (
                              <div key={g.key} className="lib-row">
                                <span className="lib-glyph" style={{ background: "transparent" }}>
                                  <AgentBrandIcon
                                    id={id}
                                    name={g.primary.name}
                                    iconUrl={g.primary.iconUrl}
                                    size={18}
                                  />
                                </span>
                                <div className="lib-who">
                                  <div className="lib-name-line">
                                    <span className="lib-name">{g.label}</span>
                                    <span className="lib-tag">
                                      {isLazy
                                        ? L("原生懒加载", "Native lazy-load")
                                        : L("全量注入工具定义", "Full schema injection")}
                                    </span>
                                  </div>
                                  <div className="lib-sub">
                                    {mode === "direct"
                                      ? L(
                                          `写入 ${configEntries} 条直连配置`,
                                          `Writes ${configEntries} direct entry(s)`,
                                        )
                                      : L(
                                          `写入 ${configEntries} 条配置 · 聚合 ${routedForAgent.length} 服务${knownTools > 0 ? `（${knownTools} 工具）` : ""}${directForAgent.length > 0 ? ` · 直连 ${directForAgent.length} 服务` : ""}`,
                                          `Writes ${configEntries} entry(s) · ${routedForAgent.length} routed${knownTools > 0 ? ` (${knownTools} tools)` : ""}${directForAgent.length > 0 ? ` · ${directForAgent.length} direct` : ""}`,
                                        )}
                                  </div>
                                </div>
                                <div className="lib-row-end">
                                  <div
                                    className="seg seg-sm"
                                    role="radiogroup"
                                    aria-label={L(`${g.label} 路由策略`, `${g.label} routing mode`)}
                                  >
                                    {(
                                      [
                                        { id: "ondemand", label: L("按需搜索", "On-demand") },
                                        { id: "passthrough", label: L("聚合透传", "Passthrough") },
                                        { id: "direct", label: L("全部直连", "Direct") },
                                      ] as const
                                    ).map((opt) => (
                                      <button
                                        key={opt.id}
                                        type="button"
                                        disabled={busy}
                                        className={`seg-btn${mode === opt.id ? " is-active" : ""}`}
                                        onClick={() =>
                                          void runMutation(() => api.setLibraryMCPRouterAgentMode(id, opt.id))
                                        }
                                      >
                                        {opt.label}
                                      </button>
                                    ))}
                                  </div>
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </>
                  );
                }

                return (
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
                          <RefreshCw size={12} className={routerRefreshing ? "spin" : undefined} />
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
              })()}

              {/* ============ TAB 4: PROJECTS ============ */}
              {tab === "projects" && (
                <>
                  <p className="lib-intro">
                    {L(
                      <>为指定仓库配置项目级指令、Skills 与 MCP；新建的文件与链接自动写入 <span className="lib-mono">.git/info/exclude</span>，绝不污染项目 Git 历史。</>,
                      <>Configure per-repo instructions, Skills, and MCPs. Generated files and symlinks are added to <span className="lib-mono">.git/info/exclude</span> automatically without touching Git history.</>,
                    )}
                  </p>

                  <div className="lib-card">
                    <div className="lib-find-row">
                      <input
                        className="lib-find-input"
                        value={projPathInput}
                        onChange={(e) => setProjPathInput(e.target.value)}
                        placeholder={L("输入本机项目绝对路径...", "Enter absolute local project path...")}
                      />
                      <button
                        type="button"
                        className="btn ghost btn-sm"
                        onClick={async () => {
                          try {
                            const r = await api.pickFolder();
                            if (r.path) setProjPathInput(r.path);
                          } catch {
                            // user cancelled
                          }
                        }}
                      >
                        <FolderPlus size={13} />
                        <span>{L("选目录", "Browse")}</span>
                      </button>
                      <button
                        type="button"
                        className="btn primary btn-sm"
                        disabled={busy || !projPathInput.trim()}
                        onClick={async () => {
                          const dir = projPathInput.trim();
                          const res = await runMutation(() => api.addLibraryProject(dir), L("已添加项目", "Project added"));
                          if (res) {
                            setOpenProjectDir(dir);
                            setProjPathInput("");
                          }
                        }}
                      >
                        {L("添加项目", "Add project")}
                      </button>
                    </div>

                    {workspaceProjects.filter((wp) => !data.projects.some((lp) => lp.dir === wp.path))
                      .length > 0 && (
                      <div className="lib-quick-row">
                        <span className="lib-lab">{L("从猫咖项目快选：", "Quick add from Clowder projects:")}</span>
                        {workspaceProjects
                          .filter((wp) => !data.projects.some((lp) => lp.dir === wp.path))
                          .map((wp) => (
                            <button
                              key={wp.id}
                              type="button"
                              className="lib-quick-pill"
                              disabled={busy}
                              onClick={async () => {
                                const res = await runMutation(
                                  () => api.addLibraryProject(wp.path),
                                  L(`已加入项目「${wp.name}」`, `Added project "${wp.name}"`),
                                );
                                if (res) setOpenProjectDir(wp.path);
                              }}
                            >
                              <Plus size={11} />
                              <span>{wp.name}</span>
                            </button>
                          ))}
                      </div>
                    )}
                  </div>

                  {data.projects.length === 0 ? (
                    <div className="lib-empty">
                      <b>{L("还没有配置项目级覆盖", "No project overrides yet")}</b>
                      <p>{L("可从上方快选猫咖项目，或直接输入任意本机仓库目录。", "Pick a Clowder project above or enter any local repo directory.")}</p>
                    </div>
                  ) : (
                    <div className="lib-card">{data.projects.map(renderProjectRow)}</div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>

      {/* MCP Add / Edit Modal (Magpie sheet style) */}
      {mcpFormOpen && (
        <div className="lib-modal-scrim" onClick={() => setMcpFormOpen(false)}>
          <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
            <div className="lib-modal-head">
              <span className="lib-modal-title">
                {mcpEditingName ? L(`编辑 MCP · ${mcpEditingName}`, `Edit MCP · ${mcpEditingName}`) : L("添加 MCP 服务器", "Add MCP Server")}
              </span>
              <button type="button" className="lib-icon-btn" onClick={() => setMcpFormOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body">
              <div className="lib-form-grid">
                <div className="lib-field">
                  <label>{L("名称", "Name")}</label>
                  <input
                    className="lib-input"
                    value={mcpName}
                    disabled={Boolean(mcpEditingName)}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder={L("例如：chrome-devtools", "e.g. chrome-devtools")}
                  />
                </div>
                <div className="lib-field">
                  <label>{L("传输方式", "Transport")}</label>
                  <SelectField
                    variant="field"
                    ariaLabel={L("传输方式", "Transport")}
                    value={mcpTransport}
                    options={getMcpTransportOptions(L)}
                    onChange={setMcpTransport}
                  />
                </div>

                {mcpTransport === "stdio" ? (
                  <>
                    <div className="lib-field is-full">
                      <label>{L("命令（command）", "Command")}</label>
                      <input
                        className="lib-input is-mono-input"
                        value={mcpCommand}
                        onChange={(e) => setMcpCommand(e.target.value)}
                        placeholder={L("npx 或 /usr/local/bin/obscura", "npx or /usr/local/bin/obscura")}
                      />
                    </div>
                    <div className="lib-field">
                      <label>{L("参数（每行一个 arg）", "Arguments (one per line)")}</label>
                      <textarea
                        className="lib-textarea"
                        style={{ minHeight: 84 }}
                        value={mcpArgsText}
                        onChange={(e) => setMcpArgsText(e.target.value)}
                        placeholder={"-y\nchrome-devtools-mcp@latest"}
                      />
                    </div>
                    <div className="lib-field">
                      <label>{L("环境变量（每行 KEY=VALUE）", "Environment (KEY=VALUE per line)")}</label>
                      <textarea
                        className="lib-textarea"
                        style={{ minHeight: 84 }}
                        value={mcpEnvText}
                        onChange={(e) => setMcpEnvText(e.target.value)}
                        placeholder={"DO_NOT_TRACK=1\nAPI_KEY=${API_KEY}"}
                      />
                    </div>
                  </>
                ) : (
                  <>
                    <div className="lib-field is-full">
                      <label>{L("服务器 URL", "Server URL")}</label>
                      <input
                        className="lib-input is-mono-input"
                        value={mcpURL}
                        onChange={(e) => setMcpURL(e.target.value)}
                        placeholder="https://example.com/mcp"
                      />
                    </div>
                    <div className="lib-field is-full">
                      <label>{L("请求头（每行 KEY=VALUE）", "Headers (KEY=VALUE per line)")}</label>
                      <textarea
                        className="lib-textarea"
                        style={{ minHeight: 72 }}
                        value={mcpHeadersText}
                        onChange={(e) => setMcpHeadersText(e.target.value)}
                        placeholder="Authorization=Bearer ${TOKEN}"
                      />
                    </div>
                  </>
                )}

                <div className="lib-field is-full">
                  <label>{L("备注（可选）", "Note (optional)")}</label>
                  <input
                    className="lib-input"
                    value={mcpNote}
                    onChange={(e) => setMcpNote(e.target.value)}
                    placeholder={L("说明这个 MCP 用来做什么...", "Describe what this MCP does...")}
                  />
                </div>

                <div className="lib-field is-full">
                  <label>{L("分发给哪些 Agent", "Assign to agents")}</label>
                  <AgentHandChips
                    variant="bar"
                    targets={mcpTargets}
                    selected={mcpScope.agents}
                    allAgents={mcpScope.allAgents}
                    onChange={(agents, all) => setMcpScope({ agents, allAgents: Boolean(all) })}
                  />
                </div>
              </div>
            </div>
            <div className="lib-modal-foot is-split">
              <label className="lib-check-label">
                <input
                  type="checkbox"
                  checked={mcpLocal}
                  onChange={(e) => setMcpLocal(e.target.checked)}
                />
                <span>{L("仅本机有效（local）", "Local only")}</span>
              </label>
              <div className="lib-modal-foot-acts">
                <button type="button" className="btn ghost btn-sm" onClick={() => setMcpFormOpen(false)}>
                  {L("取消", "Cancel")}
                </button>
                <button
                  type="button"
                  className="btn primary btn-sm"
                  disabled={busy || !mcpName.trim()}
                  onClick={() => void handleSaveMCP()}
                >
                  {L("保存并同步", "Save & sync")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Skill SKILL.md Preview Modal */}
      {skillPreview && (
        <div className="lib-modal-scrim" onClick={() => setSkillPreview(null)}>
          <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
            <div className="lib-modal-head">
              <span className="lib-modal-title">{skillPreview.name} · SKILL.md</span>
              <button type="button" className="lib-icon-btn" onClick={() => setSkillPreview(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body">
              <pre className="lib-pre">{skillPreview.content}</pre>
            </div>
          </div>
        </div>
      )}

      {/* Clowder Browser Guided Install Modal */}
      {browserGuideOpen &&
        (() => {
          const isMac = isMacPlatform();
          const fileMgrName = isMac ? L("访达", "Finder") : L("文件夹", "Folder");
          const shortcutOpenUrl = isMac ? L("⌘L → ⌘V → 回车", "⌘L → ⌘V → Enter") : L("Ctrl+L → Ctrl+V → 回车", "Ctrl+L → Ctrl+V → Enter");
          const detected = browserStatus?.detectedBrowsers ?? [];
          const activeBrowser =
            detected.find((b) => b.id === selectedBrowserId) ?? detected[0] ?? null;
          const targetId = activeBrowser?.id || browserOpenResult?.browserId || "";
          const targetName = activeBrowser?.name || browserOpenResult?.browserName || L("浏览器", "Browser");
          const targetUrl =
            activeBrowser?.extensionsUrl ||
            browserOpenResult?.extensionsUrl ||
            "chrome://extensions";
          const matchedOpenRes =
            browserOpenResult &&
            (!targetId || !browserOpenResult.browserId || browserOpenResult.browserId === targetId)
              ? browserOpenResult
              : null;
          const openedDirectly = Boolean(matchedOpenRes?.openedExtensionsPage);
          const copiedAutomatically = Boolean(matchedOpenRes?.copiedUrl);

          const openTargetBrowserAndFolder = async () => {
            try {
              await navigator.clipboard.writeText(targetUrl);
            } catch {
              // Backend also copies via pbcopy / clip when needed
            }
            try {
              const res = await api.openBrowserChrome({
                revealFolder: true,
                activateOnFallback: true,
                browserId: targetId || undefined,
                browserHint: detectClientBrowserHint(),
              });
              setBrowserStatus(res.status);
              setBrowserOpenResult(res.openResult ?? null);
            } catch (e) {
              setNotice({
                kind: "err",
                text: e instanceof Error ? e.message : String(e),
              });
            }
          };

          const revealFolderOnly = async () => {
            try {
              const res = await api.openBrowserChrome({
                openBrowser: false,
                revealFolder: true,
              });
              setBrowserStatus(res.status);
            } catch (e) {
              setNotice({
                kind: "err",
                text: e instanceof Error ? e.message : String(e),
              });
            }
          };

          return (
            <div className="lib-modal-scrim" onClick={() => setBrowserGuideOpen(false)}>
              <div
                className="lib-modal"
                style={{ width: "min(520px, 100%)" }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="lib-modal-head">
                  <span className="lib-modal-title">{L("安装 Clowder Browser 扩展", "Install Clowder Browser Extension")}</span>
                  <button
                    type="button"
                    className="lib-icon-btn"
                    onClick={() => setBrowserGuideOpen(false)}
                  >
                    <X size={15} />
                  </button>
                </div>
                <div className="lib-modal-body lib-guide-steps">
                  {detected.length > 0 && (
                    <div className="lib-guide-browsers">
                      <span className="lib-guide-browsers-label">{L("目标浏览器", "Target browser")}</span>
                      <div className="lib-guide-browsers-list">
                        {detected.map((b) => {
                          const isSelected = activeBrowser?.id === b.id;
                          return (
                            <button
                              key={b.id}
                              type="button"
                              className={`lib-guide-browser-btn${isSelected ? " is-active" : ""}`}
                              onClick={() => {
                                setSelectedBrowserId(b.id);
                                if (browserOpenResult?.browserId !== b.id) {
                                  setBrowserOpenResult(null);
                                }
                              }}
                            >
                              {b.running && <span className="lib-guide-running-dot" />}
                              <span>{b.name}</span>
                              {b.running && <span className="lib-guide-browser-meta">{L("运行中", "Running")}</span>}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="lib-guide-step is-done">
                    <span className="lib-step-badge is-done">
                      <Check size={12} />
                    </span>
                    <div className="lib-guide-step-body">
                      <div className="lib-guide-step-title">{L("已释放扩展并写入各 Agent 的 MCP 配置", "Extension extracted and MCP config synced to agents")}</div>
                      <div className="lib-guide-inline-row">
                        <span className="lib-aside">
                          {L("目录：", "Directory: ")}
                          <span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>
                        </span>
                        {browserStatus?.extensionDir && (
                          <button
                            type="button"
                            className="lib-guide-copy-link"
                            onClick={() => void copyGuideText(browserStatus.extensionDir, "dir")}
                          >
                            {guideCopiedKey === "dir" ? (
                              <>
                                <Check size={11} />
                                <span>{L("已复制路径", "Path copied")}</span>
                              </>
                            ) : (
                              <>
                                <Copy size={11} />
                                <span>{L("复制路径", "Copy path")}</span>
                              </>
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  <div className={`lib-guide-step${browserStatus?.connected ? " is-done" : ""}`}>
                    <span className={`lib-step-badge${browserStatus?.connected ? " is-done" : ""}`}>
                      {browserStatus?.connected ? <Check size={12} /> : "2"}
                    </span>
                    <div className="lib-guide-step-body">
                      <div className="lib-guide-step-title">
                        {openedDirectly
                          ? L(`在 ${targetName} 扩展页拖入文件夹`, `Drag the folder onto ${targetName}'s extensions page`)
                          : L(`在 ${targetName} 打开扩展页并拖入文件夹`, `Open ${targetName}'s extensions page and drag the folder in`)}
                      </div>
                      {openedDirectly ? (
                        <div className="lib-aside">
                          {L(
                            <>
                              已在 {targetName} 打开{" "}
                              <span className="lib-mono">{targetUrl}</span> 并弹出{fileMgrName}。
                              开启右上角「开发者模式」，将{" "}
                              <span className="lib-mono">Clowder Browser Extension</span>{" "}
                              文件夹直接拖进浏览器窗口即可。
                            </>,
                            <>
                              Opened <span className="lib-mono">{targetUrl}</span> in {targetName} and revealed {fileMgrName}.
                              Enable Developer Mode in the top right, then drag the{" "}
                              <span className="lib-mono">Clowder Browser Extension</span> folder into the browser window.
                            </>,
                          )}
                        </div>
                      ) : (
                        <>
                          <div className="lib-guide-url-bar">
                            <span className="lib-mono lib-guide-url-text">{targetUrl}</span>
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => void copyGuideText(targetUrl, "url")}
                            >
                              {guideCopiedKey === "url" || copiedAutomatically ? (
                                <>
                                  <Check size={12} />
                                  <span>{guideCopiedKey === "url" ? L("已复制", "Copied") : L("已自动复制", "Auto-copied")}</span>
                                </>
                              ) : (
                                <>
                                  <Copy size={12} />
                                  <span>{L("复制地址", "Copy URL")}</span>
                                </>
                              )}
                            </button>
                          </div>
                          <div className="lib-aside">
                            {L(
                              <>
                                点下方按钮打开文件夹并切到 {targetName}，地址栏粘贴回车（
                                <span className="lib-mono">{shortcutOpenUrl}</span>
                                ），开启右上角「开发者模式」，再把{" "}
                                <span className="lib-mono">Clowder Browser Extension</span>{" "}
                                文件夹拖进去即可。
                              </>,
                              <>
                                Click below to open the folder and switch to {targetName}. Paste in the address bar (
                                <span className="lib-mono">{shortcutOpenUrl}</span>
                                ), enable Developer Mode in the top right, then drag the{" "}
                                <span className="lib-mono">Clowder Browser Extension</span> folder into the page.
                              </>,
                            )}
                          </div>
                        </>
                      )}
                      <div className="lib-detail-acts" style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className={`btn btn-sm${openedDirectly ? "" : " primary"}`}
                          onClick={() => void openTargetBrowserAndFolder()}
                        >
                          <ExternalLink size={12} />
                          <span>
                            {openedDirectly
                              ? L(`再次打开 ${targetName} 与${fileMgrName}`, `Reopen ${targetName} & ${fileMgrName}`)
                              : L(`切到 ${targetName} 并打开${fileMgrName}`, `Switch to ${targetName} & open ${fileMgrName}`)}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="btn ghost btn-sm"
                          onClick={() => void revealFolderOnly()}
                        >
                          <FolderOpen size={12} />
                          <span>{L("仅打开文件夹", "Open folder only")}</span>
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className={`lib-guide-step${browserStatus?.connected ? " is-done" : ""}`}>
                    <span className={`lib-step-badge${browserStatus?.connected ? " is-done" : ""}`}>
                      {browserStatus?.connected ? <Check size={12} /> : "3"}
                    </span>
                    <div className="lib-guide-step-body">
                      <div className="lib-guide-step-title">
                        {browserStatus?.connected
                          ? L(
                              `已连接 ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ")}，可以开始使用了`,
                              `Connected to ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ")} — ready to use`,
                            )
                          : L("正在自动检测浏览器扩展连接…", "Waiting for browser extension connection…")}
                      </div>
                      <div className="lib-aside">
                        {browserStatus?.connected
                          ? L("Agent 打开的页面会自动归入 Clowder 标签组并在空闲或退出时自动关闭。", "Tabs opened by agents stay in a Clowder tab group and close automatically when idle or done.")
                          : L("拖入完成后无需刷新，这里会自动亮绿灯。", "Once dropped in, this indicator turns green automatically.")}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="lib-modal-foot">
                  <button
                    type="button"
                    className={`btn btn-sm${browserStatus?.connected ? " primary" : ""}`}
                    onClick={() => setBrowserGuideOpen(false)}
                  >
                    {browserStatus?.connected ? L("完成", "Done") : L("稍后再装", "Install later")}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}

      {/* Clowder Browser Uninstall Modal */}
      {browserUninstallModal && (
        <div className="lib-modal-scrim" onClick={() => setBrowserUninstallModal(null)}>
          <div
            className="lib-modal"
            style={{ width: "min(460px, 100%)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="lib-modal-head">
              <span className="lib-modal-title">{L("卸载 Clowder Browser", "Uninstall Clowder Browser")}</span>
              <button
                type="button"
                className="lib-icon-btn"
                onClick={() => setBrowserUninstallModal(null)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div className="lib-summary-box">
                <div>{L("• 关闭所有由 Agent 打开的托管标签页", "• Close all managed tabs opened by agents")}</div>
                <div>{L("• 从资源库及所有本机 Agent 配置中安全撤回 clowder-browser", "• Safely remove clowder-browser from Library and all local agent configs")}</div>
              </div>
              <label className="lib-check-label">
                <input
                  type="checkbox"
                  checked={browserUninstallModal.removeFolder}
                  onChange={(e) =>
                    setBrowserUninstallModal((prev) =>
                      prev ? { ...prev, removeFolder: e.target.checked } : null,
                    )
                  }
                />
                <span>
                  {L(
                    <>同时删除本地扩展目录（<span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>）</>,
                    <>Also delete local extension folder (<span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>)</>,
                  )}
                </span>
              </label>
              <label className="lib-check-label">
                <input
                  type="checkbox"
                  checked={browserUninstallModal.openChrome}
                  onChange={(e) =>
                    setBrowserUninstallModal((prev) =>
                      prev ? { ...prev, openChrome: e.target.checked } : null,
                    )
                  }
                />
                <span>{L("在 Chrome 中定位该扩展详情页，方便点「移除」彻底清理", "Open the extension page in Chrome so you can click Remove")}</span>
              </label>
            </div>
            <div className="lib-modal-foot">
              <button
                type="button"
                className="btn ghost btn-sm"
                onClick={() => setBrowserUninstallModal(null)}
              >
                {L("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn danger-fill btn-sm"
                disabled={busy}
                onClick={() => void handleConfirmUninstallBrowser()}
              >
                {L("确认卸载", "Confirm uninstall")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Built-in Clowder Web Search Master-Detail Config Modal */}
      <WebSearchConfigModal
        open={webSearchOpen}
        status={webSearchStatus}
        config={webSearchDraft}
        saving={webSearchSaving}
        onSaveConfig={handleSaveWebSearchConfig}
        onClose={() => setWebSearchOpen(false)}
      />

      {/* Magpie Import & Takeover Confirmation Modal */}
      {magpieModal && (
        <div className="lib-modal-scrim" onClick={() => setMagpieModal(null)}>
          <div
            className="lib-modal"
            style={{ width: "min(480px, 100%)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="lib-modal-head">
              <span className="lib-modal-title">{L("从 Magpie 导入并接管资源库", "Import & Take Over Library from Magpie")}</span>
              <button type="button" className="lib-icon-btn" onClick={() => setMagpieModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: "0.92857rem" }}>
                {L(
                  <>已扫描 <span className="lib-mono">{tildePath(magpieModal.preview?.sourceDir)}</span>：</>,
                  <>Scanned <span className="lib-mono">{tildePath(magpieModal.preview?.sourceDir)}</span>:</>,
                )}
              </div>
              <div className="lib-summary-box">
                <div>{L(`• 指令集：${magpieModal.preview?.setsImported ?? 0} 套`, `• Instruction sets: ${magpieModal.preview?.setsImported ?? 0}`)}</div>
                <div>{L(`• MCP 服务器：${magpieModal.preview?.mcpImported ?? 0} 个`, `• MCP servers: ${magpieModal.preview?.mcpImported ?? 0}`)}</div>
                <div>{L(`• Skills：${magpieModal.preview?.skillsImported ?? 0} 个`, `• Skills: ${magpieModal.preview?.skillsImported ?? 0}`)}</div>
                <div>{L(`• 项目配置：${magpieModal.preview?.projectsImported ?? 0} 个`, `• Project configs: ${magpieModal.preview?.projectsImported ?? 0}`)}</div>
              </div>
              <label className="lib-check-label" style={{ alignItems: "flex-start" }}>
                <input
                  type="checkbox"
                  style={{ marginTop: 3 }}
                  checked={magpieModal.takeover}
                  onChange={(e) =>
                    setMagpieModal((prev) => (prev ? { ...prev, takeover: e.target.checked } : null))
                  }
                />
                <span>
                  {L(
                    "导入后立即执行一次接管同步（原地替换旧的 Magpie 标记块与软链，保留各 Agent 自有配置，修改前自动备份）",
                    "Run a takeover sync right after import (replaces old Magpie marker blocks and symlinks in place while preserving each agent's own settings, backed up first)",
                  )}
                </span>
              </label>
            </div>
            <div className="lib-modal-foot">
              <button type="button" className="btn ghost btn-sm" onClick={() => setMagpieModal(null)}>
                {L("取消", "Cancel")}
              </button>
              <button
                type="button"
                className="btn primary btn-sm"
                onClick={() => void handleConfirmMagpieImport()}
              >
                {L("确认导入", "Confirm import")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
