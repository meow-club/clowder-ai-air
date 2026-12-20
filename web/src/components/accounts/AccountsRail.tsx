import { ChevronDown, Plus } from "lucide-react";
import { useState } from "react";
import type { APIProviderView, AccountView, AdapterAccountCapability } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { HarnessGlyph } from "../AgentAvatar";
import { ProviderGlyph } from "../ProviderGlyph";
import { adapterDotClass, shortRailLabel, type RailSelection } from "./accountUtils";

export interface AccountsRailProps {
  loading: boolean;
  selection: RailSelection;
  currentAdapterId: string;
  loggedAdapters: AdapterAccountCapability[];
  unloggedAdapters: AdapterAccountCapability[];
  accountsByAdapter: Map<string, AccountView[]>;
  providers: APIProviderView[];
  addDisabled: boolean;
  onSelectAdapter: (id: string) => void;
  onSelectProvider: (id: string) => void;
  onAddProviderKey: () => void;
  onAddAny: () => void;
}

export function AccountsRail({
  loading,
  selection,
  currentAdapterId,
  loggedAdapters,
  unloggedAdapters,
  accountsByAdapter,
  providers,
  addDisabled,
  onSelectAdapter,
  onSelectProvider,
  onAddProviderKey,
  onAddAny,
}: AccountsRailProps) {
  const { L } = useI18n();
  const [showUnlogged, setShowUnlogged] = useState(false);
  const isUnloggedExpanded = showUnlogged || loggedAdapters.length === 0;

  const renderRailRow = (adp: AdapterAccountCapability, dim: boolean) => {
    const items = accountsByAdapter.get(adp.id) ?? [];
    const isSel = selection.kind === "adapter" && currentAdapterId === adp.id;
    return (
      <button
        key={adp.id}
        type="button"
        className={`acct-cli-row${isSel ? " is-selected" : ""}${dim ? " is-dim" : ""}`}
        title={adp.label}
        onClick={() => onSelectAdapter(adp.id)}
      >
        <HarnessGlyph adapter={adp.id} size={15} />
        <span className="acct-cli-name">{shortRailLabel(adp.label)}</span>
        {items.length > 0 && (
          <span className="acct-cli-meta">
            {items.length > 1 && <span className="acct-cli-cnt">{items.length}</span>}
            <span className={`acct-dot ${adapterDotClass(items)}`} />
          </span>
        )}
      </button>
    );
  };

  const renderProviderRow = (prov: APIProviderView) => {
    const isSel = selection.kind === "provider" && selection.id === prov.id;
    const syncedCount = Object.values(prov.targets ?? {}).filter(Boolean).length;
    const hasInvalid = prov.keys.some((k) => k.active && k.probe?.invalid);
    const dotCls = hasInvalid ? "is-danger" : syncedCount > 0 ? "is-green" : "is-muted";
    return (
      <button
        key={prov.id}
        type="button"
        className={`acct-cli-row${isSel ? " is-selected" : ""}`}
        title={`${prov.name}${prov.baseUrl ? ` (${prov.baseUrl})` : ""}`}
        onClick={() => onSelectProvider(prov.id)}
      >
        <ProviderGlyph preset={prov.preset} size={15} />
        <span className="acct-cli-name">{prov.name}</span>
        <span className="acct-cli-meta">
          {syncedCount > 0 && <span className="acct-cli-cnt">{L(`${syncedCount}端`, `${syncedCount}`)}</span>}
          <span className={`acct-dot ${dotCls}`} />
        </span>
      </button>
    );
  };

  return (
    <aside className="acct-rail" aria-label={L("CLI 平台列表", "CLI platforms")}>
      <div className="acct-rail-scroll">
        {loggedAdapters.length > 0 && (
          <>
            <div className="acct-rail-sec">
              <span>{L("平台账号", "Platform Accounts")}</span>
              <span>{loggedAdapters.length}</span>
            </div>
            {loggedAdapters.map((adp) => renderRailRow(adp, false))}
          </>
        )}

        {unloggedAdapters.length > 0 && (
          <>
            <button
              type="button"
              className="acct-unlogged-toggle"
              aria-expanded={isUnloggedExpanded}
              onClick={() => setShowUnlogged((v) => !v)}
            >
              <span>{L(`未登录（${unloggedAdapters.length}）`, `Not signed in (${unloggedAdapters.length})`)}</span>
              <ChevronDown
                size={12}
                className={`acct-unlogged-chev${isUnloggedExpanded ? " is-open" : ""}`}
              />
            </button>
            {isUnloggedExpanded && unloggedAdapters.map((adp) => renderRailRow(adp, true))}
          </>
        )}

        <div className="acct-rail-div" />
        <div className="acct-rail-sec">
          <span>{L("API 服务商", "API Providers")}</span>
          <span>{providers.length}</span>
        </div>
        {providers.length > 0 ? (
          providers.map((p) => renderProviderRow(p))
        ) : (
          <button type="button" className="acct-cli-row is-dim" onClick={onAddProviderKey}>
            <Plus size={14} />
            <span className="acct-cli-name">{L("添加服务商密钥", "Add provider key")}</span>
          </button>
        )}
      </div>
      <div className="settings-rail-foot">
        <button
          type="button"
          className="settings-rail-add-btn"
          disabled={loading || addDisabled}
          onClick={onAddAny}
        >
          <Plus size={13} />
          <span>{L("添加账号或密钥", "Add account or key")}</span>
        </button>
      </div>
    </aside>
  );
}
