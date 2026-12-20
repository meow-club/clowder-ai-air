import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { syncActivePlugins } from "../../lib/activePlugins";
import {
  api,
  type DiscoveredPlugin,
  type PluginDiscoverResponse,
  type PluginInfo,
  type PluginUpdateCheckItem,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { availablePluginIds, checkNotice, updateNotice } from "../../lib/pluginUpdates";

export type PluginNotice = { kind: "ok" | "err"; text: string; target?: string };

export interface UsePluginsActionsArgs {
  view: "installed" | "discover";
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
  onAfterInstall?: (firstInstalledId?: string) => void;
  onAfterRemove?: (removedId: string) => void;
}

export function usePluginsActions({
  view,
  onNotice,
  onChanged,
  onAfterInstall,
  onAfterRemove,
}: UsePluginsActionsArgs) {
  const { L } = useI18n();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [pluginsDir, setPluginsDir] = useState("");
  const [loading, setLoading] = useState(true);
  const [installing, setInstalling] = useState(false);
  const [checking, setChecking] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [updates, setUpdates] = useState<Record<string, PluginUpdateCheckItem>>({});
  const [discoverData, setDiscoverData] = useState<PluginDiscoverResponse | null>(null);
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [installingDiscoverKey, setInstallingDiscoverKey] = useState<string | null>(null);

  const listSeqRef = useRef(0);
  const discoverSeqRef = useRef(0);

  const applyPlugins = useCallback((list: PluginInfo[]) => {
    syncActivePlugins(list);
    setPlugins(list);
  }, []);

  const clearInstalledUpdates = useCallback((installed: PluginInfo[]) => {
    setUpdates((prev) => {
      const next = { ...prev };
      for (const p of installed) delete next[p.id];
      return next;
    });
  }, []);

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    setLoading(true);
    try {
      const res = await api.listPlugins();
      if (seq !== listSeqRef.current) return;
      applyPlugins(res.plugins ?? []);
      setPluginsDir(res.dir ?? "");
    } catch (e) {
      if (seq === listSeqRef.current) {
        onNotice({
          kind: "err",
          text: e instanceof Error ? e.message : L("加载插件列表失败", "Failed to load plugins"),
        });
      }
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, [L, applyPlugins, onNotice]);

  const loadDiscover = useCallback(
    async (opts?: { refresh?: boolean; direct?: boolean }) => {
      const seq = ++discoverSeqRef.current;
      setDiscoverLoading(true);
      try {
        const res = await api.discoverPlugins(opts);
        if (seq !== discoverSeqRef.current) return;
        setDiscoverData(res);
      } catch (e) {
        if (seq === discoverSeqRef.current) {
          onNotice({
            kind: "err",
            text: e instanceof Error ? e.message : L("扫描 GitHub 插件失败", "Failed to scan GitHub plugins"),
          });
        }
      } finally {
        if (seq === discoverSeqRef.current) setDiscoverLoading(false);
      }
    },
    [L, onNotice],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (view === "discover" && !discoverData && !discoverLoading) {
      void loadDiscover();
    }
  }, [view, discoverData, discoverLoading, loadDiscover]);

  const updatableIds = useMemo(() => availablePluginIds(updates), [updates]);
  const updateBusy = checking || updatingId !== null || installing || !!installingDiscoverKey;

  const handleInstall = useCallback(
    async (req: { source: string; subpath?: string; ref?: string }): Promise<boolean> => {
      if (installing) return false;
      setInstalling(true);
      onNotice(null);
      try {
        const res = await api.installPlugin(req);
        applyPlugins(res.plugins ?? []);
        clearInstalledUpdates(res.installed);
        onAfterInstall?.(res.installed?.[0]?.id);
        const namesZh = (res.installed ?? []).map((p) => p.name).join("、");
        const namesEn = (res.installed ?? []).map((p) => p.name).join(", ");
        const hasSkipped = Boolean(res.skipped && res.skipped.length > 0);
        onNotice({
          kind: "ok",
          text: L(
            `已安装 ${namesZh || "插件"}${hasSkipped ? `；已跳过：${res.skipped!.join("；")}` : ""}`,
            `Installed ${namesEn || "plugin"}${hasSkipped ? `; skipped: ${res.skipped!.join("; ")}` : ""}`,
          ),
        });
        onChanged?.();
        return true;
      } catch (err) {
        onNotice({ kind: "err", text: err instanceof Error ? err.message : L("安装失败", "Installation failed") });
        return false;
      } finally {
        setInstalling(false);
      }
    },
    [L, applyPlugins, clearInstalledUpdates, installing, onAfterInstall, onChanged, onNotice],
  );

  const handleInstallDiscovered = useCallback(
    async (item: DiscoveredPlugin) => {
      const key = `${item.repo}:${item.id}`;
      if (installingDiscoverKey) return;
      setInstallingDiscoverKey(key);
      onNotice(null);
      try {
        const res = await api.installPlugin({
          source: item.source,
          subpath: item.subpath || undefined,
          only: [item.id],
        });
        applyPlugins(res.plugins ?? []);
        clearInstalledUpdates(res.installed);
        onNotice({
          kind: "ok",
          text: L(`已安装 ${item.name} (v${item.version})`, `Installed ${item.name} (v${item.version})`),
        });
        onChanged?.();
      } catch (err) {
        onNotice({ kind: "err", text: err instanceof Error ? err.message : L("安装失败", "Installation failed") });
      } finally {
        setInstallingDiscoverKey(null);
      }
    },
    [L, applyPlugins, clearInstalledUpdates, installingDiscoverKey, onChanged, onNotice],
  );

  const handleRefreshInstalled = useCallback(
    async (id?: string) => {
      if (updateBusy) return;
      setChecking(true);
      onNotice(null);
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
        if (items.length) onNotice(checkNotice(items, L));
      } catch (err) {
        onNotice({
          kind: "err",
          target: id,
          text: err instanceof Error ? err.message : L("检查更新失败", "Update check failed"),
        });
      } finally {
        setChecking(false);
      }
    },
    [L, applyPlugins, onNotice, updateBusy],
  );

  const handleUpdate = useCallback(
    async (id?: string) => {
      if (updateBusy) return;
      setUpdatingId(id ?? "__all__");
      onNotice(null);
      try {
        const res = id ? await api.updatePlugin(id) : await api.updateAllPlugins(updatableIds);
        applyPlugins(res.plugins);
        const results = "result" in res ? [res.result] : res.results;
        setUpdates((prev) => {
          const next = { ...prev };
          for (const r of results) {
            if (r.status === "failed") {
              next[r.id] = {
                ...(prev[r.id] ?? {
                  checkable: true,
                  sourceType: res.plugins.find((p) => p.id === r.id)?.sourceType ?? "",
                  changeType: r.changeType ?? "none",
                  updateAvailable: false,
                }),
                id: r.id,
                currentVersion: r.currentVersion,
                error: r.error,
              };
            } else {
              delete next[r.id];
            }
          }
          return next;
        });
        onNotice(updateNotice(results, L));
        if (results.some((r) => r.status === "updated")) onChanged?.();
      } catch (err) {
        onNotice({
          kind: "err",
          target: id,
          text: err instanceof Error ? err.message : L("更新失败", "Update failed"),
        });
      } finally {
        setUpdatingId(null);
      }
    },
    [L, applyPlugins, onChanged, onNotice, updatableIds, updateBusy],
  );

  const handleToggle = useCallback(
    async (p: PluginInfo) => {
      if (togglingId) return;
      setTogglingId(p.id);
      onNotice(null);
      try {
        const res = await api.togglePlugin(p.id, !p.enabled);
        applyPlugins(res.plugins ?? []);
        onChanged?.();
      } catch (err) {
        onNotice({
          kind: "err",
          text: err instanceof Error ? err.message : L("切换状态失败", "Failed to toggle plugin"),
        });
      } finally {
        setTogglingId(null);
      }
    },
    [L, applyPlugins, onChanged, onNotice, togglingId],
  );

  const handleRemove = useCallback(
    async (p: PluginInfo) => {
      if (removingId) return;
      setRemovingId(p.id);
      onNotice(null);
      try {
        const res = await api.removePlugin(p.id);
        applyPlugins(res.plugins ?? []);
        onAfterRemove?.(p.id);
        setUpdates((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
        onNotice({ kind: "ok", text: L(`已卸载 ${p.name}`, `Removed ${p.name}`) });
        onChanged?.();
      } catch (err) {
        onNotice({ kind: "err", text: err instanceof Error ? err.message : L("卸载失败", "Failed to remove plugin") });
      } finally {
        setRemovingId(null);
      }
    },
    [L, applyPlugins, onAfterRemove, onChanged, onNotice, removingId],
  );

  return {
    plugins,
    pluginsDir,
    loading,
    installing,
    checking,
    updatingId,
    togglingId,
    removingId,
    updates,
    updatableIds,
    updateBusy,
    discoverData,
    discoverLoading,
    installingDiscoverKey,
    loadDiscover,
    handleInstall,
    handleInstallDiscovered,
    handleRefreshInstalled,
    handleUpdate,
    handleToggle,
    handleRemove,
  };
}
