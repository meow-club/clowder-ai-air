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
  type PluginDiscoverResponse,
  type PluginInfo,
  type PluginUpdateCheckItem,
} from "../lib/api";
import {
  type PluginOriginFilter,
  filterDiscoveredPlugins,
  filterInstalledPlugins,
  formatPluginKindLabel,
  installedPluginOrigin,
} from "../lib/pluginFilter";
import { syncActivePlugins } from "../lib/activePlugins";
import { findCatCafePreset, useUIStyle } from "../lib/uiStyle";
import "./PluginsSettingsTab.css";

interface PluginsSettingsTabProps {
  initialPluginId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

type PluginsSubView = "installed" | "discover";

function compactSourceLabel(p: PluginInfo): string {
  if (!p.source) return p.sourceType === "manual" ? "本机目录" : p.sourceType;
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
  const { uiStyle, presets } = useUIStyle();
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
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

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
      setNotice({ kind: "err", text: e instanceof Error ? e.message : "加载插件列表失败" });
    } finally {
      setLoading(false);
    }
  }, [applyPlugins]);

  const loadDiscover = useCallback(async (opts?: { refresh?: boolean; direct?: boolean }) => {
    setDiscoverLoading(true);
    try {
      const res = await api.discoverPlugins(opts);
      setDiscoverData(res);
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : "扫描 GitHub 插件失败" });
    } finally {
      setDiscoverLoading(false);
    }
  }, []);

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
      setSourceInput("");
      setSubpathInput("");
      setRefInput("");
      setShowAdvanced(false);
      setAddOpen(false);
      setView("installed");
      if (res.installed && res.installed.length > 0) {
        setExpandedId(res.installed[0].id);
      }
      const names = (res.installed ?? []).map((p) => p.name).join("、");
      const skippedNote =
        res.skipped && res.skipped.length > 0 ? `；已跳过：${res.skipped.join("；")}` : "";
      setNotice({ kind: "ok", text: `已安装 ${names || "插件"}${skippedNote}` });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "安装失败" });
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
      setNotice({ kind: "ok", text: `已安装 ${item.name} (v${item.version})` });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "安装失败" });
    } finally {
      setInstallingDiscoverKey(null);
    }
  };

  const handleRefreshInstalled = async () => {
    if (checking) return;
    setChecking(true);
    setNotice(null);
    try {
      const reloaded = await api.reloadPlugins();
      applyPlugins(reloaded.plugins ?? []);
      if ((reloaded.plugins ?? []).length > 0) {
        const res = await api.checkPluginUpdates();
        const map: Record<string, PluginUpdateCheckItem> = {};
        let avail = 0;
        for (const item of res.updates ?? []) {
          map[item.id] = item;
          if (item.updateAvailable) avail++;
        }
        setUpdates(map);
        setNotice({
          kind: "ok",
          text: avail > 0 ? `检测到 ${avail} 个插件有新版本` : "已重载并核验，全部插件已是最新",
        });
      } else {
        setNotice({ kind: "ok", text: "已重新扫描插件目录" });
      }
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "检查更新失败" });
    } finally {
      setChecking(false);
    }
  };

  const handleUpdateOne = async (id: string) => {
    if (updatingId) return;
    setUpdatingId(id);
    setNotice(null);
    try {
      const res = await api.updatePlugin(id);
      applyPlugins(res.plugins ?? []);
      setUpdates((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
      setNotice({ kind: "ok", text: `已更新 ${res.plugin.name} 至 v${res.plugin.version}` });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "更新失败" });
    } finally {
      setUpdatingId(null);
    }
  };

  const handleUpdateAll = async () => {
    if (updatingId) return;
    setUpdatingId("__all__");
    setNotice(null);
    try {
      const res = await api.updateAllPlugins();
      applyPlugins(res.plugins ?? []);
      setUpdates({});
      if (res.errors && res.errors.length > 0) {
        setNotice({ kind: "err", text: `部分插件更新失败：${res.errors.join("；")}` });
      } else {
        setNotice({
          kind: "ok",
          text:
            res.updated && res.updated.length > 0
              ? `已更新 ${res.updated.map((p) => p.name).join("、")}`
              : "没有需要更新的插件",
        });
      }
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "批量更新失败" });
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
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "切换状态失败" });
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
      setNotice({ kind: "ok", text: `已卸载 ${p.name}` });
      onChanged?.();
    } catch (err) {
      setNotice({ kind: "err", text: err instanceof Error ? err.message : "卸载失败" });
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
          <span>插件</span>
          <div className="plg-seg" role="tablist" aria-label="插件视图切换">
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
              <span>已安装</span>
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
              <span>发现</span>
            </button>
          </div>
        </div>

        <div className="plg-head-right">
          {view === "installed" && updatableCount > 0 && (
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={updatingId !== null}
              onClick={() => void handleUpdateAll()}
            >
              <ArrowUp size={12} />
              <span>{updatingId === "__all__" ? "更新中…" : `更新 (${updatableCount})`}</span>
            </button>
          )}
          <button
            type="button"
            className="icon-btn"
            title={view === "installed" ? "重载目录并检查更新" : "重新扫描 GitHub 仓库"}
            aria-label={view === "installed" ? "重载目录并检查更新" : "重新扫描 GitHub 仓库"}
            disabled={view === "installed" ? checking : discoverLoading}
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
            <span>添加</span>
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

      {addOpen && (
        <div ref={popoverRef} className="plg-add-popover" role="dialog" aria-label="添加插件">
          <div className="plg-pop-head">
            <span>从仓库或目录安装</span>
            <button
              type="button"
              className="icon-btn plg-pop-close"
              aria-label="关闭添加浮层"
              onClick={() => setAddOpen(false)}
            >
              <X size={13} />
            </button>
          </div>
          <div className="plg-pop-sub">
            支持 GitHub 短写、Git 仓库地址、压缩包 URL 或本机路径（合集仓自动展开）。
          </div>
          <form className="plg-pop-form" onSubmit={handleInstall}>
            <div className="plg-pop-row">
              <input
                ref={sourceInputRef}
                type="text"
                className="plg-input"
                value={sourceInput}
                onChange={(e) => setSourceInput(e.target.value)}
                placeholder="如 meow-club/clowder-ai-air-plugin"
                disabled={installing}
              />
              <button
                type="submit"
                className="btn primary btn-sm"
                disabled={installing || !sourceInput.trim()}
              >
                <Download size={12} />
                <span>{installing ? "安装中…" : "安装"}</span>
              </button>
            </div>
            <div className="plg-pop-foot">
              <button
                type="button"
                className="plg-adv-toggle"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <ChevronDown size={12} className={showAdvanced ? "is-open" : undefined} />
                <span>指定子目录或分支</span>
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
                  去发现页浏览 →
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
                  placeholder="子目录（如 plugins/icode）"
                  disabled={installing}
                />
                <input
                  type="text"
                  className="plg-input is-sm"
                  value={refInput}
                  onChange={(e) => setRefInput(e.target.value)}
                  placeholder="分支 / Tag / Commit"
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
            <button
              type="button"
              className="plg-notice-dismiss"
              aria-label="关闭提示"
              onClick={() => setNotice(null)}
            >
              <X size={12} />
            </button>
          </div>
        )}

        {view === "installed" ? (
          <>
            {plugins.length > 0 && (
              <div className="plg-filter-bar" aria-label="插件筛选">
                <div className="plg-kind-strip" role="group" aria-label="按类型筛选">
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
                  <label className="plg-select-wrap">
                    <select
                      className="plg-select"
                      aria-label="按来源筛选"
                      value={installedOrigin}
                      onChange={(e) => setInstalledOrigin(e.target.value as PluginOriginFilter)}
                    >
                      <option value="all">全部来源</option>
                      <option value="official">官方</option>
                      <option value="community">社区</option>
                      <option value="local">本机</option>
                    </select>
                  </label>
                </div>
              </div>
            )}

            {loading ? (
              <div className="plg-empty">加载中…</div>
            ) : plugins.length === 0 ? (
              <div className="plg-empty">
                <Puzzle size={22} />
                <div className="plg-empty-title">尚未安装外部插件</div>
                <div className="plg-empty-sub">
                  点右上角「添加」粘贴 Git 仓库，或切到「发现」浏览带 <code>clowder-plugin</code>{" "}
                  标签的官方与社区插件。
                </div>
                <button
                  type="button"
                  className="btn ghost btn-sm plg-empty-cta"
                  onClick={() => setView("discover")}
                >
                  <Compass size={12} />
                  <span>浏览发现页</span>
                </button>
              </div>
            ) : installedFiltered.items.length === 0 ? (
              <div className="plg-empty is-compact">
                <div className="plg-empty-title">没有符合条件的插件</div>
                {hasActiveInstalledFilter && (
                  <button
                    type="button"
                    className="btn ghost btn-sm plg-empty-cta"
                    onClick={resetInstalledFilters}
                  >
                    显示全部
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
                      updatingId === p.id ||
                      updatingId === "__all__" ||
                      togglingId === p.id ||
                      removingId === p.id;

                    return (
                      <div key={p.id} className="plg-row-wrap">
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
                          <div className="plg-icon-slot">
                            {p.iconUrl ? (
                              <img src={p.iconUrl} alt="" width={22} height={22} draggable={false} />
                            ) : (
                              <span
                                className="plg-icon-fallback"
                                style={{ background: p.color || "#6b6962" }}
                              >
                                {p.name.slice(0, 1).toUpperCase()}
                              </span>
                            )}
                          </div>

                          <div className="plg-main">
                            <div className="plg-title-line">
                              <span className="plg-name">{p.name}</span>
                              <span className="plg-ver">v{p.version}</span>
                              {p.status === "error" && (
                                <span className="plg-tag is-err">加载异常</span>
                              )}
                              {upd?.updateAvailable && (
                                <span className="plg-tag is-accent">可更新</span>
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
                                onClick={() => void handleUpdateOne(p.id)}
                              >
                                <ArrowUp size={12} />
                                <span>{updatingId === p.id ? "更新中…" : "更新"}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className={`plg-switch${p.enabled ? " is-on" : ""}`}
                              ref={p.id === initialPluginId ? targetSwitch : undefined}
                              role="switch"
                              aria-checked={p.enabled}
                              aria-label={p.enabled ? `禁用 ${p.name}` : `启用 ${p.name}`}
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
                              <span className="plg-kv-k">标识</span>
                              <span className="plg-kv-v is-mono">
                                {p.id} · {formatPluginKindLabel(p.kind)} ·{" "}
                                {origin === "official" ? "官方" : origin === "community" ? "社区" : "本机"}
                              </span>

                              <span className="plg-kv-k">来源</span>
                              <span className="plg-kv-v is-mono">
                                {webHref ? (
                                  <a
                                    className="plg-repo-link"
                                    href={webHref}
                                    target="_blank"
                                    rel="noreferrer"
                                  >
                                    <span>{compactSourceLabel(p)}</span>
                                    <ExternalLink size={10} />
                                  </a>
                                ) : (
                                  compactSourceLabel(p)
                                )}
                              </span>

                              {p.capabilities && p.capabilities.length > 0 && (
                                <>
                                  <span className="plg-kv-k">注入能力</span>
                                  <div className="plg-cap-list">
                                    {p.capabilities.map((cap) => (
                                      <span key={cap} className="plg-cap-pill">
                                        {cap}
                                      </span>
                                    ))}
                                    {p.hasHook && (
                                      <span
                                        className="plg-cap-pill"
                                        title={`可执行 Hook：${(p.hookActions ?? []).join(", ")}`}
                                      >
                                        Hook 脚本
                                      </span>
                                    )}
                                  </div>
                                </>
                              )}

                              {uiStyle === "catcafe" && (p.avatarUrl || catPreset) && (
                                <>
                                  <span className="plg-kv-k">猫咖角色</span>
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
                            {upd?.error && (
                              <div className="plg-err-line">
                                <AlertTriangle size={12} />
                                <span>更新检查失败：{upd.error}</span>
                              </div>
                            )}

                            <div className="plg-exp-foot">
                              <span className="plg-dir-mono" title={p.dir}>
                                {p.dir}
                              </span>
                              <div className="plg-exp-actions">
                                {p.source && (
                                  <button
                                    type="button"
                                    className="btn ghost btn-sm"
                                    disabled={isBusy}
                                    onClick={() => void handleUpdateOne(p.id)}
                                  >
                                    <RefreshCw
                                      size={12}
                                      className={updatingId === p.id ? "cli-spin" : undefined}
                                    />
                                    <span>{updatingId === p.id ? "同步中…" : "检查更新"}</span>
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn ghost btn-sm plg-danger-btn"
                                  disabled={isBusy}
                                  onClick={() => void handleRemove(p)}
                                >
                                  <Trash2 size={12} />
                                  <span>{removingId === p.id ? "卸载中…" : "卸载"}</span>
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
                  <span>点击任意插件查看来源、注入能力与本地目录</span>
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
                  placeholder="搜索插件名称、ID、描述或 GitHub 仓库…"
                />
                {discoverQuery && (
                  <button
                    type="button"
                    className="plg-search-clear"
                    aria-label="清空搜索"
                    onClick={() => setDiscoverQuery("")}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>

              <div className="plg-filter-bar" aria-label="发现页筛选">
                <div className="plg-kind-strip" role="group" aria-label="按类型筛选">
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
                    <span>未安装</span>
                  </button>
                  <label className="plg-select-wrap">
                    <select
                      className="plg-select"
                      aria-label="按来源筛选"
                      value={discoverOrigin}
                      onChange={(e) =>
                        setDiscoverOrigin(e.target.value as "all" | "official" | "community")
                      }
                    >
                      <option value="all">全部来源</option>
                      <option value="official">官方</option>
                      <option value="community">社区</option>
                    </select>
                  </label>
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
              <div className="plg-empty">正在扫描 GitHub 仓库…</div>
            ) : discoveredFiltered.items.length === 0 ? (
              <div className="plg-empty is-compact">
                <Compass size={20} />
                <div className="plg-empty-title">
                  {hasActiveDiscoverFilter ? "没有符合条件的插件" : "暂未发现外部插件"}
                </div>
                {hasActiveDiscoverFilter ? (
                  <button
                    type="button"
                    className="btn ghost btn-sm plg-empty-cta"
                    onClick={resetDiscoverFilters}
                  >
                    显示全部
                  </button>
                ) : (
                  <div className="plg-empty-sub">
                    在 GitHub 仓库添加 <code>clowder-plugin</code> topic 并包含{" "}
                    <code>clowder-plugin.json</code>，即可免提交自动收录。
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
                          <div className="plg-icon-slot">
                            {item.iconUrl ? (
                              <img src={item.iconUrl} alt="" width={22} height={22} draggable={false} />
                            ) : (
                              <span
                                className="plg-icon-fallback"
                                style={{ background: item.color || "#6b6962" }}
                              >
                                {item.name.slice(0, 1).toUpperCase()}
                              </span>
                            )}
                          </div>

                          <div className="plg-main">
                            <div className="plg-title-line">
                              <span className="plg-name">{item.name}</span>
                              <span className="plg-ver">v{item.version}</span>
                              {item.official ? (
                                <span className="plg-tag is-accent">官方</span>
                              ) : (
                                <span className="plg-tag">社区</span>
                              )}
                              {item.hasHook && (
                                <span
                                  className="plg-tag"
                                  title={`包含可执行 Hook 脚本：${(item.hookActions ?? []).join(", ") || "自定义逻辑"}`}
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
                                <span>已安装</span>
                              </span>
                            ) : (
                              <button
                                type="button"
                                className="btn primary btn-sm"
                                disabled={installingDiscoverKey !== null}
                                onClick={() => void handleInstallDiscovered(item)}
                              >
                                <Download size={12} />
                                <span>{isInstalling ? "安装中…" : "安装"}</span>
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
                    自动收录 GitHub <code>topic:{discoverData?.topic || "clowder-plugin"}</code>{" "}
                    仓库（免 PR）；社区插件未经审核。
                  </span>
                  {discoverData && (
                    <span>
                      {discoverData.source === "catalog"
                        ? "预聚合索引"
                        : discoverData.source === "github"
                          ? "GitHub 实时"
                          : "本地缓存"}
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
