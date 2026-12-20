import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type AccountView,
  type AccountsSnapshot,
  type AdapterAccountCapability,
  type ProviderFocus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { mergeAccountReadings } from "../../lib/quotaTrend";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import {
  platformAdapters,
  resolveRailSelection,
  type AddModalRequest,
  type RailSelection,
} from "./accountUtils";

export interface UseAccountsSnapshotArgs {
  initialProvider?: ProviderFocus;
  initialAdapter?: string;
  onAccountsChanged?: () => void;
  onRequestAddModal: (req: AddModalRequest) => void;
}

export function useAccountsSnapshot({
  initialProvider,
  initialAdapter,
  onAccountsChanged,
  onRequestAddModal,
}: UseAccountsSnapshotArgs) {
  const { L } = useI18n();
  const cachedSnap = getCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts) ?? null;
  const [snap, setSnap] = useState<AccountsSnapshot | null>(cachedSnap);
  const [loading, setLoading] = useState(!cachedSnap);
  const [selection, setSelection] = useState<RailSelection>(() => {
    const base: RailSelection = initialAdapter
      ? { kind: "adapter", id: initialAdapter }
      : { kind: "adapter", id: "" };
    return cachedSnap ? resolveRailSelection(cachedSnap, base, initialAdapter) : base;
  });
  const [busySwitchId, setBusySwitchId] = useState<string>("");
  const [switchTick, setSwitchTick] = useState(0);
  const [busyRefreshIds, setBusyRefreshIds] = useState<Set<string>>(() => new Set());
  const [busyRefreshAll, setBusyRefreshAll] = useState(false);
  const [busyRediscover, setBusyRediscover] = useState(false);
  const [busyImport, setBusyImport] = useState(false);
  const [notice, setNotice] = useState("");
  const [errMsg, setErrMsg] = useState("");

  const snapshotRequest = useRef(0);
  const latestSnap = useRef(cachedSnap);
  const pendingProvider = useRef(initialProvider);

  const applySnap = useCallback((incoming: AccountsSnapshot) => {
    const next = mergeAccountReadings(latestSnap.current, incoming);
    latestSnap.current = next;
    setCached(VIEW_CACHE_KEYS.accounts, next);
    setSnap(next);
  }, []);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setErrMsg("");
  }, []);

  const loadAccounts = useCallback(
    async (preferAdapter?: string, forceRefresh = false) => {
      try {
        const request = ++snapshotRequest.current;
        const data = await api.listAccounts(forceRefresh);
        if (request === snapshotRequest.current) applySnap(data);
        const focus = pendingProvider.current;
        pendingProvider.current = undefined;
        if (focus?.kind === "add") {
          const nativeList = platformAdapters(data.adapters, data.accounts);
          const defaultAdapter = nativeList.find((a) => a.installed)?.id ?? nativeList[0]?.id ?? "codex";
          onRequestAddModal({
            adapterId: defaultAdapter,
            presetAlias: "",
            entityKind: "account",
            keyTargetProvider: null,
            lockAdapter: false,
          });
          return;
        }
        if (focus?.kind === "account") {
          const account = data.accounts.find((a) => a.id === focus.id);
          if (account) setSelection({ kind: "adapter", id: account.adapter });
          return;
        }
        const provider =
          focus &&
          (data.providers?.find((p) => p.id === focus.id) ??
            data.providers?.find((p) => p.preset === focus.preset));
        if (provider) {
          setSelection({ kind: "provider", id: provider.id });
        } else {
          setSelection((prev) => resolveRailSelection(data, prev, preferAdapter));
          if (focus) {
            const nativeList = platformAdapters(data.adapters, data.accounts);
            const defaultAdapter = nativeList.find((a) => a.installed)?.id ?? nativeList[0]?.id ?? "codex";
            onRequestAddModal({
              adapterId: defaultAdapter,
              presetAlias: "",
              entityKind: "provider",
              keyTargetProvider: null,
              lockAdapter: false,
              initialPreset: focus.preset,
            });
          }
        }
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [applySnap, onRequestAddModal],
  );

  useEffect(() => {
    void loadAccounts(initialAdapter);
  }, [loadAccounts, initialAdapter]);

  useEffect(() => {
    const unsubscribe = subscribeGlobalEvents({
      onUsageQuotasUpdated: async () => {
        const current = ++snapshotRequest.current;
        try {
          const next = await api.listAccounts(false, true);
          if (current === snapshotRequest.current) applySnap(next);
        } catch (error) {
          if (current === snapshotRequest.current) setErrMsg(String(error));
        }
      },
    });
    return () => {
      snapshotRequest.current++;
      unsubscribe();
    };
  }, [applySnap]);

  const adapters = snap?.adapters ?? [];
  const accounts = snap?.accounts ?? [];
  const providers = snap?.providers ?? [];

  const adapterMap = useMemo(() => {
    const m = new Map<string, AdapterAccountCapability>();
    for (const a of adapters) m.set(a.id, a);
    return m;
  }, [adapters]);

  const adapterLabel = useCallback((id: string) => adapterMap.get(id)?.label || id, [adapterMap]);

  const handleSwitch = useCallback(
    async (id: string) => {
      if (busySwitchId) return;
      setBusySwitchId(id);
      setErrMsg("");
      try {
        const res = await api.switchAccount(id);
        applySnap(res.snapshot);
        setSwitchTick((t) => t + 1);
        showNotice(
          L(
            `${adapterLabel(res.account.adapter)} 已切换至「${res.account.alias}」`,
            `${adapterLabel(res.account.adapter)} switched to "${res.account.alias}"`,
          ),
        );
        onAccountsChanged?.();
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusySwitchId("");
      }
    },
    [busySwitchId, applySnap, showNotice, adapterLabel, onAccountsChanged, L],
  );

  const handleCommitAlias = useCallback(
    async (acc: AccountView, nextAlias: string): Promise<boolean> => {
      try {
        const res = await api.updateAccount(acc.id, { alias: nextAlias });
        applySnap(res.snapshot);
        showNotice(L(`备注已更新为「${res.account.alias}」`, `Label updated to "${res.account.alias}"`));
        return true;
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [applySnap, showNotice, L],
  );

  const handleToggleInPool = useCallback(
    async (acc: AccountView) => {
      try {
        const res = await api.updateAccount(acc.id, { inPool: !acc.inPool });
        applySnap(res.snapshot);
        showNotice(
          res.account.inPool
            ? L(`「${acc.alias}」已加入可用池`, `"${acc.alias}" added to auto-switch pool`)
            : L(`「${acc.alias}」已移出自动切换池`, `"${acc.alias}" removed from auto-switch pool`),
        );
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      }
    },
    [applySnap, showNotice, L],
  );

  const handleToggleAutoSwitch = useCallback(
    async (adapter: string) => {
      const cur = Boolean(snap?.autoSwitch?.[adapter]);
      try {
        const res = await api.setAccountAutoSwitch(adapter, !cur);
        applySnap(res.snapshot);
        showNotice(
          !cur
            ? L(
                `${adapterLabel(adapter)} 已开启额度耗尽自动切换`,
                `Auto-switch on exhaustion enabled for ${adapterLabel(adapter)}`,
              )
            : L(
                `${adapterLabel(adapter)} 已切回纯手动切号`,
                `Switched ${adapterLabel(adapter)} back to manual switching`,
              ),
        );
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      }
    },
    [snap?.autoSwitch, applySnap, showNotice, adapterLabel, L],
  );

  const handleRefreshOne = useCallback(
    async (id: string) => {
      if (busyRefreshIds.has(id)) return;
      setBusyRefreshIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      setErrMsg("");
      try {
        const request = ++snapshotRequest.current;
        const res = await api.refreshAccountQuota(id);
        if (request === snapshotRequest.current) applySnap(res.snapshot);
        if (res.account.quota?.error) {
          setErrMsg(res.account.quota.error);
        } else {
          showNotice(L(`已刷新「${res.account.alias}」状态`, `Refreshed "${res.account.alias}"`));
        }
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyRefreshIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [busyRefreshIds, applySnap, showNotice, L],
  );

  const handleRefreshAll = useCallback(async () => {
    if (busyRefreshAll) return;
    setBusyRefreshAll(true);
    setErrMsg("");
    try {
      const request = ++snapshotRequest.current;
      const next = await api.refreshAllAccountsQuota();
      if (request === snapshotRequest.current) applySnap(next);
      showNotice(L("已刷新全部账号额度", "Refreshed all account quotas"));
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyRefreshAll(false);
    }
  }, [busyRefreshAll, applySnap, showNotice, L]);

  const handleDelete = useCallback(
    async (acc: AccountView): Promise<boolean> => {
      setErrMsg("");
      try {
        const res = await api.deleteAccount(acc.id);
        applySnap(res.snapshot);
        showNotice(L(`已从猫咖移除「${acc.alias}」`, `Removed "${acc.alias}" from Clowder`));
        onAccountsChanged?.();
        return true;
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [applySnap, showNotice, onAccountsChanged, L],
  );

  const handleRediscoverLive = useCallback(
    async (adapter: string) => {
      setBusyRediscover(true);
      setErrMsg("");
      try {
        const res = await api.rediscoverAccounts(adapter);
        applySnap(res.snapshot);
        if (res.result.imported > 0) {
          const names =
            res.result.names?.join(L("、", ", ")) ||
            L(`${res.result.imported} 个账号`, `${res.result.imported} account(s)`);
          showNotice(L(`已重新导入本机账号：${names}`, `Re-imported local account(s): ${names}`));
          onAccountsChanged?.();
        } else {
          showNotice(L("未检测到可重新导入的本机登录凭据", "No local credentials found to re-import"));
        }
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyRediscover(false);
      }
    },
    [applySnap, showNotice, onAccountsChanged, L],
  );

  const importMagpie = useCallback(
    async (fromModal = false): Promise<{ imported: number; message?: string }> => {
      if (!fromModal) {
        setBusyImport(true);
        setErrMsg("");
      }
      try {
        const res = await api.importMagpieAccounts();
        applySnap(res.snapshot);
        if (res.result.imported > 0) {
          showNotice(
            L(`已从 Magpie 导入 ${res.result.imported} 个账号`, `Imported ${res.result.imported} account(s) from Magpie`),
          );
          if (res.snapshot.accounts.length > 0 && !selection.id) {
            setSelection({ kind: "adapter", id: res.snapshot.accounts[0].adapter });
          }
          onAccountsChanged?.();
          return { imported: res.result.imported };
        }
        const msg = L("本机 Magpie 账号均已存在，无需重复导入", "All local Magpie accounts are already imported");
        if (!fromModal) showNotice(msg);
        return { imported: 0, message: msg };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!fromModal) setErrMsg(msg);
        throw e;
      } finally {
        if (!fromModal) setBusyImport(false);
      }
    },
    [applySnap, showNotice, selection.id, onAccountsChanged, L],
  );

  return {
    snap,
    loading,
    selection,
    setSelection,
    adapters,
    accounts,
    providers,
    adapterMap,
    busySwitchId,
    switchTick,
    busyRefreshIds,
    busyRefreshAll,
    busyRediscover,
    busyImport,
    notice,
    setNotice,
    errMsg,
    setErrMsg,
    applySnap,
    showNotice,
    loadAccounts,
    handleSwitch,
    handleCommitAlias,
    handleToggleInPool,
    handleToggleAutoSwitch,
    handleRefreshOne,
    handleRefreshAll,
    handleDelete,
    handleRediscoverLive,
    importMagpie,
  };
}
