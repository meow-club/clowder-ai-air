import { AlertTriangle, Check, Compass, Download, ExternalLink, Star, Terminal } from "lucide-react";
import { useMemo, useState } from "react";
import type { DiscoveredPlugin, PluginDiscoverResponse, PluginInfo } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { filterDiscoveredPlugins, formatPluginKindLabel } from "../../lib/pluginFilter";
import { SearchField } from "../SearchField";
import { SelectField, type SelectOption } from "../SelectField";
import { PluginIcon } from "./PluginIcon";

export interface DiscoverPluginsViewProps {
  discoverData: PluginDiscoverResponse | null;
  discoverLoading: boolean;
  discoverQuery: string;
  installedByID: Map<string, PluginInfo>;
  installedIDSet: Set<string>;
  installingDiscoverKey: string | null;
  updateBusy: boolean;
  onQueryChange: (q: string) => void;
  onInstall: (item: DiscoveredPlugin) => void;
}

export function DiscoverPluginsView({
  discoverData,
  discoverLoading,
  discoverQuery,
  installedByID,
  installedIDSet,
  installingDiscoverKey,
  updateBusy,
  onQueryChange,
  onInstall,
}: DiscoverPluginsViewProps) {
  const { L } = useI18n();
  const [discoverKind, setDiscoverKind] = useState("");
  const [discoverOrigin, setDiscoverOrigin] = useState<"all" | "official" | "community">("all");
  const [discoverUninstalledOnly, setDiscoverUninstalledOnly] = useState(false);

  const discoverOriginOptions = useMemo<SelectOption<"all" | "official" | "community">[]>(
    () => [
      { value: "all", label: L("全部来源", "All sources") },
      { value: "official", label: L("官方", "Official") },
      { value: "community", label: L("社区", "Community") },
    ],
    [L],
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

  const hasActiveDiscoverFilter =
    discoverKind !== "" ||
    discoverOrigin !== "all" ||
    discoverUninstalledOnly ||
    discoverQuery.trim() !== "";

  const resetDiscoverFilters = () => {
    setDiscoverKind("");
    setDiscoverOrigin("all");
    setDiscoverUninstalledOnly(false);
    onQueryChange("");
  };

  return (
    <>
      <div className="plg-discover-controls">
        <SearchField
          variant="card"
          size="md"
          fullWidth
          value={discoverQuery}
          onChange={onQueryChange}
          placeholder={L(
            "搜索插件名称、ID、描述或 GitHub 仓库…",
            "Search plugins by name, ID, description, or GitHub repo…",
          )}
        />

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
            <button type="button" className="btn ghost btn-sm plg-empty-cta" onClick={resetDiscoverFilters}>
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
                      <div className="plg-desc">{item.description || formatPluginKindLabel(item.kind)}</div>
                      <div className="plg-disc-meta">
                        <a className="plg-repo-link" href={item.repoUrl} target="_blank" rel="noreferrer">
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
                          onClick={() => onInstall(item)}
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
  );
}
