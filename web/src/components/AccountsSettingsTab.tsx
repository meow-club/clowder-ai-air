import { Download } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { APIProviderView, AccountView, Agent, ProviderFocus } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import { APIProviderWorkspace } from "./APIProviderWorkspace";
import { SettingsHeader } from "./SettingsHeader";
import { RefreshSpinner } from "./WorkingIndicator";
import { AccountsRail } from "./accounts/AccountsRail";
import { AddAccountModal } from "./accounts/AddAccountModal";
import { PlatformAccountsWorkspace } from "./accounts/PlatformAccountsWorkspace";
import {
  platformAdapters,
  type AddEntityKind,
  type AddModalRequest,
  type AddTabMode,
} from "./accounts/accountUtils";
import { useAccountsSnapshot } from "./accounts/useAccountsSnapshot";
import "./AccountsSettingsTab.css";
import "./HarnessLoginModal.css";

interface AccountsSettingsTabProps {
  agents: Agent[];
  onOpenTrend?: (id: string) => void;
  initialProvider?: ProviderFocus;
  initialAdapter?: string;
  onOpenCLITools: (id: string) => void;
  onClose: () => void;
  onAccountsChanged?: () => void;
}

export function AccountsSettingsTab({
  agents,
  onOpenTrend,
  initialProvider,
  initialAdapter,
  onOpenCLITools,
  onClose,
  onAccountsChanged,
}: AccountsSettingsTabProps) {
  const { L } = useI18n();
  const remaining = useQuotaDisplay();
  const [addModal, setAddModal] = useState<AddModalRequest | null>(null);

  const handleRequestAddModal = useCallback((req: AddModalRequest) => {
    setAddModal(req);
  }, []);

  const state = useAccountsSnapshot({
    initialProvider,
    initialAdapter,
    onAccountsChanged,
    onRequestAddModal: handleRequestAddModal,
  });

  const { snap, loading, selection, setSelection, adapters, accounts, providers, adapterMap } = state;
  const providerPresets = snap?.providerPresets ?? [];
  const providerTargets = snap?.providerTargets ?? [];

  const accountsByAdapter = useMemo(() => {
    const m = new Map<string, AccountView[]>();
    for (const acc of accounts) {
      const list = m.get(acc.adapter);
      if (list) list.push(acc);
      else m.set(acc.adapter, [acc]);
    }
    return m;
  }, [accounts]);

  const nativeAdapters = useMemo(() => platformAdapters(adapters, accounts), [adapters, accounts]);

  const loggedAdapters = useMemo(
    () => nativeAdapters.filter((a) => (accountsByAdapter.get(a.id)?.length ?? 0) > 0),
    [nativeAdapters, accountsByAdapter],
  );

  const unloggedAdapters = useMemo(() => {
    const list = nativeAdapters.filter(
      (a) => a.installed && (accountsByAdapter.get(a.id)?.length ?? 0) === 0,
    );
    if (loggedAdapters.length === 0 && list.length === 0) {
      return nativeAdapters;
    }
    return list;
  }, [nativeAdapters, accountsByAdapter, loggedAdapters.length]);

  const addableAdapters = useMemo(
    () => [...nativeAdapters].sort((a, b) => Number(b.installed) - Number(a.installed)),
    [nativeAdapters],
  );

  const currentProvider = useMemo(
    () => (selection.kind === "provider" ? providers.find((p) => p.id === selection.id) ?? null : null),
    [selection, providers],
  );

  const currentAdapterId =
    selection.kind === "adapter"
      ? selection.id || loggedAdapters[0]?.id || unloggedAdapters[0]?.id || ""
      : "";
  const currentCap = currentAdapterId ? adapterMap.get(currentAdapterId) : undefined;
  const platformAccounts = useMemo(
    () => accountsByAdapter.get(currentAdapterId) ?? [],
    [accountsByAdapter, currentAdapterId],
  );

  const openAddModal = useCallback(
    (
      adapterId?: string,
      mode?: AddTabMode,
      presetAlias = "",
      entityKind?: AddEntityKind,
      keyTargetProvider?: APIProviderView | null,
      lockAdapter = false,
    ) => {
      const target =
        adapterId ||
        currentAdapterId ||
        loggedAdapters[0]?.id ||
        addableAdapters[0]?.id ||
        "codex";
      setAddModal({
        adapterId: target,
        mode,
        presetAlias,
        entityKind: entityKind ?? (keyTargetProvider || selection.kind === "provider" ? "provider" : "account"),
        keyTargetProvider: keyTargetProvider ?? null,
        lockAdapter: lockAdapter && !keyTargetProvider,
      });
    },
    [currentAdapterId, loggedAdapters, addableAdapters, selection.kind],
  );

  const handleSelectAdapter = useCallback(
    (id: string) => {
      setSelection({ kind: "adapter", id });
      state.setNotice("");
      state.setErrMsg("");
    },
    [setSelection, state.setNotice, state.setErrMsg],
  );

  const handleSelectProvider = useCallback(
    (id: string) => {
      setSelection({ kind: "provider", id });
      state.setNotice("");
      state.setErrMsg("");
    },
    [setSelection, state.setNotice, state.setErrMsg],
  );

  const handleCloseAddModal = useCallback(() => setAddModal(null), []);

  return (
    <div className="acct-wrap">
      <SettingsHeader
        title={L("账号与密钥", "Accounts & API Keys")}
        onClose={onClose}
        actions={
          <>
            <button type="button" className="btn ghost btn-sm" onClick={toggleQuotaDisplay}>
              {remaining ? L("显示剩余", "Remaining") : L("显示已用", "Used")}
            </button>
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={state.busyImport}
              onClick={() => void state.importMagpie(false).catch(() => {})}
              title={L(
                "从本机 ~/.config/magpie/logins.json 导入所有受支持 CLI 账号",
                "Import all supported CLI accounts from ~/.config/magpie/logins.json",
              )}
            >
              <Download size={12} />
              <span>
                {L("导入", "Import")}
                {snap && snap.magpieImportCount > 0 ? ` (${snap.magpieImportCount})` : ""}
              </span>
            </button>
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={state.busyRefreshAll || (accounts.length === 0 && providers.length === 0)}
              onClick={() => void state.handleRefreshAll()}
              title={L(
                "并发刷新所有账号额度与 API 服务商余额",
                "Refresh all account quotas and API provider balances",
              )}
            >
              <RefreshSpinner active={state.busyRefreshAll} size={12} />
              <span>{L("全部刷新", "Refresh all")}</span>
            </button>
          </>
        }
      />

      <div className="acct-split">
        <AccountsRail
          loading={loading}
          selection={selection}
          currentAdapterId={currentAdapterId}
          loggedAdapters={loggedAdapters}
          unloggedAdapters={unloggedAdapters}
          accountsByAdapter={accountsByAdapter}
          providers={providers}
          addDisabled={addableAdapters.length === 0}
          onSelectAdapter={handleSelectAdapter}
          onSelectProvider={handleSelectProvider}
          onAddProviderKey={() => openAddModal(undefined, undefined, "", "provider")}
          onAddAny={() => openAddModal(currentCap?.id)}
        />

        <div className={currentProvider ? "acct-main" : "acct-main acct-platform"}>
          {loading ? (
            <div className="acct-empty">{L("正在读取本机账号...", "Loading local accounts...")}</div>
          ) : currentProvider ? (
            <APIProviderWorkspace
              onOpenCLITools={onOpenCLITools}
              provider={currentProvider}
              targets={providerTargets}
              agents={agents}
              notice={state.notice}
              errMsg={state.errMsg}
              onClearNotice={() => {
                state.setNotice("");
                state.setErrMsg("");
              }}
              onNotice={state.showNotice}
              onError={state.setErrMsg}
              onSnapshot={state.applySnap}
              onOpenAddKey={(prov) => openAddModal(undefined, undefined, "", "provider", prov)}
              onProviderDeleted={(nextSnap) => {
                state.applySnap(nextSnap);
                const nextProvs = nextSnap.providers ?? [];
                if (nextProvs.length > 0) {
                  setSelection({ kind: "provider", id: nextProvs[0].id });
                } else if (loggedAdapters.length > 0) {
                  setSelection({ kind: "adapter", id: loggedAdapters[0].id });
                } else {
                  setSelection({ kind: "adapter", id: unloggedAdapters[0]?.id ?? "" });
                }
              }}
              onAccountsChanged={onAccountsChanged}
            />
          ) : !currentCap ? (
            <div className="acct-empty">
              <div className="acct-empty-title">{L("暂无受支持的 CLI", "No supported CLIs")}</div>
            </div>
          ) : (
            <PlatformAccountsWorkspace
              snap={snap}
              cap={currentCap}
              platformAccounts={platformAccounts}
              agents={agents}
              initialFocusAccountId={initialProvider?.kind === "account" ? initialProvider.id : undefined}
              switchTick={state.switchTick}
              notice={state.notice}
              errMsg={state.errMsg}
              busySwitchId={state.busySwitchId}
              busyRefreshAll={state.busyRefreshAll}
              busyRefreshIds={state.busyRefreshIds}
              busyRediscover={state.busyRediscover}
              busyImport={state.busyImport}
              onClearBanner={() => {
                state.setNotice("");
                state.setErrMsg("");
              }}
              onOpenAdd={(adapterId, mode, alias) =>
                openAddModal(adapterId, mode, alias ?? "", "account", null, true)
              }
              onToggleAutoSwitch={(adapter) => void state.handleToggleAutoSwitch(adapter)}
              onRediscoverLive={(adapter) => void state.handleRediscoverLive(adapter)}
              onImportMagpie={() => void state.importMagpie(false).catch(() => {})}
              onSwitch={(id) => void state.handleSwitch(id)}
              onRefreshOne={(id) => void state.handleRefreshOne(id)}
              onOpenTrend={onOpenTrend}
              onCommitAlias={state.handleCommitAlias}
              onToggleInPool={state.handleToggleInPool}
              onDelete={state.handleDelete}
            />
          )}
        </div>
      </div>

      {addModal && (
        <AddAccountModal
          request={addModal}
          snap={snap}
          adapterMap={adapterMap}
          addableAdapters={addableAdapters}
          providerPresets={providerPresets}
          providerTargets={providerTargets}
          onClose={handleCloseAddModal}
          onOpenCLITools={onOpenCLITools}
          onApplySnap={state.applySnap}
          onSelectAdapter={(adapterId) => setSelection({ kind: "adapter", id: adapterId })}
          onSelectProvider={(providerId) => setSelection({ kind: "provider", id: providerId })}
          onReloadAccounts={state.loadAccounts}
          onImportMagpie={() => state.importMagpie(true)}
          onNotice={state.showNotice}
          onAccountsChanged={onAccountsChanged}
        />
      )}
    </div>
  );
}
