import { AlertTriangle, ArrowUp, Check, Compass, Plus, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginInfo } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { SettingsHeader } from "./SettingsHeader";
import { RefreshSpinner } from "./WorkingIndicator";
import { DiscoverPluginsView } from "./plugins/DiscoverPluginsView";
import { InstalledPluginsView } from "./plugins/InstalledPluginsView";
import { PluginAddPopover, type PluginAddPrefill } from "./plugins/PluginAddPopover";
import { usePluginsActions, type PluginNotice } from "./plugins/usePluginsActions";
import "./PluginsSettingsTab.css";

export { renderPluginIcon } from "./plugins/PluginIcon";

interface PluginsSettingsTabProps {
  initialPluginId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

type PluginsSubView = "installed" | "discover";

export function PluginsSettingsTab({ initialPluginId, onClose, onChanged }: PluginsSettingsTabProps) {
  const { L } = useI18n();
  const [view, setView] = useState<PluginsSubView>("installed");
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addPrefill, setAddPrefill] = useState<PluginAddPrefill | null>(null);
  const [discoverQuery, setDiscoverQuery] = useState("");
  const [notice, setNotice] = useState<PluginNotice | null>(null);
  const [resetFilterTick, setResetFilterTick] = useState(0);

  const addBtnRef = useRef<HTMLButtonElement>(null);
  const targetSwitch = useRef<HTMLButtonElement>(null);
  const located = useRef(false);
  const prefillSeq = useRef(0);

  const handleAfterInstall = useCallback((firstInstalledId?: string) => {
    setAddOpen(false);
    setView("installed");
    if (firstInstalledId) setExpandedId(firstInstalledId);
  }, []);

  const handleAfterRemove = useCallback((removedId: string) => {
    setExpandedId((prev) => (prev === removedId ? null : prev));
  }, []);

  const actions = usePluginsActions({
    view,
    onNotice: setNotice,
    onChanged,
    onAfterInstall: handleAfterInstall,
    onAfterRemove: handleAfterRemove,
  });

  useEffect(() => {
    if (!initialPluginId || located.current || actions.loading || notice?.kind === "err") return;
    located.current = true;
    if (targetSwitch.current) {
      setExpandedId(initialPluginId);
      targetSwitch.current.focus();
      targetSwitch.current.scrollIntoView({ block: "center" });
    } else {
      setDiscoverQuery(initialPluginId);
      setView("discover");
    }
  }, [initialPluginId, actions.loading, notice]);

  const installedByID = useMemo(() => {
    const map = new Map<string, PluginInfo>();
    for (const p of actions.plugins) map.set(p.id, p);
    return map;
  }, [actions.plugins]);

  const installedIDSet = useMemo(() => new Set(installedByID.keys()), [installedByID]);

  const handleReinstall = useCallback((p: PluginInfo) => {
    setAddPrefill({
      key: ++prefillSeq.current,
      source: p.source ?? "",
      subpath: p.subpath ?? "",
      ref: p.ref ?? "",
      showAdvanced: !!p.subpath || !!p.ref,
    });
    setAddOpen(true);
  }, []);

  const handleCloseAddPopover = useCallback(() => setAddOpen(false), []);

  return (
    <div className="plg-tab-wrap">
      <SettingsHeader
        title={L("插件", "Plugins")}
        onClose={onClose}
        extra={
          <div className="seg" role="tablist" aria-label={L("插件视图切换", "Plugins view")}>
            <button
              type="button"
              role="tab"
              aria-selected={view === "installed"}
              className={`seg-btn${view === "installed" ? " is-active" : ""}`}
              onClick={() => {
                setView("installed");
                setAddOpen(false);
              }}
            >
              <span>{L("已安装", "Installed")}</span>
              {actions.plugins.length > 0 && <span className="plg-seg-count">{actions.plugins.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={view === "discover"}
              className={`seg-btn${view === "discover" ? " is-active" : ""}`}
              onClick={() => {
                setView("discover");
                setAddOpen(false);
              }}
            >
              <Compass size={12} />
              <span>{L("发现", "Discover")}</span>
            </button>
          </div>
        }
        actions={
          <>
            {view === "installed" && actions.updatableIds.length > 0 && (
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={actions.updateBusy}
                onClick={() => void actions.handleUpdate()}
              >
                <ArrowUp size={13} />
                <span>
                  {actions.updatingId === "__all__"
                    ? L("更新中…", "Updating…")
                    : L(`全部更新 (${actions.updatableIds.length})`, `Update all (${actions.updatableIds.length})`)}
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
              disabled={view === "installed" ? actions.updateBusy : actions.discoverLoading}
              onClick={() =>
                view === "installed"
                  ? void actions.handleRefreshInstalled()
                  : void actions.loadDiscover({ refresh: true })
              }
            >
              <RefreshSpinner
                active={(view === "installed" && actions.checking) || (view === "discover" && actions.discoverLoading)}
                size={14}
              />
            </button>
            <button
              ref={addBtnRef}
              type="button"
              className="btn primary btn-sm"
              aria-expanded={addOpen}
              onClick={() => setAddOpen((v) => !v)}
            >
              <Plus size={13} />
              <span>{L("添加", "Add")}</span>
            </button>
          </>
        }
      />

      <PluginAddPopover
        open={addOpen}
        prefill={addPrefill}
        addBtnRef={addBtnRef}
        view={view}
        installing={actions.installing}
        updateBusy={actions.updateBusy}
        onClose={handleCloseAddPopover}
        onGoDiscover={() => {
          setAddOpen(false);
          setView("discover");
        }}
        onSubmit={actions.handleInstall}
      />

      <div className="plg-body">
        {notice && (
          <div className={`plg-notice ${notice.kind === "err" ? "is-err" : "is-ok"}`} role="status">
            {notice.kind === "err" ? <AlertTriangle size={13} /> : <Check size={13} />}
            <span>{notice.text}</span>
            {notice.target && (
              <button
                type="button"
                className="btn ghost btn-sm"
                onClick={() => {
                  setView("installed");
                  setResetFilterTick((t) => t + 1);
                  setExpandedId(notice.target!);
                  requestAnimationFrame(() =>
                    document.getElementById(`plugin-row-${notice.target}`)?.scrollIntoView({ block: "center" }),
                  );
                }}
              >
                {L("查看", "View")}
              </button>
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
          <InstalledPluginsView
            plugins={actions.plugins}
            pluginsDir={actions.pluginsDir}
            loading={actions.loading}
            expandedId={expandedId}
            initialPluginId={initialPluginId}
            targetSwitchRef={targetSwitch}
            updates={actions.updates}
            updateBusy={actions.updateBusy}
            checking={actions.checking}
            updatingId={actions.updatingId}
            togglingId={actions.togglingId}
            removingId={actions.removingId}
            resetFilterTick={resetFilterTick}
            onToggleExpand={setExpandedId}
            onGoDiscover={() => setView("discover")}
            onUpdate={(id) => void actions.handleUpdate(id)}
            onToggle={(p) => void actions.handleToggle(p)}
            onRefreshOne={(id) => void actions.handleRefreshInstalled(id)}
            onReinstall={handleReinstall}
            onRemove={(p) => void actions.handleRemove(p)}
          />
        ) : (
          <DiscoverPluginsView
            discoverData={actions.discoverData}
            discoverLoading={actions.discoverLoading}
            discoverQuery={discoverQuery}
            installedByID={installedByID}
            installedIDSet={installedIDSet}
            installingDiscoverKey={actions.installingDiscoverKey}
            updateBusy={actions.updateBusy}
            onQueryChange={setDiscoverQuery}
            onInstall={(item) => void actions.handleInstallDiscovered(item)}
          />
        )}
      </div>
    </div>
  );
}
