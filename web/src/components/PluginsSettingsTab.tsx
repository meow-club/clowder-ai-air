import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Compass,
  Download,
  ExternalLink,
  Plus,
  Puzzle,
  RefreshCw,
  Search,
  Star,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type DiscoveredPlugin,
  type Locale,
  type PluginDiscoverResponse,
  type PluginInfo,
  type PluginUpdateCheckItem,
} from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import {
  type PluginOriginFilter,
  filterDiscoveredPlugins,
  filterInstalledPlugins,
  formatPluginKindLabel,
  installedPluginOrigin,
} from "../lib/pluginFilter";
import { syncActivePlugins } from "../lib/activePlugins";
import { findCatCafePreset, useUIStyle } from "../lib/uiStyle";
import { SelectField, type SelectOption } from "./SelectField";
import { checkNotice, updateNotice } from "../lib/pluginUpdates";
import "./PluginsSettingsTab.css";

interface PluginsSettingsTabProps {
  initialPluginId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

type PluginsSubView = "installed" | "discover";

type IconPlugin = PluginInfo | DiscoveredPlugin;

function PluginIcon({ plugin }: { plugin: IconPlugin }) {
  // A refreshed list supplies fresh records, even when the image URL is unchanged.
  const [failed, setFailed] = useState<IconPlugin | null>(null);
  return <div className="plg-icon-slot">{renderPluginIcon(plugin, failed, setFailed)}</div>;
}

export function renderPluginIcon(plugin: IconPlugin, failed: IconPlugin | null, onFailure: (p: IconPlugin) => void) {
  if (!plugin.iconUrl || failed === plugin) {
    return (
      <span className="plg-icon-fallback" style={{ background: plugin.color || "#6b6962" }}>
        {plugin.name.slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <img
      key={plugin.version}
      src={plugin.iconUrl}
      alt=""
      width={22}
      height={22}
      draggable={false}
      onError={() => onFailure(plugin)}
    />
  );
}

function compactSourceLabel(p: PluginInfo, locale?: Locale): string {
  if (!p.source) return p.sourceType === "manual" ? tr("本机目录", "Local folder", locale) : p.sourceType;
  const cleaned = p.source
    .replace(/^https?:\/\//i, "")
    .replace(/^git@([^:]+):/i, "$1/")
    .replace(/\.git$/i, "");
  const suffix = p.commit ? ` @ ${p.commit}` : "";
  return `${cleaned}${p.subpath ? ` / ${p.subpath}` : ""}${suffix}`;
}

function repoWebURL(p: PluginInfo): string {
  if (p.homepage && /^https?:\/\//i.test(p.homepage)) return p.homepage;
  if (!p.source) return "";
  const cleaned = p.source
    .replace(/^git@([^:]+):/i, "https://$1/")
    .replace(/\.git$/i, "");
  return /^https?:\/\//i.test(cleaned) ? cleaned : "";
}

export function PluginsSettingsTab({ initialPluginId, onClose, onChanged }: PluginsSettingsTabProps) {
  const { L, resolvedLocale } = useI18n();
  const { uiStyle, presets } = useUIStyle();
  const installedOriginOptions = useMemo<SelectOption<PluginOriginFilter>[]>(
    () => [
      { value: "all", label: L("全部来源", "All sources") },
      { value: "official", label: L("官方", "Official") },
      { value: "community", label: L("社区", "Community") },
      { value: "local", label: L("本机", "Local") },
    ],
    [L],
  );
  const discoverOriginOptions = useMemo<SelectOption<"all" | "official" | "community">[]>(
    () => [
      { value: "all", label: L("全部来源", "All sources") },
      { value: "official", label: L("官方", "Official") },
      { value: "community", label: L("社区", "Community") },
    ],
    [L],
  );
  const [view, setView] = useState<PluginsSubView>("installed");
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [pluginsDir, setPluginsDir] = useState("");
  const [loading, setLoading] = useState(true);

  // Installed view state (Direction A: 2-line rows + inline expand + +Add popover + Magpie-style filter)
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [installedKind, setInstalledKind] = useState("");
  const [installedOrigin, setInstalledOrigin] = useState<PluginOriginFilter>("all");

  // Add popover state
  const [addOpen, setAddOpen] = useState(false);
  const [sourceInput, setSourceInput] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [subpathInput, setSubpathInput] = useState("");
  const [refInput, setRefInput] = useState("");
  const [installing, setInstalling] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const sourceInputRef = useRef<HTMLInputElement>(null);

  // Action states
  const [checking, setChecking] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [updates, setUpdates] = useState<Record<string, PluginUpdateCheckItem>>({});
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string; target?: string } | null>(null);

  // Discover view state
  const [discoverData, setDiscoverData] = useState<PluginDiscoverResponse | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverQuery, setDiscoverQuery] = useState("");
  const [discoverKind, setDiscoverKind] = useState("");
  const [discoverOrigin, setDiscoverOrigin] = useState<"all" | "official" | "community">("all");
  const [discoverUninstalledOnly, setDiscoverUninstalledOnly] = useState(false);
  const [installingDiscoverKey, setInstallingDiscoverKey] = useState<string | null>(null);

  const applyPlugins = useCallback((list: PluginInfo[]) => {
    syncActivePlugins(list);
    setPlugins(list);
  }, []);

  const loadList = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.listPlugins();
      applyPlugins(res.plugins ?? []);
      setPluginsDir(res.dir ?? "");
    } catch (e) {
      setNotice({
        kind: "err",
        text: e instanceof Error ? e.message : L("加载插件列表失败", "Failed to load plugins"),
      });
    } finally {
      setLoading(false);
    }
  }, [L, applyPlugins]);

  const loadDiscover = useCallback(async (opts?: { refresh?: boolean; direct?: boolean }) => {
    setDiscoverLoading(true);
    try {
      const res = await api.discoverPlugins(opts);
      setDiscoverData(res);
    } catch (e) {
      setNotice({
        kind: "err",
        text: e instanceof Error ? e.message : L("扫描 GitHub 插件失败", "Failed to scan GitHub plugins"),
      });
    } finally {
      setDiscoverLoading(false);
    }
  }, [L]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (view === "discover" && !discoverData && !discoverLoading) {
      void loadDiscover();
    }
  }, [view, discoverData, discoverLoading, loadDiscover]);

  const targetSwitch = useRef<HTMLButtonElement>(null);
  const located = useRef(false);
  useEffect(() => {
    if (!initialPluginId || located.current || loading || notice?.kind === "err") return;
    located.current = true;
    if (targetSwitch.current) {
      setExpandedId(initialPluginId);
      targetSwitch.current.focus();
      targetSwitch.current.scrollIntoView({ block: "center" });
    } else {
      setDiscoverQuery(initialPluginId);
      setView("discover");
    }
  }, [initialPluginId, loading, notice]);

  // Focus input & close popover on outside click / Escape
  useEffect(() => {
    if (!addOpen) return;
    requestAnimationFrame(() => sourceInputRef.current?.focus());
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || addBtnRef.current?.contains(target)) return;
      setAddOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setAddOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [addOpen]);

  const installedByID = useMemo(() => {
    const map = new Map<string, PluginInfo>();
    for (const p of plugins) map.set(p.id, p);
    return map;
  }, [plugins]);

  const installedIDSet = useMemo(() => new Set(installedByID.keys()), [installedByID]);

  const installedFiltered = useMemo(
    () =>
      filterInstalledPlugins(plugins, {
        kind: installedKind,
        origin: installedOrigin,
      }),
    [plugins, installedKind, installedOrigin],
  );

  const discoveredFiltered = useMemo(
    () =>
      filterDiscoveredPlugins(discoverData?.plugins ?? [], installedIDSet, {
        kind: discoverKind,
        origin: discoverOrigin,
        uninstalledOnly: discoverUninstalledOnly,
        query: discoverQuery,
      }),
    [discoverData, installedIDSet, discoverKind, discoverOrigin, discoverUninstalledOnly, discoverQuery],
  );

  const updatableCount = useMemo(
    () => Object.values(updates).filter((u) => u.updateAvailable).length,
    [updates],
  );

  const handleInstall = async (e: React.FormEvent) => {
    e.preventDefault();
    const src = sourceInput.trim();
    if (!src || installing) return;
    setInstalling(true);
    setNotice(null);
    try {
      const res = await api.installPlugin({
        source: src,
        subpath: subpathInput.trim() || undefined,
        ref: refInput.trim() || undefined,
      });
      applyPlugins(res.plugins ?? []);
      clearInstalledUpdates(res.installed);
      setSourceInput("");
      setSubpathInput("");
      setRefInput("");
      setShowAdvanced(false);
      setAddOpen(false);
      setView("installed");
      if (res.installed && res.installed.length > 0) {
        setExpandedId(res.installed[0].id);
      }
      const namesZh = (res.installed ?? []).map((p) => p.name).join("、");
      const namesEn = (res.installed ?? []).map((p) => p.name).join(", ");
      const hasSkipped = Boolean(res.skipped && res.skipped.length > 0);
      setNotice({
        kind: "ok",
        text: L(
          `已安装 ${namesZh || "插件"}${hasSkipped ? `；已跳过：${res.skipped!.join("；")}` : ""}`,
          `Installed ${namesEn || "plugin"}${hasSkipped ? `; skipped: ${res.skipped!.join("; ")}` : ""}`,
        ),
      });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : L("安装失败", "Installation failed") });
    } finally {
      setInstalling(false);
    }
  };

  const handleInstallDiscovered = async (item: DiscoveredPlugin) => {
    const key = `${item.repo}:${item.id}`;
    if (installingDiscoverKey) return;
    setInstallingDiscoverKey(key);
    setNotice(null);
    try {
      const res = await api.installPlugin({
        source: item.source,
        subpath: item.subpath || undefined,
        only: [item.id],
      });
      applyPlugins(res.plugins ?? []);
      clearInstalledUpdates(res.installed);
      setNotice({
        kind: "ok",
        text: L(`已安装 ${item.name} (v${item.version})`, `Installed ${item.name} (v${item.version})`),
      });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : L("安装失败", "Installation failed") });
    } finally {
      setInstallingDiscoverKey(null);
    }
  };

  const clearInstalledUpdates = (installed: PluginInfo[]) => setUpdates((prev) => {
    const next = { ...prev };
    for (const p of installed) delete next[p.id];
    return next;
  });

  const updateBusy = checking || updatingId !== null || installing || !!installingDiscoverKey;

  const handleRefreshInstalled = async (id?: string) => {
    if (updateBusy) return;
    setChecking(true);
    setNotice(null);
    try {
      if (!id) {
        const reloaded = await api.reloadPlugins();
        applyPlugins(reloaded.plugins ?? []);
        setUpdates({});
        if (!reloaded.plugins?.length) return;
      }
      const { updates: items } = await api.checkPluginUpdates(id);
      setUpdates((prev) => {
        const next: Record<string, PluginUpdateCheckItem> = id ? { ...prev } : {};
        for (const item of items) next[item.id] = item;
        return next;
      });
      if (items.length) setNotice(checkNotice(items, L));
    } catch (err) {
      setNotice({ kind: "err", target: id, text: err instanceof Error ? err.message : L("检查更新失败", "Update check failed") });
    } finally {
      setChecking(false);
    }
  };

  const handleUpdate = async (id?: string) => {
    if (updateBusy) return;
    setUpdatingId(id ?? "__all__");
    setNotice(null);
    try {
      const res = id ? await api.updatePlugin(id) : await api.updateAllPlugins();
      applyPlugins(res.plugins);
      const results = "result" in res ? [res.result] : res.results;
      setUpdates((prev) => {
        const next = { ...prev };
        for (const r of results) {
          if (r.status === "failed") {
            next[r.id] = {
              ...(prev[r.id] ?? {
                checkable: true, sourceType: res.plugins.find((p) => p.id === r.id)?.sourceType ?? "",
                changeType: r.changeType ?? "none", updateAvailable: false,
              }),
              id: r.id, currentVersion: r.currentVersion, error: r.error,
            };
          } else delete next[r.id];
        }
        return next;
      });
      setNotice(updateNotice(results, L));
      if (results.some((r) => r.status === "updated")) onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", target: id, text: err instanceof Error ? err.message : L("更新失败", "Update failed") });
    } finally {
      setUpdatingId(null);
    }
  };

  const handleToggle = async (p: PluginInfo) => {
    if (togglingId) return;
    setTogglingId(p.id);
    setNotice(null);
    try {
      const res = await api.togglePlugin(p.id, !p.enabled);
      applyPlugins(res.plugins ?? []);
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : L("切换状态失败", "Failed to toggle plugin") });
    } finally {
      setTogglingId(null);
    }
  };

  const handleRemove = async (p: PluginInfo) => {
    if (removingId) return;
    setRemovingId(p.id);
    setNotice(null);
    try {
      const res = await api.removePlugin(p.id);
      applyPlugins(res.plugins ?? []);
      if (expandedId === p.id) setExpandedId(null);
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[p.id];
        return next;
      });
      setNotice({ kind: "ok", text: L(`已卸载 ${p.name}`, `Removed ${p.name}`) });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : L("卸载失败", "Failed to remove plugin") });
    } finally {
      setRemovingId(null);
    }
  };

  const resetInstalledFilters = () => {
    setInstalledKind("");
    setInstalledOrigin("all");
  };

  const resetDiscoverFilters = () => {
    setDiscoverKind("");
    setDiscoverOrigin("all");
    setDiscoverUninstalledOnly(false);
    setDiscoverQuery("");
  };

  const hasActiveInstalledFilter = installedKind !== "" || installedOrigin !== "all";
  const hasActiveDiscoverFilter =
    discoverKind !== "" ||
    discoverOrigin !== "all" ||
    discoverUninstalledOnly ||
    discoverQuery.trim() !== "";

  return (
    <div className="plg-tab-wrap">
      <div className="settings-head">
        <div className="plg-head-left">
          <span>{L("插件", "Plugins")}</span>
          <div className="plg-seg" role="tablist" aria-label={L("插件视图切换", "Plugins view")}>
            <button
              type="button"
              role="tab"
              aria-selected={view === "installed"}
              className={`plg-seg-btn${view === "installed" ? " is-active" : ""}`}
              onClick={() => {
                setView("installed");
                setAddOpen(false);
              }}
            >
              <span>{L("已安装", "Installed")}</span>
              {plugins.length > 0 && <span className="plg-seg-count">{plugins.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "discover"}
              className={`plg-seg-btn${view === "discover" ? " is-active" : ""}`}
              onClick={() => {
                setView("discover");
                setAddOpen(false);
              }}
            >
              <Compass size={12} />
              <span>{L("发现", "Discover")}</span>
            </button>
          </div>
        </div>

        <div className="plg-head-right">
          {view === "installed" && updatableCount > 0 && (
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={updateBusy}
              onClick={() => void handleUpdate()}
            >
              <ArrowUp size={12} />
              <span>
                {updatingId === "__all__"
                  ? L("更新中…", "Updating…")
                  : L(`全部更新 (${updatableCount})`, `Update all (${updatableCount})`)}
              </span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title={
              view === "installed"
                ? L("重载目录并检查更新", "Reload directory and check updates")
                : L("重新扫描 GitHub 仓库", "Rescan GitHub repositories")
            }
            aria-label={
              view === "installed"
                ? L("重载目录并检查更新", "Reload directory and check updates")
                : L("重新扫描 GitHub 仓库", "Rescan GitHub repositories")
            }
            disabled={view === "installed" ? updateBusy : discoverLoading}
            onClick={() =>
              view === "installed"
                ? void handleRefreshInstalled()
                : void loadDiscover({ refresh: true })
            }
          >
            <RefreshCw
              size={14}
              className={
                (view === "installed" && checking) || (view === "discover" && discoverLoading)
                  ? "cli-spin"
                  : undefined
              }
            />
          </button>
          <button
            ref={addBtnRef}
            type="button"
            className="btn primary btn-sm"
            aria-expanded={addOpen}
            onClick={() => setAddOpen((v) => !v)}
          >
            <Plus size={12} />
            <span>{L("添加", "Add")}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            title={L("关闭", "Close")}
            aria-label={L("关闭设置", "Close settings")}
            onClick={onClose}
          >
            <X size={16} />
          </button>
        </div>
      </div>

      {addOpen && (
        <div ref={popoverRef} className="plg-add-popover" role="dialog" aria-label={L("添加插件", "Add plugin")}>
          <div className="plg-pop-head">
            <span>{L("从仓库或目录安装", "Install from repo or path")}</span>
            <button
              type="button"
              className="icon-btn plg-pop-close"
              aria-label={L("关闭添加浮层", "Close add popover")}
              onClick={() => setAddOpen(false)}
            >
              <X size={13} />
            </button>
          </div>
          <div className="plg-pop-sub">
            {L(
              "支持 GitHub 短写、Git 仓库地址、压缩包 URL 或本机路径（合集仓自动展开）。",
              "Supports GitHub shorthand, Git URLs, archive URLs, or local paths (monorepos expand automatically).",
            )}
          </div>
          <form className="plg-pop-form" onSubmit={handleInstall}>
            <div className="plg-pop-row">
              <input
                ref={sourceInputRef}
                type="text"
                className="plg-input"
                value={sourceInput}
                onChange={(e) => setSourceInput(e.target.value)}
                placeholder={L("如 meow-club/clowder-ai-air-plugin", "e.g., meow-club/clowder-ai-air-plugin")}
                disabled={installing}
              />
              <button
                type="submit"
                className="btn primary btn-sm"
                disabled={updateBusy || !sourceInput.trim()}
              >
                <Download size={12} />
                <span>{installing ? L("安装中…", "Installing…") : L("安装", "Install")}</span>
              </button>
            </div>
            <div className="plg-pop-foot">
              <button
                type="button"
                className="plg-adv-toggle"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <ChevronDown size={12} className={showAdvanced ? "is-open" : undefined} />
                <span>{L("指定子目录或分支", "Subpath or git ref")}</span>
              </button>
              {view !== "discover" && (
                <button
                  type="button"
                  className="plg-pop-link"
                  onClick={() => {
                    setAddOpen(false);
                    setView("discover");
                  }}
                >
                  {L("去发现页浏览 →", "Browse Discover →")}
                </button>
              )}
            </div>
            {showAdvanced && (
              <div className="plg-adv-fields">
                <input
                  type="text"
                  className="plg-input is-sm"
                  value={subpathInput}
                  onChange={(e) => setSubpathInput(e.target.value)}
                  placeholder={L("子目录（如 plugins/icode）", "Subpath (e.g., plugins/icode)")}
                  disabled={installing}
                />
                <input
                  type="text"
                  className="plg-input is-sm"
                  value={refInput}
                  onChange={(e) => setRefInput(e.target.value)}
                  placeholder={L("分支 / Tag / Commit", "Branch / Tag / Commit")}
                  disabled={installing}
                />
              </div>
            )}
          </form>
        </div>
      )}

      <div className="plg-body">
        {notice && (
          <div className={`plg-notice ${notice.kind === "err" ? "is-err" : "is-ok"}`} role="status">
            {notice.kind === "err" ? <AlertTriangle size={13} /> : <Check size={13} />}
            <span>{notice.text}</span>
            {notice.target && (
              <button type="button" className="btn ghost btn-sm" onClick={() => {
                setView("installed");
                resetInstalledFilters();
                setExpandedId(notice.target!);
                requestAnimationFrame(() => document.getElementById(`plugin-row-${notice.target}`)?.scrollIntoView({ block: "center" }));
              }}>{L("查看", "View")}</button>
            )}
            <button
              type="button"
              className="plg-notice-dismiss"
              aria-label={L("关闭提示", "Dismiss notice")}
              onClick={() => setNotice(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {view === "installed" ? (
          <>
            {plugins.length > 0 && (
              <div className="plg-filter-bar" aria-label={L("插件筛选", "Filter plugins")}>
                <div className="plg-kind-strip" role="group" aria-label={L("按类型筛选", "Filter by kind")}>
                  {installedFiltered.kindChips.map((chip) => (
                    <button
                      key={chip.kind || "__all__"}
                      type="button"
                      className={`plg-chip${installedKind === chip.kind ? " is-on" : ""}`}
                      aria-pressed={installedKind === chip.kind}
                      onClick={() => setInstalledKind(chip.kind)}
                    >
                      <span>{chip.label}</span>
                      <span className="plg-chip-cnt">{chip.count}</span>
                    </button>
                  ))}
                </div>
                <div className="plg-filter-right">
                  <SelectField
                    variant="filter"
                    align="right"
                    defaultValue="all"
                    ariaLabel={L("按来源筛选", "Filter by source")}
                    value={installedOrigin}
                    options={installedOriginOptions}
                    onChange={setInstalledOrigin}
                  />
                </div>
              </div>
            )}

            {loading ? (
              <div className="plg-empty">{L("加载中…", "Loading…")}</div>
            ) : plugins.length === 0 ? (
              <div className="plg-empty">
                <Puzzle size={22} />
                <div className="plg-empty-title">{L("尚未安装外部插件", "No plugins installed yet")}</div>
                <div className="plg-empty-sub">
                  {L("点右上角「添加」粘贴 Git 仓库，或切到「发现」浏览带", "Click Add to install from a Git repository, or switch to Discover to browse official and community repos tagged")}{" "}
                  <code>clowder-plugin</code>
                  {L(" 标签的官方与社区插件。", ".")}
                </div>
                <button
                  type="button"
                  className="btn ghost btn-sm plg-empty-cta"
                  onClick={() => setView("discover")}
                >
                  <Compass size={12} />
                  <span>{L("浏览发现页", "Browse Discover")}</span>
                </button>
              </div>
            ) : installedFiltered.items.length === 0 ? (
              <div className="plg-empty is-compact">
                <div className="plg-empty-title">{L("没有符合条件的插件", "No matching plugins")}</div>
                {hasActiveInstalledFilter && (
                  <button
                    type="button"
                    className="btn ghost btn-sm plg-empty-cta"
                    onClick={resetInstalledFilters}
                  >
                    {L("显示全部", "Show all")}
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="plg-list">
                  {installedFiltered.items.map((p) => {
                    const isOpen = expandedId === p.id;
                    const upd = updates[p.id];
                    const origin = installedPluginOrigin(p);
                    const catPreset = findCatCafePreset(presets, p.id);
                    const webHref = repoWebURL(p);
                    const isBusy =
                      updateBusy ||
                      togglingId === p.id ||
                      removingId === p.id;

                    return (
                      <div key={p.id} id={`plugin-row-${p.id}`} className="plg-row-wrap">
                        <div
                          className={`plg-row${!p.enabled ? " is-disabled" : ""}${isOpen ? " is-open" : ""}`}
                          role="button"
                          tabIndex={0}
                          aria-expanded={isOpen}
                          onClick={() => setExpandedId(isOpen ? null : p.id)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              setExpandedId(isOpen ? null : p.id);
                            }
                          }}
                        >
                          <PluginIcon plugin={p} />

                          <div className="plg-main">
                            <div className="plg-title-line">
                              <span className="plg-name">{p.name}</span>
                              <span className="plg-ver">v{p.version}</span>
                              {upd?.error && <span className="plg-tag is-err">{L("失败", "Failed")}</span>}
                              {upd?.checkable === false && <span className="plg-tag">{L("需重装", "Reinstall")}</span>}
                              {p.status === "error" && (
                                <span className="plg-tag is-err">{L("加载异常", "Load error")}</span>
                              )}
                              {upd?.updateAvailable && (
                                <span className="plg-tag is-accent">{upd.changeType === "content" ? L("内容更新", "Content update") : `→ v${upd.latestVersion}`}</span>
                              )}
                            </div>
                            <div className="plg-desc">
                              {p.error
                                ? p.error
                                : p.description || `${formatPluginKindLabel(p.kind)} · ${p.id}`}
                            </div>
                          </div>

                          <div
                            className="plg-actions"
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            {upd?.updateAvailable && (
                              <button
                                type="button"
                                className="btn primary btn-sm"
                                disabled={isBusy}
                                onClick={() => void handleUpdate(p.id)}
                              >
                                <ArrowUp size={12} />
                                <span>{updatingId === p.id ? L("更新中…", "Updating…") : L("更新", "Update")}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className={`plg-switch${p.enabled ? " is-on" : ""}`}
                              ref={p.id === initialPluginId ? targetSwitch : undefined}
                              role="switch"
                              aria-checked={p.enabled}
                              aria-label={
                                p.enabled
                                  ? L(`禁用 ${p.name}`, `Disable ${p.name}`)
                                  : L(`启用 ${p.name}`, `Enable ${p.name}`)
                              }
                              disabled={isBusy}
                              onClick={() => void handleToggle(p)}
                            >
                              <span className="plg-switch-thumb" />
                            </button>
                            <span className={`plg-chev${isOpen ? " is-open" : ""}`} aria-hidden="true">
                              <ChevronRight size={14} />
                            </span>
                          </div>
                        </div>

                        {isOpen && (
                          <div className="plg-expand">
                            <div className="plg-kv-grid">
                              <span className="plg-kv-k">{L("标识", "ID")}</span>
                              <span className="plg-kv-v is-mono">
                                {p.id} · {formatPluginKindLabel(p.kind)} ·{" "}
                                {origin === "official"
                                  ? L("官方", "Official")
                                  : origin === "community"
                                    ? L("社区", "Community")
                                    : L("本机", "Local")}
                              </span>

                              <span className="plg-kv-k">{L("来源", "Source")}</span>
                              <span className="plg-kv-v is-mono">
                                {webHref ? (
                                  <a
                                    className="plg-repo-link"
                                    href={webHref}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    <span>{compactSourceLabel(p, resolvedLocale)}</span>
                                    <ExternalLink size={10} />
                                  </a>
                                ) : (
                                  compactSourceLabel(p, resolvedLocale)
                                )}
                              </span>

                              {p.capabilities && p.capabilities.length > 0 && (
                                <>
                                  <span className="plg-kv-k">{L("注入能力", "Capabilities")}</span>
                                  <div className="plg-cap-list">
                                    {p.capabilities.map((cap) => (
                                      <span key={cap} className="plg-cap-pill">
                                        {cap}
                                      </span>
                                    ))}
                                    {p.hasHook && (
                                      <span
                                        className="plg-cap-pill"
                                        title={L(
                                          `可执行 Hook：${(p.hookActions ?? []).join(", ")}`,
                                          `Executable hooks: ${(p.hookActions ?? []).join(", ")}`,
                                        )}
                                      >
                                        {L("Hook 脚本", "Hook script")}
                                      </span>
                                    )}
                                  </div>
                                </>
                              )}

                              {uiStyle === "catcafe" && (p.avatarUrl || catPreset) && (
                                <>
                                  <span className="plg-kv-k">{L("猫咖角色", "Cat Cafe persona")}</span>
                                  <div>
                                    <span className="plg-cat-chip">
                                      {(p.avatarUrl || catPreset?.avatar) && (
                                        <img
                                          src={p.avatarUrl || catPreset?.avatar}
                                          alt=""
                                          width={18}
                                          height={18}
                                          draggable={false}
                                        />
                                      )}
                                      <span>
                                        {catPreset
                                          ? `${catPreset.nickname}${catPreset.breed ? ` · ${catPreset.breed}` : ""}`
                                          : p.name}
                                      </span>
                                    </span>
                                  </div>
                                </>
                              )}
                            </div>

                            {p.error && (
                              <div className="plg-err-line">
                                <AlertTriangle size={12} />
                                <span>{p.error}</span>
                              </div>
                            )}
                            {(!p.source || p.sourceType === "archive") && (
                              <div className="plg-err-line">{p.source
                                ? L("压缩包无法自动检查更新", "Archives cannot be checked automatically")
                                : L("未登记来源，无法自动检查更新", "No source registered for automatic checks")}</div>
                            )}
                            {upd?.error && (
                              <div className="plg-err-line">
                                <AlertTriangle size={12} />
                                <span>{upd.error}</span>
                              </div>
                            )}

                            <div className="plg-exp-foot">
                              <span className="plg-dir-mono" title={p.dir}>
                                {p.dir}
                              </span>
                              <div className="plg-exp-actions">
                                {p.source && (p.sourceType === "local" || p.sourceType === "git") ? (
                                  <button
                                    type="button"
                                    className="btn ghost btn-sm"
                                    disabled={isBusy}
                                    onClick={() => void handleRefreshInstalled(p.id)}
                                  >
                                    <RefreshCw
                                      size={12}
                                      className={checking ? "cli-spin" : undefined}
                                    />
                                    <span>{checking ? L("检查中…", "Checking…") : L("检查更新", "Check updates")}</span>
                                  </button>
                                ) : (
                                  <button type="button" className="btn ghost btn-sm" disabled={isBusy} onClick={() => {
                                    setSourceInput(p.source ?? "");
                                    setSubpathInput(p.subpath ?? "");
                                    setRefInput(p.ref ?? "");
                                    setShowAdvanced(!!p.subpath || !!p.ref);
                                    setAddOpen(true);
                                  }}>{p.source ? L("重新安装", "Reinstall") : L("添加来源", "Add source")}</button>
                                )}
                                <button
                                  type="button"
                                  className="btn ghost btn-sm plg-danger-btn"
                                  disabled={isBusy}
                                  onClick={() => void handleRemove(p)}
                                >
                                  <Trash2 size={12} />
                                  <span>{removingId === p.id ? L("卸载中…", "Removing…") : L("卸载", "Remove")}</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <div className="plg-foot-note">
                  <span>{L("点击任意插件查看来源、注入能力与本地目录", "Click any plugin to view source, capabilities, and local path")}</span>
                  {pluginsDir && (
                    <span className="plg-dir-mono" title={pluginsDir}>
                      {pluginsDir}
                    </span>
                  )}
                </div>
              </>
            )}
          </>
        ) : (
          <>
            <div className="plg-discover-controls">
              <div className="plg-search-wrap">
                <Search size={13} className="plg-search-ic" />
                <input
                  type="text"
                  className="plg-search-input"
                  value={discoverQuery}
                  onChange={(e) => setDiscoverQuery(e.target.value)}
                  placeholder={L("搜索插件名称、ID、描述或 GitHub 仓库…", "Search plugins by name, ID, description, or GitHub repo…")}
                />
                {discoverQuery && (
                  <button
                    type="button"
                    className="plg-search-clear"
                    aria-label={L("清空搜索", "Clear search")}
                    onClick={() => setDiscoverQuery("")}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <div className="plg-filter-bar" aria-label={L("发现页筛选", "Filter discovered plugins")}>
                <div className="plg-kind-strip" role="group" aria-label={L("按类型筛选", "Filter by kind")}>
                  {discoveredFiltered.kindChips.map((chip) => (
                    <button
                      key={chip.kind || "__all__"}
                      type="button"
                      className={`plg-chip${discoverKind === chip.kind ? " is-on" : ""}`}
                      aria-pressed={discoverKind === chip.kind}
                      onClick={() => setDiscoverKind(chip.kind)}
                    >
                      <span>{chip.label}</span>
                      <span className="plg-chip-cnt">{chip.count}</span>
                    </button>
                  ))}
                </div>
                <div className="plg-filter-right">
                  <button
                    type="button"
                    className={`plg-chip${discoverUninstalledOnly ? " is-on" : ""}`}
                    aria-pressed={discoverUninstalledOnly}
                    onClick={() => setDiscoverUninstalledOnly((v) => !v)}
                  >
                    <span>{L("未安装", "Not installed")}</span>
                  </button>
                  <SelectField
                    variant="filter"
                    align="right"
                    defaultValue="all"
                    ariaLabel={L("按来源筛选", "Filter by source")}
                    value={discoverOrigin}
                    options={discoverOriginOptions}
                    onChange={setDiscoverOrigin}
                  />
                </div>
              </div>
            </div>

            {discoverData?.error && (
              <div className="plg-notice is-err" role="status">
                <AlertTriangle size={13} />
                <span>{discoverData.error}</span>
              </div>
            )}

            {discoverLoading && !discoverData ? (
              <div className="plg-empty">{L("正在扫描 GitHub 仓库…", "Scanning GitHub repositories…")}</div>
            ) : discoveredFiltered.items.length === 0 ? (
              <div className="plg-empty is-compact">
                <Compass size={20} />
                <div className="plg-empty-title">
                  {hasActiveDiscoverFilter
                    ? L("没有符合条件的插件", "No matching plugins")
                    : L("暂未发现外部插件", "No plugins discovered yet")}
                </div>
                {hasActiveDiscoverFilter ? (
                  <button
                    type="button"
                    className="btn ghost btn-sm plg-empty-cta"
                    onClick={resetDiscoverFilters}
                  >
                    {L("显示全部", "Show all")}
                  </button>
                ) : (
                  <div className="plg-empty-sub">
                    {L("在 GitHub 仓库添加", "Add the")} <code>clowder-plugin</code>{" "}
                    {L("topic 并包含", "topic and a")} <code>clowder-plugin.json</code>{" "}
                    {L("，即可免提交自动收录。", "manifest to a GitHub repo for automatic discovery.")}
                  </div>
                )}
              </div>
            ) : (
              <>
                <div className="plg-list">
                  {discoveredFiltered.items.map((item) => {
                    const key = `${item.repo}:${item.id}`;
                    const isInstalled = installedByID.has(item.id) || Boolean(item.installed);
                    const isInstalling = installingDiscoverKey === key;

                    return (
                      <div key={key} className="plg-row-wrap">
                        <div className="plg-row is-static">
                          <PluginIcon plugin={item} />

                          <div className="plg-main">
                            <div className="plg-title-line">
                              <span className="plg-name">{item.name}</span>
                              <span className="plg-ver">v{item.version}</span>
                              {item.official ? (
                                <span className="plg-tag is-accent">{L("官方", "Official")}</span>
                              ) : (
                                <span className="plg-tag">{L("社区", "Community")}</span>
                              )}
                              {item.hasHook && (
                                <span
                                  className="plg-tag"
                                  title={L(
                                    `包含可执行 Hook 脚本：${(item.hookActions ?? []).join(", ") || "自定义逻辑"}`,
                                    `Includes executable hook scripts: ${(item.hookActions ?? []).join(", ") || "custom logic"}`,
                                  )}
                                >
                                  <Terminal size={10} />
                                  <span>Hook</span>
                                </span>
                              )}
                            </div>
                            <div className="plg-desc">
                              {item.description || formatPluginKindLabel(item.kind)}
                            </div>
                            <div className="plg-disc-meta">
                              <a
                                className="plg-repo-link"
                                href={item.repoUrl}
                                target="_blank"
                                rel="noreferrer"
                              >
                                <span>{item.repo}</span>
                                <ExternalLink size={10} />
                              </a>
                              <span className="plg-stars" title="GitHub Stars">
                                <Star size={10} />
                                <span>{item.stars}</span>
                              </span>
                            </div>
                          </div>

                          <div className="plg-actions">
                            {isInstalled ? (
                              <span className="plg-installed-pill">
                                <Check size={12} />
                                <span>{L("已安装", "Installed")}</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="btn primary btn-sm"
                                disabled={updateBusy}
                                onClick={() => void handleInstallDiscovered(item)}
                              >
                                <Download size={12} />
                                <span>{isInstalling ? L("安装中…", "Installing…") : L("安装", "Install")}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="plg-foot-note">
                  <span>
                    {L("自动收录 GitHub", "Automatically indexed from GitHub")}{" "}
                    <code>topic:{discoverData?.topic || "clowder-plugin"}</code>{" "}
                    {L("仓库（免 PR）；社区插件未经审核。", "repos (no PR needed); community plugins are unreviewed.")}
                  </span>
                  {discoverData && (
                    <span>
                      {discoverData.source === "catalog"
                        ? L("预聚合索引", "Catalog index")
                        : discoverData.source === "github"
                          ? L("GitHub 实时", "Live GitHub")
                          : L("本地缓存", "Local cache")}
                    </span>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
