import {
  AlertTriangle,
  BookOpen,
  Brain,
  Check,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileText,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Globe,
  Pencil,
  Plug,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  api,
  type BrowserOpenResult,
  type BrowserStatus,
  type LibraryDiscoveredMCP,
  type LibraryImportMagpieResult,
  type LibraryMCPServer,
  type LibraryProject,
  type LibraryViewData,
  type MemoryStatus,
  type Project,
  type WebSearchConfig,
  type WebSearchStatus,
} from "../lib/api";
import { isImeComposing } from "../lib/ime";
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
import "./LibraryView.css";
import "./LibraryModals.css";

type LibraryTab = "instructions" | "skills" | "mcp" | "projects";

interface LibraryViewProps {
  workspaceProjects: Project[];
  onSummaryChange?: (count: number) => void;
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

export function LibraryView({ workspaceProjects, onSummaryChange }: LibraryViewProps) {
  const cachedView = getCached<LibraryViewData>(VIEW_CACHE_KEYS.library) ?? null;
  const cachedBrowserStatus = getCached<BrowserStatus>(VIEW_CACHE_KEYS.browserStatus) ?? null;
  const cachedWebSearchStatus = getCached<WebSearchStatus>(VIEW_CACHE_KEYS.webSearchStatus) ?? null;
  const cachedMemoryStatus = getCached<MemoryStatus>(VIEW_CACHE_KEYS.memoryStatus) ?? null;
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
  const [mcpAgents, setMcpAgents] = useState<string[]>([]);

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

  // Built-in Clowder Memory MCP status (independent memory.db, auto-dream off by default)
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus | null>(cachedMemoryStatus);
  const [confirmUninstallMemory, setConfirmUninstallMemory] = useState(false);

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

  const load = useCallback(async () => {
    if (!getCached<LibraryViewData>(VIEW_CACHE_KEYS.library)) {
      setLoading(true);
    }
    try {
      const v = await fetchCached(VIEW_CACHE_KEYS.library, () => api.getLibrary());
      applyView(v);
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setLoading(false);
    }
  }, [applyView]);

  useEffect(() => {
    void load();
  }, [load]);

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

  const refreshMemoryStatus = useCallback(async () => {
    try {
      const st = await fetchCached(
        VIEW_CACHE_KEYS.memoryStatus,
        () => api.getMemoryStatus(),
      );
      setMemoryStatus(st);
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
    if (memoryStatus) {
      setCached(VIEW_CACHE_KEYS.memoryStatus, memoryStatus);
    }
  }, [memoryStatus]);

  useEffect(() => {
    if (tab !== "mcp" && !browserGuideOpen) return;
    void refreshBrowserStatus(!browserStatus);
    if (tab === "mcp") {
      void refreshWebSearchStatus(!webSearchStatus);
      void refreshMemoryStatus();
    }
    const intervalMs = browserGuideOpen ? 1500 : 5000;
    const id = window.setInterval(() => void refreshBrowserStatus(false), intervalMs);
    return () => window.clearInterval(id);
  }, [
    tab,
    browserGuideOpen,
    refreshBrowserStatus,
    refreshWebSearchStatus,
    refreshMemoryStatus,
  ]);

  const handleEnableBuiltInWebSearch = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.enableWebSearchMCP();
      applyView(res.view);
      setWebSearchStatus(res.status);
      setNotice({
        kind: "ok",
        text: `已启用 Clowder Web Search（主源：${res.status.activeBackend || "免 Key"}）并同步给所有 Agent`,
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
      setNotice({ kind: "ok", text: "已卸载 Clowder Web Search 并从所有 Agent 配置撤回" });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleEnableBuiltInMemory = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.enableMemoryMCP();
      applyView(res.view);
      setMemoryStatus(res.status);
      setConfirmUninstallMemory(false);
      setNotice({
        kind: "ok",
        text: "已启用 Clowder Memory 并同步给所有 Agent",
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleUninstallBuiltInMemory = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.uninstallMemoryMCP();
      applyView(res.view);
      setMemoryStatus(res.status);
      setConfirmUninstallMemory(false);
      setNotice({ kind: "ok", text: "已卸载 Clowder Memory 并从所有 Agent 配置撤回" });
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
        setNotice({ kind: "ok", text: "已启用 Clowder Browser 并同步给所有 Agent" });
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
      const parts = ["已卸载 Clowder Browser 并从各 Agent 撤回"];
      if (res.closedTabs > 0) parts.push(`关闭了 ${res.closedTabs} 个托管标签`);
      if (res.folderRemoved) parts.push("删除了本地扩展目录");
      setNotice({ kind: "ok", text: parts.join("，") });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const runMutation = useCallback(
    async (
      fn: () => Promise<{ sync?: { changed: number; problems?: { error: string }[] }; view: LibraryViewData }>,
      okText?: string,
      opts?: { resetDrafts?: boolean },
    ) => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await fn();
        applyView(res.view, opts?.resetDrafts);
        const probCount = res.view.problems?.length ?? res.sync?.problems?.length ?? 0;
        if (probCount > 0) {
          setNotice({ kind: "warn", text: `已保存，但有 ${probCount} 项同步提示（详见下方）` });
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

  const instrTargets = useMemo(() => (data?.targets ?? []).filter((t) => t.canInstructions), [data]);
  const mcpTargets = useMemo(() => (data?.targets ?? []).filter((t) => t.canMcp), [data]);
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
        setNotice({ kind: "warn", text: `已保存，但有 ${probCount} 项同步提示` });
      } else {
        setNotice({ kind: "ok", text: "指令集已保存并同步" });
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
      if (skillAgentFilter !== "all" && !(sk.agents ?? []).includes(skillAgentFilter)) return false;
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
      setMcpAgents([prefill.agentId]);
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
      setMcpAgents(mcpTargets.map((t) => t.id));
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
    setMcpAgents(srv.agents ?? []);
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
      agents: mcpAgents,
      note: mcpNote.trim() || undefined,
      local: mcpLocal,
    };
    const res = await runMutation(() => api.upsertLibraryMCP(srv), `已保存 MCP「${srv.name}」并同步`);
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
        text: `已从 Magpie 导入：${res.result.setsImported} 套指令、${res.result.mcpImported} 个 MCP、${res.result.skillsImported} 个技能${takeover ? "，并完成接管同步" : ""}`,
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const activeSetNames = useMemo(() => {
    if (!data) return [];
    return data.instrSets.filter((s) => s.on).map((s) => s.name || "默认全局指令");
  }, [data]);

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
              {!p.exists && <span className="lib-tag is-warn">目录不存在</span>}
            </div>
            <div className="lib-sub is-mono">{tildePath(p.dir)}</div>
          </div>
          <div className="lib-tags">
            <span className="lib-tag">
              指令 {instrCount} · Skills {skillCount} · MCP {mcpCount}
            </span>
          </div>
          <div className="lib-rowacts" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="lib-icon-btn is-danger"
              title="移除项目配置并安全清理已写入文件"
              aria-label={`移除项目 ${p.name}`}
              disabled={busy}
              onClick={() =>
                void runMutation(() => api.deleteLibraryProject(p.dir), `已清理并移除项目「${p.name}」`)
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
                <span className="lib-lab">项目专属指令（安全写回仓库 AGENTS.md / CLAUDE.md 标记块）</span>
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
                placeholder="只适用于这个项目的规则（保留仓库原有 AGENTS.md / CLAUDE.md 内容）..."
                onChange={(e) => setProjInstrDrafts((prev) => ({ ...prev, [p.dir]: e.target.value }))}
              />
              <div className="lib-detail-acts" style={{ justifyContent: "flex-end" }}>
                <button
                  type="button"
                  className="lib-btn is-primary"
                  disabled={busy || draftInstr === p.instr}
                  onClick={() =>
                    void runMutation(
                      () => api.setLibraryProjectInstr(p.dir, draftInstr, p.instrAgents),
                      "已保存并同步项目指令",
                    )
                  }
                >
                  保存项目指令
                </button>
              </div>
            </div>

            <div className="lib-detail-block">
              <span className="lib-lab">项目专属 Skills</span>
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
                <div className="lib-aside">先在 Skills 页导入技能，即可按项目分发。</div>
              )}
            </div>

            <div className="lib-detail-block">
              <span className="lib-lab">项目专属 MCP 服务器</span>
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
                <div className="lib-aside">先在 MCP 页添加服务器，即可按项目分发。</div>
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
          <span className="lib-topbar-title">资源库</span>
          <div className="lib-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "instructions"}
              className={`lib-tab${tab === "instructions" ? " is-active" : ""}`}
              onClick={() => setTab("instructions")}
            >
              <BookOpen size={13} />
              <span>指令集</span>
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
              <span>项目</span>
              {data && <span className="lib-tab-count">{data.projects.length}</span>}
            </button>
          </div>
        </div>

        <div className="lib-topbar-right">
          {data?.magpieDetected && (
            <button
              type="button"
              className="lib-btn"
              disabled={busy}
              onClick={() => void handleOpenMagpieImport()}
              title="从 ~/.config/magpie 导入指令集、MCP 与 Skills"
            >
              <Download size={13} />
              <span>从 Magpie 导入</span>
            </button>
          )}
          <button
            type="button"
            className="lib-btn is-primary"
            disabled={busy || loading}
            onClick={() => void runMutation(() => api.syncLibrary(), "全量同步完成")}
          >
            <RefreshCw size={13} className={busy ? "spin" : undefined} />
            <span>立即同步</span>
          </button>
        </div>
      </div>

      <div className="lib-body">
        <div className="lib-inner">
          {notice && (
            <div className={`lib-banner is-${notice.kind}`}>
              <span>{notice.text}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label="关闭提示">
                <X size={13} />
              </button>
            </div>
          )}

          {data?.problems && data.problems.length > 0 && (
            <div className="lib-banner is-warn is-stack">
              <div className="lib-banner-head">
                <AlertTriangle size={14} />
                <span>同步提醒（{data.problems.length}）</span>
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
            <div className="lib-empty">正在读取本机 Agent 与资源库...</div>
          ) : !data ? (
            <div className="lib-empty">无法加载资源库</div>
          ) : (
            <>
              {/* ============ TAB 1: INSTRUCTIONS ============ */}
              {tab === "instructions" && (
                <>
                  <p className="lib-intro">
                    写一次，开启中的指令在猫咖对话里默认生效；下方开启的 Agent 还会同步写入各自的全局指令文件（不会重复注入）。数据目录：
                    <span className="lib-mono">{tildePath(data.dir)}</span>
                  </p>

                  {/* Card 1: Shared instruction sets */}
                  <div className="lib-card lib-sets">
                    <div className="lib-cardhead">
                      <span className="lib-glyph">
                        <FileText size={14} />
                      </span>
                      <span className="lib-cardhead-title">共享指令</span>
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
                            className={`lib-row is-clickable lib-set${isOpen ? " is-open" : ""}${s.on ? " is-on" : ""}`}
                            onClick={() => {
                              setOpenSetId(isOpen ? null : s.id);
                              setConfirmRemoveSetId(null);
                              setConfirmResetSetId(null);
                            }}
                          >
                            <div className="lib-who">
                              <div className="lib-name-line">
                                <span className="lib-name">{s.name || "默认全局指令"}</span>
                              </div>
                              <div className="lib-sub">{summary || "空白"}</div>
                            </div>

                            <div className="lib-tags">
                              {dirty && <span className="lib-tag is-warn">未保存</span>}
                            </div>

                            {showInlineHand && (
                              <AgentHandChips
                                targets={enabledInstrTargets}
                                selected={given}
                                allMeansUnpicked
                                isAllUnpicked={!s.picked && given.length === 0}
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
                            )}

                            <button
                              type="button"
                              role="switch"
                              aria-checked={s.on}
                              aria-label={`开关 ${s.name || "默认全局指令"}`}
                              className={`lib-switch${s.on ? " is-on" : ""}`}
                              disabled={busy}
                              onClick={(e) => {
                                e.stopPropagation();
                                void runMutation(() => api.updateLibraryInstrSet(s.id, { on: !s.on }));
                              }}
                            />
                            <span className="lib-chev">
                              <ChevronRight size={13} />
                            </span>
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
                                    placeholder="指令集名称"
                                  />
                                ) : (
                                  <span className="lib-lab">主指令集 · {s.lines} 行</span>
                                )}
                                {s.id !== "default" && <span className="lib-lab">{s.lines} 行</span>}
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
                                placeholder="写所有 Agent 共同遵守的规则、代码风格、工作流或人物画像..."
                              />

                              {s.on && enabledInstrTargets.length > 0 && (
                                <div className="lib-detail-row-head">
                                  <span className="lib-lab">
                                    {coversAllEnabled
                                      ? "分发给下方全部已开启的 Agent"
                                      : `仅分发给已点亮的 Agent（${given.length}/${enabledInstrTargets.length}）`}
                                  </span>
                                  <AgentHandChips
                                    targets={enabledInstrTargets}
                                    selected={given}
                                    allMeansUnpicked
                                    isAllUnpicked={!s.picked && given.length === 0}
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
                                          className="lib-btn is-primary"
                                          disabled={busy}
                                          onClick={() => {
                                            setConfirmResetSetId(null);
                                            void runMutation(
                                              () => api.restoreLibraryBuiltinInstrSet(s.id),
                                              `已恢复「${s.name}」为默认模板`,
                                              { resetDrafts: true },
                                            );
                                          }}
                                        >
                                          确认恢复默认模板
                                        </button>
                                        <button
                                          type="button"
                                          className="lib-btn is-ghost"
                                          onClick={() => setConfirmResetSetId(null)}
                                        >
                                          取消
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        className="lib-btn is-ghost"
                                        disabled={busy}
                                        onClick={() => {
                                          setConfirmRemoveSetId(null);
                                          setConfirmResetSetId(s.id);
                                        }}
                                      >
                                        <RotateCcw size={12} />
                                        <span>恢复默认模板</span>
                                      </button>
                                    ))}
                                  {confirmRemoveSetId === s.id ? (
                                    <>
                                      <button
                                        type="button"
                                        className="lib-btn is-danger-fill"
                                        disabled={busy}
                                        onClick={() => {
                                          setConfirmRemoveSetId(null);
                                          setConfirmResetSetId(null);
                                          setOpenSetId(null);
                                          void runMutation(
                                            () => api.deleteLibraryInstrSet(s.id),
                                            `已删除指令集「${s.name}」`,
                                            { resetDrafts: true },
                                          );
                                        }}
                                      >
                                        确认删除「{s.name}」及其正文
                                      </button>
                                      <button
                                        type="button"
                                        className="lib-btn is-ghost"
                                        onClick={() => setConfirmRemoveSetId(null)}
                                      >
                                        取消
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className="lib-btn is-ghost is-danger"
                                      disabled={busy}
                                      onClick={() => {
                                        setConfirmResetSetId(null);
                                        setConfirmRemoveSetId(s.id);
                                      }}
                                    >
                                      删除指令集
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
                                `已创建指令集「${name}」`,
                              );
                              if (res) {
                                const created = res.view.instrSets.find((x) => x.name === name);
                                if (created) setOpenSetId(created.id);
                                setNewSetName("");
                                setAddingSet(false);
                              }
                            }
                          }}
                          placeholder="输入名称，例如：代码风格、人物画像..."
                        />
                        <button
                          type="button"
                          className="lib-btn is-ghost"
                          onClick={() => {
                            setAddingSet(false);
                            setNewSetName("");
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="lib-btn is-primary"
                          disabled={busy || !newSetName.trim()}
                          onClick={async () => {
                            const name = newSetName.trim();
                            const res = await runMutation(
                              () => api.createLibraryInstrSet({ name, text: "", on: true }),
                              `已创建指令集「${name}」`,
                            );
                            if (res) {
                              const created = res.view.instrSets.find((x) => x.name === name);
                              if (created) setOpenSetId(created.id);
                              setNewSetName("");
                              setAddingSet(false);
                            }
                          }}
                        >
                          添加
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
                          <span>新建指令集</span>
                        </button>
                        {missingBuiltinTemplates.length > 0 && (
                          <div className="lib-setadd-presets">
                            <span className="lib-setadd-presets-label">内置模板：</span>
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
                                    `已添加内置指令集「${tpl.name}」`,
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
                        ? `正在读取 ${activeSetNames.join("、")}`
                        : "当前所有指令集均已关闭"}
                    </span>
                    <span className="lib-group-right">只写标记块之间，保留你手写的内容</span>
                  </div>

                  {/* Card 2: Installed Agents list */}
                  <div className="lib-card">
                    {instrAgentGroups.length === 0 ? (
                      <div className="lib-none">未检测到支持全局指令文件的本机 Agent。</div>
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
                                    title={`检测到 ${g.overridePath} 存在，会覆盖主指令文件`}
                                  >
                                    存在覆盖文件
                                  </span>
                                )}
                                {g.ownInstrLines > 0 && (
                                  <span
                                    className="lib-tag"
                                    title="该文件含你自己的手写内容，猫咖会完整保留"
                                  >
                                    自有 {g.ownInstrLines} 行
                                  </span>
                                )}
                              </div>

                              <button
                                type="button"
                                role="switch"
                                aria-checked={isOn}
                                aria-label={`${g.label} 同步指令`}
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
                                    检测到 <span className="lib-mono">{tildePath(g.overridePath)}</span>{" "}
                                    非空，{g.primary.name} 会优先读取该文件而忽略主文件。
                                  </div>
                                )}
                                <div className="lib-aside">
                                  写入位置：<span className="lib-mono">{g.primary.instructionsPath}</span>
                                </div>
                                {g.ids.length > 1 && (
                                  <div className="lib-aside">
                                    {g.label} 共用同一份全局指令文件，开关会自动保持同步。
                                  </div>
                                )}
                                {g.primary.id === "cursor" && (
                                  <div className="lib-aside">
                                    Cursor 仅对位于用户主目录下的项目自动加载该规则文件。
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
                        有 {dirtyInstrSets.length} 处未保存的指令修改
                      </span>
                      <div className="lib-savebar-acts">
                        <button
                          type="button"
                          className="lib-btn is-ghost"
                          disabled={busy}
                          onClick={handleDiscardDirtyInstructions}
                        >
                          放弃
                        </button>
                        <button
                          type="button"
                          className="lib-btn is-primary"
                          disabled={busy}
                          onClick={() => void handleSaveDirtyInstructions()}
                        >
                          保存并同步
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
                    统一存放与分发技能目录，悬停行右侧图标可快速切换每个 Agent 的启用状态。
                  </p>

                  <div className="lib-toolbar">
                    <div className="lib-toolbar-left">
                      <div className="lib-search-box">
                        <Search size={13} />
                        <input
                          value={skillQuery}
                          onChange={(e) => setSkillQuery(e.target.value)}
                          placeholder="筛选技能..."
                        />
                        {skillQuery && (
                          <button
                            type="button"
                            className="lib-search-clear"
                            onClick={() => setSkillQuery("")}
                            aria-label="清空筛选"
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>
                      <select
                        className="lib-select"
                        value={skillAgentFilter}
                        onChange={(e) => setSkillAgentFilter(e.target.value)}
                      >
                        <option value="all">全部 Agent</option>
                        {skillTargets.map((t) => (
                          <option key={t.id} value={t.id}>
                            已分配给 {t.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="lib-toolbar-right">
                      <div className="lib-tabs">
                        <button
                          type="button"
                          className={`lib-tab${data.skillMode !== "copy" ? " is-active" : ""}`}
                          disabled={busy}
                          onClick={() =>
                            void runMutation(() => api.setLibrarySkillMode("link"), "已切换为软链分发")
                          }
                        >
                          软链
                        </button>
                        <button
                          type="button"
                          className={`lib-tab${data.skillMode === "copy" ? " is-active" : ""}`}
                          disabled={busy}
                          onClick={() =>
                            void runMutation(() => api.setLibrarySkillMode("copy"), "已切换为复制分发")
                          }
                        >
                          复制
                        </button>
                      </div>
                      <button
                        type="button"
                        className="lib-btn"
                        onClick={() => setAddingSkill((v) => !v)}
                      >
                        <Plus size={13} />
                        <span>导入技能</span>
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
                          placeholder="输入本地技能目录路径 或 GitHub 仓库（如 owner/repo）..."
                        />
                        <button
                          type="button"
                          className="lib-btn is-ghost"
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
                          <span>选目录</span>
                        </button>
                        <button
                          type="button"
                          className="lib-btn is-primary"
                          disabled={busy || !skillSource.trim()}
                          onClick={async () => {
                            const res = await runMutation(
                              () =>
                                api.importLibrarySkills(
                                  skillSource.trim(),
                                  skillTargets.map((t) => t.id),
                                ),
                              "技能导入并同步完成",
                            );
                            if (res) {
                              setSkillSource("");
                              setAddingSkill(false);
                            }
                          }}
                        >
                          导入
                        </button>
                      </div>
                    </div>
                  )}

                  {filteredSkills.length === 0 ? (
                    <div className="lib-empty">
                      <b>{data.skills.length === 0 ? "还没有技能" : "没有匹配的技能"}</b>
                      <p>
                        {data.skills.length === 0
                          ? "点击上方「导入技能」添加本地或 GitHub 技能，或直接从 Magpie 导入。"
                          : "换个关键词或清空 Agent 筛选试试。"}
                      </p>
                    </div>
                  ) : (
                    <div className="lib-card">
                      {filteredSkills.map((sk) => (
                        <div key={sk.name} className="lib-row lib-skill-row">
                          <span className="lib-glyph">
                            <Sparkles size={13} />
                          </span>
                          <div className="lib-who">
                            <div className="lib-name-line">
                              <button
                                type="button"
                                className="lib-name-btn"
                                onClick={async () => {
                                  try {
                                    const res = await api.getLibrarySkillContent(sk.name);
                                    setSkillPreview(res);
                                  } catch {
                                    setNotice({ kind: "warn", text: `技能 ${sk.name} 没有 SKILL.md` });
                                  }
                                }}
                              >
                                {sk.name}
                              </button>
                              {sk.source && <span className="lib-tag">{sk.source}</span>}
                            </div>
                            {sk.description && <div className="lib-sub is-clamp2">{sk.description}</div>}
                          </div>

                          <div className="lib-rowacts">
                            <button
                              type="button"
                              className="lib-icon-btn"
                              title="查看 SKILL.md"
                              aria-label={`查看 ${sk.name} 的 SKILL.md`}
                              onClick={async () => {
                                try {
                                  setSkillPreview(await api.getLibrarySkillContent(sk.name));
                                } catch {
                                  setNotice({ kind: "warn", text: `技能 ${sk.name} 没有 SKILL.md` });
                                }
                              }}
                            >
                              <FileText size={13} />
                            </button>
                            <button
                              type="button"
                              className="lib-icon-btn is-danger"
                              title="删除技能（自动备份）"
                              aria-label={`删除技能 ${sk.name}`}
                              disabled={busy}
                              onClick={() =>
                                void runMutation(
                                  () => api.deleteLibrarySkill(sk.name),
                                  `已删除技能「${sk.name}」`,
                                )
                              }
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>

                          <AgentHandChips
                            targets={skillTargets}
                            selected={sk.agents}
                            disabled={busy}
                            onChange={(next) =>
                              void runMutation(() => api.setLibrarySkillAgents(sk.name, next))
                            }
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </>
              )}

              {/* ============ TAB 3: MCP SERVERS ============ */}
              {tab === "mcp" && (
                <>
                  <p className="lib-intro">
                    添加一次，按各 Agent 原生格式安全写回（Claude JSON / Codex TOML / DSH YAML Patch 等），绝不覆盖自有配置。
                  </p>

                  <div className="lib-group-head" style={{ marginTop: 0 }}>
                    <span className="lib-group-label">库内服务器</span>
                    <span className="lib-group-right">
                      <button type="button" className="lib-btn" onClick={() => openNewMCPForm()}>
                        <Plus size={13} />
                        <span>添加 MCP</span>
                      </button>
                    </span>
                  </div>

                  {data.mcp.length === 0 ? (
                    <div className="lib-empty">
                      <b>还没有 MCP 服务器</b>
                      <p>点击右上角「添加 MCP」，或从下方「猫咖内置 MCP」一键启用。</p>
                    </div>
                  ) : (
                    <div className="lib-card">
                      {data.mcp.map((srv) => {
                        const isRemote = srv.transport === "http" || srv.transport === "sse";
                        const isBuiltInBrowser = srv.name === "clowder-browser";
                        const isBuiltInSearch = srv.name === "clowder-web-search";
                        const summary = isRemote
                          ? srv.url
                          : [srv.command, ...(srv.args ?? [])].filter(Boolean).join(" ");
                        return (
                          <div
                            key={srv.name}
                            className={`lib-row lib-mcp-row${srv.disabled ? " is-off" : ""}`}
                          >
                            <span
                              className={`lib-glyph${isBuiltInBrowser || isBuiltInSearch ? " lib-browser-glyph" : ""}`}
                            >
                              {isBuiltInSearch ? (
                                <Search size={14} />
                              ) : isBuiltInBrowser || isRemote ? (
                                <Globe size={14} />
                              ) : (
                                <Terminal size={14} />
                              )}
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
                                <span className="lib-name is-mono-name">{srv.name}</span>
                                <span className="lib-tag">{srv.transport}</span>
                                {isBuiltInBrowser && browserStatus && (
                                  <span
                                    className={`lib-tag${browserStatus.connected ? " is-green" : " is-warn"}`}
                                  >
                                    {browserStatus.connected
                                      ? `已连接 ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ") || "浏览器"}`
                                      : "等待扩展连接"}
                                  </span>
                                )}
                                {isBuiltInSearch && webSearchStatus && (
                                  <span
                                    className={`lib-tag${webSearchStatus.ready ? " is-green" : " is-warn"}`}
                                  >
                                    {webSearchStatus.ready
                                      ? `免 Key · ${webSearchStatus.activeBackend}`
                                      : "无可用引擎"}
                                  </span>
                                )}
                                {srv.local && !isBuiltInBrowser && !isBuiltInSearch && (
                                  <span className="lib-tag">仅本机</span>
                                )}
                              </div>
                              <div className="lib-sub is-mono">{summary}</div>
                              {srv.note && <div className="lib-sub">{srv.note}</div>}
                            </div>

                            <div className="lib-rowacts">
                              <button
                                type="button"
                                className="lib-icon-btn"
                                title="编辑"
                                aria-label={`编辑 ${srv.name}`}
                                onClick={() => openEditMCPForm(srv)}
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                type="button"
                                className="lib-icon-btn is-danger"
                                title={
                                  isBuiltInBrowser
                                    ? "卸载 Clowder Browser"
                                    : isBuiltInSearch
                                      ? "卸载 Clowder Web Search"
                                      : "删除并从已分配 Agent 撤回"
                                }
                                aria-label={`删除 ${srv.name}`}
                                disabled={busy}
                                onClick={() => {
                                  if (isBuiltInBrowser) {
                                    setBrowserUninstallModal({
                                      removeFolder: true,
                                      openChrome: Boolean(browserStatus?.connected),
                                    });
                                    return;
                                  }
                                  if (isBuiltInSearch) {
                                    void handleUninstallBuiltInWebSearch();
                                    return;
                                  }
                                  void runMutation(
                                    () => api.deleteLibraryMCP(srv.name),
                                    `已删除 MCP「${srv.name}」`,
                                  );
                                }}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>

                            {!srv.disabled && (
                              <AgentHandChips
                                targets={mcpTargets}
                                selected={srv.agents}
                                disabled={busy}
                                onChange={(next) =>
                                  void runMutation(() => api.setLibraryMCPAgents(srv.name, next))
                                }
                              />
                            )}

                            <button
                              type="button"
                              role="switch"
                              aria-checked={!srv.disabled}
                              aria-label={`开关 ${srv.name}`}
                              className={`lib-switch${!srv.disabled ? " is-on" : ""}`}
                              disabled={busy}
                              onClick={() =>
                                void runMutation(() => api.toggleLibraryMCP(srv.name, Boolean(srv.disabled)))
                              }
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {data.discoveredMcp && data.discoveredMcp.length > 0 && (
                    <>
                      <div className="lib-group-head">
                        <span className="lib-group-label">在本机 Agent 中发现</span>
                        <span className="lib-group-right">未入库 · 猫咖绝不主动修改</span>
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
                              className="lib-btn"
                              onClick={() => openNewMCPForm(d)}
                            >
                              <Plus size={12} />
                              <span>收入库中</span>
                            </button>
                          </div>
                        ))}
                      </div>
                    </>
                  )}

                  {/* Built-in Clowder MCP Section (Install / Guide / Configure / Uninstall) */}
                  <div className="lib-group-head">
                    <span className="lib-group-label">猫咖内置 MCP</span>
                    <span className="lib-group-right">随猫咖自带 · 一键添加、引导安装与完整卸载</span>
                  </div>
                  {(() => {
                    const hasBrowserMCP = data.mcp.some((m) => m.name === "clowder-browser");
                    const hasWebSearchMCP = data.mcp.some((m) => m.name === "clowder-web-search");
                    const connected = Boolean(browserStatus?.connected);
                    const managedCount = browserStatus?.managedCount ?? 0;
                    const idleMins = Math.round((browserStatus?.config?.idleTimeoutSec ?? 180) / 60);
                    const maxTabs = browserStatus?.config?.maxTabsPerSession ?? 6;
                    const connectedLabel = connected
                      ? `已连接 ${(browserStatus?.browsers ?? []).map((b) => b.browser).join(" / ")}`
                      : "等待扩展连接";
                    const wsReady = Boolean(webSearchStatus?.ready);
                    const wsActive = webSearchStatus?.activeBackend || "免 Key";
                    return (
                      <div className="lib-card">
                        <div className="lib-group-item">
                          <div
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
                                  <span className="lib-tag is-green">扩展已连接</span>
                                ) : (
                                  <span className="lib-tag">内置</span>
                                )}
                                {managedCount > 0 && (
                                  <span className="lib-tag">托管 {managedCount} 页</span>
                                )}
                              </div>
                              <div className="lib-sub">
                                复用日常浏览器登录态 ·{" "}
                                {idleMins > 0 ? `空闲 ${idleMins} 分钟自动关闭` : "已关闭空闲回收"}
                                {maxTabs > 0 ? ` · 单会话上限 ${maxTabs} 页` : ""}
                              </div>
                            </div>

                            <div
                              className="lib-browser-acts"
                              onClick={(e) => e.stopPropagation()}
                            >
                              {managedCount > 0 && (
                                <button
                                  type="button"
                                  className="lib-btn is-ghost is-danger"
                                  disabled={busy}
                                  onClick={async () => {
                                    setBusy(true);
                                    try {
                                      const res = await api.cleanBrowserTabs();
                                      setBrowserStatus(res.status);
                                      setNotice({
                                        kind: "ok",
                                        text: `已关闭 ${res.closed} 个 Agent 标签页`,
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
                                  清空标签
                                </button>
                              )}
                              {hasBrowserMCP ? (
                                <>
                                  {!connected && (
                                    <button
                                      type="button"
                                      className="lib-btn"
                                      disabled={busy}
                                      onClick={() => void handleOpenBrowserGuide()}
                                    >
                                      <ExternalLink size={12} />
                                      <span>安装引导</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="lib-btn is-ghost is-danger"
                                    disabled={busy}
                                    onClick={() =>
                                      setBrowserUninstallModal({
                                        removeFolder: true,
                                        openChrome: connected,
                                      })
                                    }
                                  >
                                    卸载
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="lib-btn is-primary"
                                  disabled={busy}
                                  onClick={() => void handleAddBuiltInBrowser()}
                                >
                                  <Plus size={13} />
                                  <span>添加</span>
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
                                  扩展目录：
                                  <span className="lib-mono">{tildePath(browserStatus.extensionDir)}</span>
                                  {" · "}ID: <span className="lib-mono">{browserStatus.extensionId}</span>
                                </div>
                                <div className="lib-detail-acts">
                                  <button
                                    type="button"
                                    className="lib-btn is-ghost"
                                    disabled={busy}
                                    onClick={() => void handleOpenBrowserGuide()}
                                  >
                                    <FolderOpen size={12} />
                                    <span>
                                      安装 / 打开{" "}
                                      {browserStatus.detectedBrowsers?.[0]?.name || "浏览器"}
                                    </span>
                                  </button>
                                </div>
                              </div>
                              <div className="lib-browser-cfg">
                                <label className="lib-browser-cfg-item">
                                  <span>空闲自动关闭（分钟）</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={60}
                                    className="lib-input lib-num-input"
                                    value={idleMinDraft}
                                    onChange={(e) => setIdleMinDraft(e.target.value)}
                                  />
                                </label>
                                <label className="lib-browser-cfg-item">
                                  <span>单会话上限（页）</span>
                                  <input
                                    type="number"
                                    min={0}
                                    max={50}
                                    className="lib-input lib-num-input"
                                    value={maxTabsDraft}
                                    onChange={(e) => setMaxTabsDraft(e.target.value)}
                                  />
                                </label>
                                <button
                                  type="button"
                                  className="lib-btn"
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
                                      setNotice({ kind: "ok", text: "已更新浏览器自动回收策略" });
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
                                  保存回收策略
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
                              ? `降级链：${wsEnabled.map((s) => s.name).join(" → ")}`
                              : "暂无启用的搜索引擎，点击右侧配置搜索源";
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
                                        主源 · {wsActive}
                                      </span>
                                    ) : (
                                      <span className="lib-tag is-warn">未启用引擎</span>
                                    )}
                                    <span className="lib-tag">
                                      {wsEnabled.length} / {wsSources.length} 启用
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
                                        className="lib-btn"
                                        onClick={() => setWebSearchOpen(true)}
                                      >
                                        配置搜索源
                                      </button>
                                      <button
                                        type="button"
                                        className="lib-btn is-ghost is-danger"
                                        disabled={busy}
                                        onClick={() => void handleUninstallBuiltInWebSearch()}
                                      >
                                        卸载
                                      </button>
                                    </>
                                  ) : (
                                    <>
                                      <button
                                        type="button"
                                        className="lib-btn is-ghost"
                                        onClick={() => setWebSearchOpen(true)}
                                      >
                                        配置
                                      </button>
                                      <button
                                        type="button"
                                        className="lib-btn is-primary"
                                        disabled={busy}
                                        onClick={() => void handleEnableBuiltInWebSearch()}
                                      >
                                        <Plus size={13} />
                                        <span>添加</span>
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })()}

                        {/* Built-in #3: Clowder Memory (independent memory.db + stdio MCP) */}
                        {(() => {
                          const hasMemoryMCP = data.mcp.some((m) => m.name === "clowder-memory");
                          const installed = hasMemoryMCP || Boolean(memoryStatus?.installed);
                          const memoryEnabled = Boolean(memoryStatus?.config?.enabled);
                          const memoryProvider = memoryStatus
                            ? (memoryStatus.providers ?? []).find(
                                (p) => p.bindingID === memoryStatus.config.providerBindingID,
                              )
                            : undefined;
                          const memorySub = installed
                            ? memoryEnabled
                              ? `自动摘要已开启${
                                  memoryProvider ? ` · ${memoryProvider.label}` : ""
                                }${
                                  memoryStatus?.config?.model
                                    ? ` × ${memoryStatus.config.model}`
                                    : ""
                                }`
                              : "独立 memory.db · 默认不自动摘要"
                            : "独立 memory.db · stdio MCP 一键同步全部 CLI";
                          return (
                            <div className="lib-group-item">
                              <div className="lib-row">
                                <span className="lib-glyph lib-browser-glyph">
                                  <Brain size={14} />
                                  <span
                                    className={`lib-browser-dot${installed ? " is-on" : ""}`}
                                  />
                                </span>
                                <div className="lib-who">
                                  <div className="lib-name-line">
                                    <span className="lib-name">Clowder Memory</span>
                                    {installed ? (
                                      <span className="lib-tag is-green">已接入</span>
                                    ) : (
                                      <span className="lib-tag">内置</span>
                                    )}
                                    <span
                                      className={`lib-tag${memoryEnabled ? " is-warn" : ""}`}
                                    >
                                      {memoryEnabled ? "自动摘要开启" : "自动摘要关闭"}
                                    </span>
                                  </div>
                                  <div className="lib-sub">{memorySub}</div>
                                </div>
                                <div className="lib-browser-acts">
                                  {installed ? (
                                    confirmUninstallMemory ? (
                                      <>
                                        <button
                                          type="button"
                                          className="lib-btn is-danger-fill"
                                          disabled={busy}
                                          onClick={() => void handleUninstallBuiltInMemory()}
                                        >
                                          确认卸载
                                        </button>
                                        <button
                                          type="button"
                                          className="lib-btn is-ghost"
                                          disabled={busy}
                                          autoFocus
                                          onClick={() => setConfirmUninstallMemory(false)}
                                        >
                                          取消
                                        </button>
                                      </>
                                    ) : (
                                      <button
                                        type="button"
                                        className="lib-btn is-ghost is-danger"
                                        disabled={busy}
                                        onClick={() => setConfirmUninstallMemory(true)}
                                      >
                                        卸载
                                      </button>
                                    )
                                  ) : (
                                    <button
                                      type="button"
                                      className="lib-btn is-primary"
                                      disabled={busy}
                                      onClick={() => void handleEnableBuiltInMemory()}
                                    >
                                      <Plus size={13} />
                                      <span>添加</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })()}
                </>
              )}

              {/* ============ TAB 4: PROJECTS ============ */}
              {tab === "projects" && (
                <>
                  <p className="lib-intro">
                    为指定仓库配置项目级指令、Skills 与 MCP；新建的文件与链接自动写入{" "}
                    <span className="lib-mono">.git/info/exclude</span>，绝不污染项目 Git 历史。
                  </p>

                  <div className="lib-card">
                    <div className="lib-find-row">
                      <input
                        className="lib-find-input"
                        value={projPathInput}
                        onChange={(e) => setProjPathInput(e.target.value)}
                        placeholder="输入本机项目绝对路径..."
                      />
                      <button
                        type="button"
                        className="lib-btn is-ghost"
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
                        <span>选目录</span>
                      </button>
                      <button
                        type="button"
                        className="lib-btn is-primary"
                        disabled={busy || !projPathInput.trim()}
                        onClick={async () => {
                          const dir = projPathInput.trim();
                          const res = await runMutation(() => api.addLibraryProject(dir), "已添加项目");
                          if (res) {
                            setOpenProjectDir(dir);
                            setProjPathInput("");
                          }
                        }}
                      >
                        添加项目
                      </button>
                    </div>

                    {workspaceProjects.filter((wp) => !data.projects.some((lp) => lp.dir === wp.path))
                      .length > 0 && (
                      <div className="lib-quick-row">
                        <span className="lib-lab">从猫咖项目快选：</span>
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
                                  `已加入项目「${wp.name}」`,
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
                      <b>还没有配置项目级覆盖</b>
                      <p>可从上方快选猫咖项目，或直接输入任意本机仓库目录。</p>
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
                {mcpEditingName ? `编辑 MCP · ${mcpEditingName}` : "添加 MCP 服务器"}
              </span>
              <button type="button" className="lib-icon-btn" onClick={() => setMcpFormOpen(false)}>
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body">
              <div className="lib-form-grid">
                <div className="lib-field">
                  <label>名称</label>
                  <input
                    className="lib-input"
                    value={mcpName}
                    disabled={Boolean(mcpEditingName)}
                    onChange={(e) => setMcpName(e.target.value)}
                    placeholder="例如：chrome-devtools"
                  />
                </div>
                <div className="lib-field">
                  <label>传输方式</label>
                  <select
                    className="lib-input"
                    value={mcpTransport}
                    onChange={(e) => setMcpTransport(e.target.value as "stdio" | "http" | "sse")}
                  >
                    <option value="stdio">stdio（本地命令）</option>
                    <option value="http">http（Streamable HTTP）</option>
                    <option value="sse">sse（SSE）</option>
                  </select>
                </div>

                {mcpTransport === "stdio" ? (
                  <>
                    <div className="lib-field is-full">
                      <label>命令（command）</label>
                      <input
                        className="lib-input is-mono-input"
                        value={mcpCommand}
                        onChange={(e) => setMcpCommand(e.target.value)}
                        placeholder="npx 或 /usr/local/bin/obscura"
                      />
                    </div>
                    <div className="lib-field">
                      <label>参数（每行一个 arg）</label>
                      <textarea
                        className="lib-textarea"
                        style={{ minHeight: 84 }}
                        value={mcpArgsText}
                        onChange={(e) => setMcpArgsText(e.target.value)}
                        placeholder={"-y\nchrome-devtools-mcp@latest"}
                      />
                    </div>
                    <div className="lib-field">
                      <label>环境变量（每行 KEY=VALUE）</label>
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
                      <label>服务器 URL</label>
                      <input
                        className="lib-input is-mono-input"
                        value={mcpURL}
                        onChange={(e) => setMcpURL(e.target.value)}
                        placeholder="https://example.com/mcp"
                      />
                    </div>
                    <div className="lib-field is-full">
                      <label>请求头（每行 KEY=VALUE）</label>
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
                  <label>备注（可选）</label>
                  <input
                    className="lib-input"
                    value={mcpNote}
                    onChange={(e) => setMcpNote(e.target.value)}
                    placeholder="说明这个 MCP 用来做什么..."
                  />
                </div>

                <div className="lib-field is-full">
                  <label>分发给哪些 Agent</label>
                  <AgentHandChips
                    variant="bar"
                    targets={mcpTargets}
                    selected={mcpAgents}
                    onChange={(next) => setMcpAgents(next)}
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
                <span>仅本机有效（local）</span>
              </label>
              <div className="lib-modal-foot-acts">
                <button type="button" className="lib-btn is-ghost" onClick={() => setMcpFormOpen(false)}>
                  取消
                </button>
                <button
                  type="button"
                  className="lib-btn is-primary"
                  disabled={busy || !mcpName.trim()}
                  onClick={() => void handleSaveMCP()}
                >
                  保存并同步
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
          const fileMgrName = isMac ? "访达" : "文件夹";
          const shortcutOpenUrl = isMac ? "⌘L → ⌘V → 回车" : "Ctrl+L → Ctrl+V → 回车";
          const detected = browserStatus?.detectedBrowsers ?? [];
          const activeBrowser =
            detected.find((b) => b.id === selectedBrowserId) ?? detected[0] ?? null;
          const targetId = activeBrowser?.id || browserOpenResult?.browserId || "";
          const targetName = activeBrowser?.name || browserOpenResult?.browserName || "浏览器";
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
                  <span className="lib-modal-title">安装 Clowder Browser 扩展</span>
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
                      <span className="lib-guide-browsers-label">目标浏览器</span>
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
                              {b.running && <span className="lib-guide-browser-meta">运行中</span>}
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
                      <div className="lib-guide-step-title">已释放扩展并写入各 Agent 的 MCP 配置</div>
                      <div className="lib-guide-inline-row">
                        <span className="lib-aside">
                          目录：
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
                                <span>已复制路径</span>
                              </>
                            ) : (
                              <>
                                <Copy size={11} />
                                <span>复制路径</span>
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
                          ? `在 ${targetName} 扩展页拖入文件夹`
                          : `在 ${targetName} 打开扩展页并拖入文件夹`}
                      </div>
                      {openedDirectly ? (
                        <div className="lib-aside">
                          已在 {targetName} 打开{" "}
                          <span className="lib-mono">{targetUrl}</span> 并弹出{fileMgrName}。
                          开启右上角「开发者模式」，将{" "}
                          <span className="lib-mono">Clowder Browser Extension</span>{" "}
                          文件夹直接拖进浏览器窗口即可。
                        </div>
                      ) : (
                        <>
                          <div className="lib-guide-url-bar">
                            <span className="lib-mono lib-guide-url-text">{targetUrl}</span>
                            <button
                              type="button"
                              className="lib-btn"
                              onClick={() => void copyGuideText(targetUrl, "url")}
                            >
                              {guideCopiedKey === "url" || copiedAutomatically ? (
                                <>
                                  <Check size={12} />
                                  <span>{guideCopiedKey === "url" ? "已复制" : "已自动复制"}</span>
                                </>
                              ) : (
                                <>
                                  <Copy size={12} />
                                  <span>复制地址</span>
                                </>
                              )}
                            </button>
                          </div>
                          <div className="lib-aside">
                            点下方按钮打开文件夹并切到 {targetName}，地址栏粘贴回车（
                            <span className="lib-mono">{shortcutOpenUrl}</span>
                            ），开启右上角「开发者模式」，再把{" "}
                            <span className="lib-mono">Clowder Browser Extension</span>{" "}
                            文件夹拖进去即可。
                          </div>
                        </>
                      )}
                      <div className="lib-detail-acts" style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className={`lib-btn${openedDirectly ? "" : " is-primary"}`}
                          onClick={() => void openTargetBrowserAndFolder()}
                        >
                          <ExternalLink size={12} />
                          <span>
                            {openedDirectly
                              ? `再次打开 ${targetName} 与${fileMgrName}`
                              : `切到 ${targetName} 并打开${fileMgrName}`}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="lib-btn is-ghost"
                          onClick={() => void revealFolderOnly()}
                        >
                          <FolderOpen size={12} />
                          <span>仅打开文件夹</span>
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
                          ? `已连接 ${(browserStatus.browsers ?? []).map((b) => b.browser).join(" / ")}，可以开始使用了`
                          : "正在自动检测浏览器扩展连接…"}
                      </div>
                      <div className="lib-aside">
                        {browserStatus?.connected
                          ? "Agent 打开的页面会自动归入 Clowder 标签组并在空闲或退出时自动关闭。"
                          : "拖入完成后无需刷新，这里会自动亮绿灯。"}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="lib-modal-foot">
                  <button
                    type="button"
                    className={`lib-btn${browserStatus?.connected ? " is-primary" : ""}`}
                    onClick={() => setBrowserGuideOpen(false)}
                  >
                    {browserStatus?.connected ? "完成" : "稍后再装"}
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
              <span className="lib-modal-title">卸载 Clowder Browser</span>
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
                <div>• 关闭所有由 Agent 打开的托管标签页</div>
                <div>• 从资源库及所有本机 Agent 配置中安全撤回 clowder-browser</div>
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
                  同时删除本地扩展目录（
                  <span className="lib-mono">{tildePath(browserStatus?.extensionDir)}</span>）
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
                <span>在 Chrome 中定位该扩展详情页，方便点「移除」彻底清理</span>
              </label>
            </div>
            <div className="lib-modal-foot">
              <button
                type="button"
                className="lib-btn is-ghost"
                onClick={() => setBrowserUninstallModal(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="lib-btn is-danger-fill"
                disabled={busy}
                onClick={() => void handleConfirmUninstallBrowser()}
              >
                确认卸载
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
              <span className="lib-modal-title">从 Magpie 导入并接管资源库</span>
              <button type="button" className="lib-icon-btn" onClick={() => setMagpieModal(null)}>
                <X size={15} />
              </button>
            </div>
            <div className="lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 13 }}>
                已扫描 <span className="lib-mono">{tildePath(magpieModal.preview?.sourceDir)}</span>：
              </div>
              <div className="lib-summary-box">
                <div>• 指令集：{magpieModal.preview?.setsImported ?? 0} 套</div>
                <div>• MCP 服务器：{magpieModal.preview?.mcpImported ?? 0} 个</div>
                <div>• Skills：{magpieModal.preview?.skillsImported ?? 0} 个</div>
                <div>• 项目配置：{magpieModal.preview?.projectsImported ?? 0} 个</div>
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
                  导入后立即执行一次接管同步（原地替换旧的 Magpie 标记块与软链，保留各 Agent 自有配置，修改前自动备份）
                </span>
              </label>
            </div>
            <div className="lib-modal-foot">
              <button type="button" className="lib-btn is-ghost" onClick={() => setMagpieModal(null)}>
                取消
              </button>
              <button
                type="button"
                className="lib-btn is-primary"
                onClick={() => void handleConfirmMagpieImport()}
              >
                确认导入
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
