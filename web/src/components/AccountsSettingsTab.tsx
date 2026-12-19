import {
  Check,
  ChevronDown,
  Copy,
  Download,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  type APIProviderView,
  type AccountView,
  type AccountsSnapshot,
  type AdapterAccountCapability,
  type Agent,
  type LoginFlowSnapshot,
} from "../lib/api";
import { resetQuotaProbes, startQuotaProbes } from "../lib/accountQuotaProbe";
import { computeQuotaPace } from "../lib/quotaPace";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "./AgentAvatar";
import { AddAPIProviderForm, APIProviderWorkspace } from "./APIProviderWorkspace";
import { ProviderGlyph } from "./ProviderGlyph";
import { QuotaBar, type QuotaBarTone } from "./QuotaBar";
import "./AccountsSettingsTab.css";

interface AccountsSettingsTabProps {
  agents: Agent[];
  initialAdapter?: string;
  onClose: () => void;
  onAccountsChanged?: () => void;
}

type AddTabMode = "oauth" | "token" | "import";
type AddEntityKind = "account" | "provider";
type RailSelection =
  | { kind: "adapter"; id: string }
  | { kind: "provider"; id: string };

function fmtResetShort(iso?: string): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return "即将重置";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m 后重置`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m 后重置`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h 后重置`;
}

function fmtDateShort(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function fmtSourceLabel(acc: AccountView, label: string): string {
  switch (acc.source) {
    case "live":
      return `本机 ${label}`;
    case "magpie":
      return "Magpie 导入";
    case "setup-token":
      return "setup-token";
    case "api-key":
      return "API Key / 配置";
    case "oauth":
      return "猫咖保险库";
    default:
      return "猫咖保险库";
  }
}

function shortRailLabel(label: string): string {
  return label.replace(/\s*\(DSH\)$/, "");
}

function barTone(pct: number): QuotaBarTone {
  if (pct >= 90) return "danger";
  if (pct >= 70) return "warn";
  return "ok";
}

function maxUsedPercent(acc: AccountView): number | null {
  const wins = acc.quota?.windows ?? [];
  const pctWins = wins.filter((w) => !w.display || w.usedPercent > 0);
  if (pctWins.length === 0) return null;
  let maxPct = 0;
  for (const w of pctWins) {
    if (w.usedPercent > maxPct) maxPct = w.usedPercent;
  }
  return maxPct;
}

function accountDotClass(acc: AccountView): string {
  if (acc.lapsed) return "is-danger";
  if (acc.active) {
    const pct = maxUsedPercent(acc);
    if (pct !== null && pct >= 80) return "is-amber";
    return "is-blue";
  }
  return acc.inPool ? "is-green" : "is-muted";
}

function adapterDotClass(items: AccountView[]): string {
  if (items.length === 0) return "is-muted";
  if (items.some((a) => a.lapsed)) return "is-danger";
  const active = items.find((a) => a.active);
  if (active) {
    const pct = maxUsedPercent(active);
    if (pct !== null && pct >= 80) return "is-amber";
    return "is-blue";
  }
  return "is-green";
}

function defaultAddModeFor(cap?: AdapterAccountCapability): AddTabMode {
  if (cap?.canOAuthAdd) return "oauth";
  if (cap?.canTokenAdd) return "token";
  return "import";
}

function platformAdapters(adapters: AccountsSnapshot["adapters"], accounts: AccountsSnapshot["accounts"]) {
  return adapters.filter((a) => a.supported && (a.accountKind !== "byok" ||
    accounts.some((account) => account.adapter === a.id && account.authKind === "oauth")));
}

function resolveRailSelection(
  data: AccountsSnapshot,
  prev: RailSelection,
  preferAdapter?: string,
): RailSelection {
  const accountAdapters = platformAdapters(data.adapters, data.accounts);
  const provs = data.providers ?? [];
  const withAccounts = new Set(data.accounts.map((a) => a.adapter));

  if (preferAdapter) {
    const matchedCap = data.adapters.find((a) => a.id === preferAdapter);
    if (matchedCap?.accountKind === "byok" && !accountAdapters.includes(matchedCap)) {
      const matchedProv = provs.find((p) => p.targets?.[preferAdapter]) ?? provs[0];
      if (matchedProv) return { kind: "provider", id: matchedProv.id };
    }
    if (accountAdapters.some((a) => a.id === preferAdapter)) {
      return { kind: "adapter", id: preferAdapter };
    }
  }
  if (prev.kind === "provider" && prev.id && provs.some((p) => p.id === prev.id)) {
    return prev;
  }
  if (
    prev.kind === "adapter" &&
    prev.id &&
    accountAdapters.some((a) => a.id === prev.id)
  ) {
    return prev;
  }
  const firstLogged = accountAdapters.find((a) => withAccounts.has(a.id));
  if (firstLogged) return { kind: "adapter", id: firstLogged.id };
  if (provs.length > 0) return { kind: "provider", id: provs[0].id };
  const firstInstalled = accountAdapters.find((a) => a.installed);
  return { kind: "adapter", id: firstInstalled?.id ?? accountAdapters[0]?.id ?? "" };
}

export function AccountsSettingsTab({
  agents,
  initialAdapter,
  onClose,
  onAccountsChanged,
}: AccountsSettingsTabProps) {
  const cachedSnap = getCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts) ?? null;
  const [snap, setSnap] = useState<AccountsSnapshot | null>(cachedSnap);
  const [loading, setLoading] = useState(!cachedSnap);
  const [selection, setSelection] = useState<RailSelection>(() => {
    const base: RailSelection = initialAdapter
      ? { kind: "adapter", id: initialAdapter }
      : { kind: "adapter", id: "" };
    return cachedSnap ? resolveRailSelection(cachedSnap, base, initialAdapter) : base;
  });
  const [showUnlogged, setShowUnlogged] = useState(false);
  const [expandedAccId, setExpandedAccId] = useState<string>("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [busySwitchId, setBusySwitchId] = useState<string>("");
  const [busyRefreshId, setBusyRefreshId] = useState<string>("");
  const [busyRefreshAll, setBusyRefreshAll] = useState(false);
  const [busyRemoveId, setBusyRemoveId] = useState<string>("");
  const [busyRediscover, setBusyRediscover] = useState(false);
  const [confirmRemoveId, setConfirmRemoveId] = useState<string>("");
  const [notice, setNotice] = useState("");
  const [errMsg, setErrMsg] = useState("");

  // Add account / provider modal state — 100% driven by snap.adapters + snap.providerPresets
  const [addOpen, setAddOpen] = useState(false);
  const [addEntityKind, setAddEntityKind] = useState<AddEntityKind>("account");
  const [addKeyTargetProvider, setAddKeyTargetProvider] = useState<APIProviderView | null>(null);
  const [addAdapter, setAddAdapter] = useState<string>("codex");
  const [addMode, setAddMode] = useState<AddTabMode>("oauth");
  const [addAlias, setAddAlias] = useState("");
  const [addMethod, setAddMethod] = useState<string>("");
  const [addToken, setAddToken] = useState("");
  const [addFlow, setAddFlow] = useState<LoginFlowSnapshot | null>(null);
  const [addErr, setAddErr] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"" | "url" | "code">("");
  const [callbackInput, setCallbackInput] = useState("");

  const activeFlowIdRef = useRef("");

  const applySnap = useCallback((next: AccountsSnapshot) => {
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
        const data = await fetchCached(
          VIEW_CACHE_KEYS.accounts,
          () => api.listAccounts(forceRefresh),
          { force: forceRefresh },
        );
        setSnap(data);
        setSelection((prev) => resolveRailSelection(data, prev, preferAdapter));
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadAccounts(initialAdapter);
  }, [loadAccounts, initialAdapter]);

  const adapters = snap?.adapters ?? [];
  const accounts = snap?.accounts ?? [];
  const providers = snap?.providers ?? [];
  const providerPresets = snap?.providerPresets ?? [];
  const providerTargets = snap?.providerTargets ?? [];

  const adapterMap = useMemo(() => {
    const m = new Map<string, AdapterAccountCapability>();
    for (const a of adapters) m.set(a.id, a);
    return m;
  }, [adapters]);

  const accountsByAdapter = useMemo(() => {
    const m = new Map<string, AccountView[]>();
    for (const acc of accounts) {
      const list = m.get(acc.adapter);
      if (list) list.push(acc);
      else m.set(acc.adapter, [acc]);
    }
    return m;
  }, [accounts]);

  // Left section 1: native-account CLIs (logged-in on top; installed-unlogged collapsed underneath).
  const nativeAdapters = useMemo(
    () => platformAdapters(adapters, accounts),
    [adapters, accounts],
  );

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

  // Add-account picker lists native-account CLIs (installed first, then uninstalled).
  const addableAdapters = useMemo(() => {
    return [...nativeAdapters].sort((a, b) => Number(b.installed) - Number(a.installed));
  }, [nativeAdapters]);

  const currentProvider = useMemo(
    () =>
      selection.kind === "provider"
        ? providers.find((p) => p.id === selection.id) ?? null
        : null,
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
  const expandedAcc = useMemo(
    () => platformAccounts.find((a) => a.id === expandedAccId) ?? null,
    [platformAccounts, expandedAccId],
  );
  const addCap = adapterMap.get(addAdapter) ?? addableAdapters[0];

  // Auto-expand unlogged section when there are zero logged-in CLIs yet.
  const isUnloggedExpanded = showUnlogged || loggedAdapters.length === 0;

  useEffect(() => {
    if (!expandedAcc) {
      setAliasDraft("");
      return;
    }
    setAliasDraft(expandedAcc.alias);
    setConfirmRemoveId("");
  }, [expandedAcc?.id, expandedAcc?.alias]);

  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Revalidate the queue on list changes, but let in-flight probes finish while mounted.
  useEffect(() => {
    if (!currentCap?.supportsQuota || platformAccounts.length === 0) return;
    return startQuotaProbes(platformAccounts, mountedRef, applySnap, setBusyRefreshId);
  }, [currentCap?.supportsQuota, platformAccounts, applySnap]);

  const followingAgents = useMemo(() => {
    if (!currentAdapterId) return [];
    return agents.filter(
      (a) => a.adapter === currentAdapterId && a.available && !(a.accountId ?? "").trim(),
    );
  }, [agents, currentAdapterId]);

  const boundAgentsByAccount = useMemo(() => {
    const m = new Map<string, Agent[]>();
    if (!currentAdapterId) return m;
    for (const ag of agents) {
      const aid = (ag.accountId ?? "").trim();
      if (ag.adapter === currentAdapterId && ag.available && aid) {
        const list = m.get(aid);
        if (list) list.push(ag);
        else m.set(aid, [ag]);
      }
    }
    return m;
  }, [agents, currentAdapterId]);

  const adapterLabel = (id: string) => adapterMap.get(id)?.label || id;

  const handleSelectAdapter = (id: string) => {
    setSelection({ kind: "adapter", id });
    setExpandedAccId("");
    setConfirmRemoveId("");
    setNotice("");
    setErrMsg("");
  };

  const handleSelectProvider = (id: string) => {
    setSelection({ kind: "provider", id });
    setExpandedAccId("");
    setConfirmRemoveId("");
    setNotice("");
    setErrMsg("");
  };

  const handleSwitch = async (id: string) => {
    if (busySwitchId) return;
    setBusySwitchId(id);
    setErrMsg("");
    try {
      const res = await api.switchAccount(id);
      applySnap(res.snapshot);
      showNotice(`${adapterLabel(res.account.adapter)} 已切换至「${res.account.alias}」`);
      onAccountsChanged?.();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusySwitchId("");
    }
  };

  const handleCommitAlias = async (acc: AccountView) => {
    const next = aliasDraft.trim();
    if (!next || next === acc.alias) {
      setAliasDraft(acc.alias);
      return;
    }
    try {
      const res = await api.updateAccount(acc.id, { alias: next });
      applySnap(res.snapshot);
      showNotice(`备注已更新为「${res.account.alias}」`);
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      setAliasDraft(acc.alias);
    }
  };

  const handleToggleInPool = async (acc: AccountView) => {
    try {
      const res = await api.updateAccount(acc.id, { inPool: !acc.inPool });
      applySnap(res.snapshot);
      showNotice(
        res.account.inPool ? `「${acc.alias}」已加入可用池` : `「${acc.alias}」已移出自动切换池`,
      );
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleToggleAutoSwitch = async (adapter: string) => {
    const cur = Boolean(snap?.autoSwitch?.[adapter]);
    try {
      const res = await api.setAccountAutoSwitch(adapter, !cur);
      applySnap(res.snapshot);
      showNotice(
        !cur
          ? `${adapterLabel(adapter)} 已开启额度耗尽自动切换`
          : `${adapterLabel(adapter)} 已切回纯手动切号`,
      );
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRefreshOne = async (id: string) => {
    if (busyRefreshId) return;
    setBusyRefreshId(id);
    setErrMsg("");
    try {
      const res = await api.refreshAccountQuota(id);
      applySnap(res.snapshot);
      if (res.account.quota?.error) {
        setErrMsg(res.account.quota.error);
      } else {
        showNotice(`已刷新「${res.account.alias}」状态`);
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyRefreshId("");
    }
  };

  const handleRefreshAll = async () => {
    if (busyRefreshAll) return;
    setBusyRefreshAll(true);
    setErrMsg("");
    try {
      resetQuotaProbes();
      const next = await api.refreshAllAccountsQuota();
      applySnap(next);
      showNotice("已刷新全部账号额度");
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyRefreshAll(false);
    }
  };

  const handleDelete = async (acc: AccountView) => {
    setBusyRemoveId(acc.id);
    setErrMsg("");
    try {
      const res = await api.deleteAccount(acc.id);
      applySnap(res.snapshot);
      setConfirmRemoveId("");
      setExpandedAccId((prev) => (prev === acc.id ? "" : prev));
      showNotice(`已从猫咖移除「${acc.alias}」`);
      onAccountsChanged?.();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
      setConfirmRemoveId("");
    } finally {
      setBusyRemoveId("");
    }
  };

  const handleRediscoverLive = async (adapter: string) => {
    setBusyRediscover(true);
    setErrMsg("");
    try {
      const res = await api.rediscoverAccounts(adapter);
      applySnap(res.snapshot);
      if (res.result.imported > 0) {
        const names = res.result.names?.join("、") || `${res.result.imported} 个账号`;
        showNotice(`已重新导入本机账号：${names}`);
        onAccountsChanged?.();
      } else {
        showNotice("未检测到可重新导入的本机登录凭据");
      }
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyRediscover(false);
    }
  };

  const handleImportMagpie = async () => {
    setAddBusy(true);
    setErrMsg("");
    setAddErr("");
    try {
      const res = await api.importMagpieAccounts();
      applySnap(res.snapshot);
      if (res.result.imported > 0) {
        showNotice(`已从 Magpie 导入 ${res.result.imported} 个账号`);
        if (res.snapshot.accounts.length > 0 && !currentAdapterId && !currentProvider) {
          setSelection({ kind: "adapter", id: res.snapshot.accounts[0].adapter });
        }
        onAccountsChanged?.();
        setAddOpen(false);
      } else {
        const msg = "本机 Magpie 账号均已存在，无需重复导入";
        if (addOpen) setAddErr(msg);
        else showNotice(msg);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (addOpen) setAddErr(msg);
      else setErrMsg(msg);
    } finally {
      setAddBusy(false);
    }
  };

  // --- Add Account Modal flow management ---
  const cancelAddFlow = useCallback(async () => {
    const fid = activeFlowIdRef.current;
    if (!fid) return;
    activeFlowIdRef.current = "";
    try {
      await api.cancelHarnessLogin(fid);
    } catch {
      // ignore
    }
  }, []);

  const selectAddAdapter = (adapterId: string, preferredMode?: AddTabMode) => {
    void cancelAddFlow();
    const cap = adapterMap.get(adapterId);
    setAddAdapter(adapterId);
    setAddFlow(null);
    setAddErr("");
    setAddToken("");
    setCallbackInput("");
    setAddMethod(cap?.loginMethods?.[0]?.id ?? "");
    if (preferredMode) {
      if (preferredMode === "oauth" && !cap?.canOAuthAdd) {
        setAddMode(defaultAddModeFor(cap));
      } else if (preferredMode === "token" && !cap?.canTokenAdd) {
        setAddMode(defaultAddModeFor(cap));
      } else {
        setAddMode(preferredMode);
      }
    } else {
      setAddMode(defaultAddModeFor(cap));
    }
  };

  const openAddModal = (
    adapterId?: string,
    mode?: AddTabMode,
    presetAlias = "",
    entityKind?: AddEntityKind,
    keyTargetProvider?: APIProviderView | null,
  ) => {
    const target =
      adapterId ||
      currentAdapterId ||
      loggedAdapters[0]?.id ||
      addableAdapters[0]?.id ||
      "codex";
    setAddAlias(presetAlias);
    setAddKeyTargetProvider(keyTargetProvider ?? null);
    setAddEntityKind(
      entityKind ?? (keyTargetProvider || selection.kind === "provider" ? "provider" : "account"),
    );
    selectAddAdapter(target, mode);
    setAddOpen(true);
  };

  const closeAddModal = () => {
    void cancelAddFlow();
    setAddOpen(false);
    setAddFlow(null);
    setAddKeyTargetProvider(null);
  };

  const startIsolatedLogin = async (methodOverride?: string) => {
    await cancelAddFlow();
    setAddErr("");
    setAddBusy(true);
    setCallbackInput("");
    try {
      const m = methodOverride ?? addMethod;
      const flow = await api.startAddAccount(addAdapter, addAlias.trim(), m);
      activeFlowIdRef.current = flow.flowId;
      setAddFlow(flow);
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  useEffect(() => {
    if (!addOpen || !addFlow) return;
    if (addFlow.status !== "starting" && addFlow.status !== "waiting") {
      if (addFlow.status === "succeeded") {
        activeFlowIdRef.current = "";
        void loadAccounts(addAdapter, true).then(() => {
          showNotice(
            `已添加 ${adapterLabel(addAdapter)} 账号${addFlow.account ? `「${addFlow.account}」` : ""}`,
          );
          onAccountsChanged?.();
          setAddOpen(false);
          setAddFlow(null);
        });
      } else {
        activeFlowIdRef.current = "";
        if (addFlow.error) setAddErr(addFlow.error);
      }
      return;
    }

    const timer = window.setInterval(() => {
      api
        .getHarnessLogin(addFlow.flowId)
        .then((next) => {
          setAddFlow((prev) => (prev && prev.flowId === next.flowId ? next : prev));
        })
        .catch(() => {
          // transient poll miss
        });
    }, 650);
    return () => window.clearInterval(timer);
  }, [addOpen, addFlow, addAdapter, loadAccounts, onAccountsChanged, showNotice]);

  useEffect(() => {
    return () => {
      void cancelAddFlow();
    };
  }, [cancelAddFlow]);

  const handleSaveTokenAccount = async () => {
    if (!addToken.trim()) {
      setAddErr(`请先输入 ${addCap?.tokenLabel || "凭证"} 内容`);
      return;
    }
    setAddBusy(true);
    setAddErr("");
    try {
      const res = await api.addTokenAccount(addAdapter, addToken.trim(), addAlias.trim());
      applySnap(res.snapshot);
      setSelection({ kind: "adapter", id: res.account.adapter });
      showNotice(`已添加 ${adapterLabel(addAdapter)} 账号「${res.account.alias}」`);
      onAccountsChanged?.();
      setAddOpen(false);
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  const handleCopy = async (text: string, key: "url" | "code") => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((c) => (c === key ? "" : c)), 1800);
    } catch {
      // ignore
    }
  };

  const handleSendCallback = async () => {
    if (!addFlow || !callbackInput.trim()) return;
    try {
      const next = await api.sendHarnessLoginInput(addFlow.flowId, callbackInput.trim());
      setAddFlow(next);
      setCallbackInput("");
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    }
  };

  const isMultilineToken =
    addCap?.tokenLabel?.toLowerCase().includes("json") ||
    addCap?.tokenPlaceholder?.trim().startsWith("{");

  const renderRailRow = (adp: AdapterAccountCapability, dim: boolean) => {
    const items = accountsByAdapter.get(adp.id) ?? [];
    const isSel = selection.kind === "adapter" && currentAdapterId === adp.id;
    return (
      <button
        key={adp.id}
        type="button"
        className={`acct-cli-row${isSel ? " is-selected" : ""}${dim ? " is-dim" : ""}`}
        title={adp.label}
        onClick={() => handleSelectAdapter(adp.id)}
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
        onClick={() => handleSelectProvider(prov.id)}
      >
        <ProviderGlyph preset={prov.preset} size={15} />
        <span className="acct-cli-name">{prov.name}</span>
        <span className="acct-cli-meta">
          {syncedCount > 0 && <span className="acct-cli-cnt">{syncedCount}端</span>}
          <span className={`acct-dot ${dotCls}`} />
        </span>
      </button>
    );
  };

  return (
    <div className="acct-wrap">
      <div className="settings-head">
        <span>账号与密钥</span>
        <div className="acct-head-actions">
          <button
            type="button"
            className="btn ghost sm"
            disabled={addBusy}
            onClick={() => void handleImportMagpie()}
            title="从本机 ~/.config/magpie/logins.json 导入所有受支持 CLI 账号"
          >
            <Download size={12} />
            <span>
              导入
              {snap && snap.magpieImportCount > 0 ? ` (${snap.magpieImportCount})` : ""}
            </span>
          </button>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busyRefreshAll || (accounts.length === 0 && providers.length === 0)}
            onClick={() => void handleRefreshAll()}
            title="并发刷新所有账号额度与 API 服务商余额"
          >
            <RefreshCw size={12} className={busyRefreshAll ? "is-spinning" : ""} />
            <span>全部刷新</span>
          </button>
          <button type="button" className="icon-btn" title="关闭" onClick={onClose}>
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="acct-split">
        {/* Left CLI index rail — dynamically derived from runtime.BuiltinSpecs() */}
        <aside className="acct-rail" aria-label="CLI 平台列表">
          <div className="acct-rail-scroll">
            {loggedAdapters.length > 0 && (
              <>
                <div className="acct-rail-sec">
                  <span>平台账号</span>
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
                  <span>未登录（{unloggedAdapters.length}）</span>
                  <ChevronDown
                    size={12}
                    className={`acct-unlogged-chev${isUnloggedExpanded ? " is-open" : ""}`}
                  />
                </button>
                {isUnloggedExpanded &&
                  unloggedAdapters.map((adp) => renderRailRow(adp, true))}
              </>
            )}

            <div className="acct-rail-div" />
            <div className="acct-rail-sec">
              <span>API 服务商</span>
              <span>{providers.length}</span>
            </div>
            {providers.length > 0 ? (
              providers.map((p) => renderProviderRow(p))
            ) : (
              <button
                type="button"
                className="acct-cli-row is-dim"
                onClick={() => openAddModal(undefined, undefined, "", "provider")}
              >
                <Plus size={14} />
                <span className="acct-cli-name">添加服务商密钥</span>
              </button>
            )}
          </div>
          <div className="settings-rail-foot">
            <button
              type="button"
              className="settings-rail-add-btn"
              disabled={loading || addableAdapters.length === 0}
              onClick={() => openAddModal(currentCap?.id)}
            >
              <Plus size={13} />
              <span>添加账号或密钥</span>
            </button>
          </div>
        </aside>

        {/* Right Workspace — either API Provider or Native Account CLI */}
        <div className="acct-main">
          {loading ? (
            <div className="acct-empty">正在读取本机账号...</div>
          ) : currentProvider ? (
            <APIProviderWorkspace
              provider={currentProvider}
              targets={providerTargets}
              agents={agents}
              notice={notice}
              errMsg={errMsg}
              onClearNotice={() => {
                setNotice("");
                setErrMsg("");
              }}
              onNotice={showNotice}
              onError={setErrMsg}
              onSnapshot={applySnap}
              onOpenAddKey={(prov) => openAddModal(undefined, undefined, "", "provider", prov)}
              onProviderDeleted={(nextSnap) => {
                applySnap(nextSnap);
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
              <div className="acct-empty-title">暂无受支持的 CLI</div>
            </div>
          ) : (
            <>
              <div className="acct-plat-head">
                <div className="acct-plat-top">
                  <div className="acct-plat-id">
                    <div className="acct-plat-icon">
                      <HarnessGlyph adapter={currentCap.id} size={19} />
                    </div>
                    <div className="acct-plat-txt">
                      <div className="acct-plat-title">{currentCap.label}</div>
                      <div className="acct-plat-sub">
                        {platformAccounts.length > 0
                          ? `共 ${platformAccounts.length} 个账号`
                          : "未配置账号"}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => openAddModal(currentCap.id, undefined, "", "account")}
                  >
                    <Plus size={12} />
                    <span>添加账号</span>
                  </button>
                </div>

                {platformAccounts.length > 0 && (
                  <div className="acct-plat-policy">
                    <div className="acct-plat-policy-left">
                      <span
                        className="acct-plat-policy-lbl"
                        title="未独立绑定账号的成员将自动跟随本机当前账号"
                      >
                        跟随当前
                      </span>
                      {followingAgents.length > 0 ? (
                        <span className="acct-ava-stack">
                          {followingAgents.map((ag) => (
                            <span
                              key={ag.id}
                              className="acct-ava-item"
                              title={ag.displayName || ag.name}
                            >
                              <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="acct-muted-val">均已独立绑号</span>
                      )}
                    </div>

                    {currentCap.supportsAutoSwitch ? (
                      <div className="acct-plat-policy-right">
                        <span
                          className="acct-plat-policy-lbl"
                          title="开启后，当前账号窗口耗尽时，猫咖自动切换至可用池中下一个有余量的账号"
                        >
                          耗尽自动切
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-label={`${currentCap.label} 耗尽自动切换`}
                          aria-checked={Boolean(snap?.autoSwitch?.[currentCap.id])}
                          className={`acct-toggle sm${snap?.autoSwitch?.[currentCap.id] ? " is-on" : ""}`}
                          onClick={() => void handleToggleAutoSwitch(currentCap.id)}
                        />
                      </div>
                    ) : (
                      <span className="acct-muted-val">手动切号</span>
                    )}
                  </div>
                )}
              </div>

              {platformAccounts.length === 0 ? (
                <div className="acct-empty">
                  {(notice || errMsg) && (
                    <div
                      className={`acct-banner${errMsg ? " is-err" : " is-ok"}`}
                      style={{ alignSelf: "stretch", marginBottom: 12 }}
                    >
                      <span>{errMsg || notice}</span>
                      <button
                        type="button"
                        className="acct-banner-x"
                        onClick={() => {
                          setNotice("");
                          setErrMsg("");
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )}
                  <div className="acct-empty-ico">
                    <HarnessGlyph adapter={currentCap.id} size={22} />
                  </div>
                  <div className="acct-empty-title">
                    {(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0
                      ? `${currentCap.label} 暂未在猫咖启用`
                      : `${currentCap.label} 尚未登录`}
                  </div>
                  <div className="acct-empty-desc">
                    {(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0
                      ? "检测到本机已有登录凭据（此前已从猫咖移除），可随时一键重新导入，或添加其他账号。"
                      : "添加账号后，猫咖将记住凭据，支持多号额度比对与单持有者原子切号。"}
                  </div>
                  <div className="acct-empty-actions">
                    {(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0 && (
                      <button
                        type="button"
                        className="btn primary"
                        disabled={busyRediscover}
                        onClick={() => void handleRediscoverLive(currentCap.id)}
                      >
                        {busyRediscover ? (
                          <Loader2 size={13} className="spin" />
                        ) : (
                          <Download size={13} />
                        )}
                        <span>重新导入本机账号</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0 ? "btn" : "btn primary"}
                      onClick={() => openAddModal(currentCap.id)}
                    >
                      <Plus size={13} />
                      <span>添加 {currentCap.label} 账号</span>
                    </button>
                    {snap?.magpieAvailable && (
                      <button
                        type="button"
                        className="btn"
                        disabled={addBusy}
                        onClick={() => void handleImportMagpie()}
                      >
                        <Download size={13} />
                        <span>从 Magpie 导入</span>
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="acct-body">
                  {(notice || errMsg) && (
                    <div className={`acct-banner${errMsg ? " is-err" : " is-ok"}`}>
                      <span>{errMsg || notice}</span>
                      <button
                        type="button"
                        className="acct-banner-x"
                        onClick={() => {
                          setNotice("");
                          setErrMsg("");
                        }}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )}

                  {(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0 && (
                    <div className="acct-dismissed-bar">
                      <span>
                        检测到 {snap?.dismissedLive?.[currentCap.id]} 个已从猫咖移除的本机登录凭据
                      </span>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={busyRediscover}
                        onClick={() => void handleRediscoverLive(currentCap.id)}
                      >
                        {busyRediscover ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                        <span>重新导入</span>
                      </button>
                    </div>
                  )}

                  {platformAccounts.map((acc) => {
                    const expanded = expandedAccId === acc.id;
                    const boundAgents = boundAgentsByAccount.get(acc.id) ?? [];
                    const emailSub = acc.email || acc.user || "";
                    const showSubEmail = Boolean(emailSub && emailSub !== acc.alias);
                    const sourceText = `${fmtSourceLabel(acc, currentCap.label)}${
                      acc.until ? ` · 到期 ${fmtDateShort(acc.until)}` : ""
                    }`;

                    return (
                      <div key={acc.id} className="acct-card">
                        <div className="acct-card-main">
                          <div className="acct-card-top">
                            <div className="acct-card-who">
                              <span className={`acct-dot ${accountDotClass(acc)}`} />
                              <div className="acct-card-name-wrap">
                                <div className="acct-card-name-line">
                                  <span className="acct-card-name" title={acc.alias}>
                                    {acc.alias}
                                  </span>
                                  {acc.plan && (
                                    <span className="acct-chip is-neutral">{acc.plan}</span>
                                  )}
                                  {acc.active ? (
                                    <span className="acct-chip is-blue">当前</span>
                                  ) : acc.lapsed ? (
                                    <span className="acct-chip is-danger">需重登</span>
                                  ) : null}
                                </div>
                                {showSubEmail && (
                                  <div className="acct-card-email" title={emailSub}>
                                    {emailSub}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="acct-card-actions">
                              {boundAgents.length > 0 && (
                                <span
                                  className="acct-bound-group"
                                  title={`独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`}
                                >
                                  <span className="acct-ava-stack">
                                    {boundAgents.map((ag) => (
                                      <span
                                        key={ag.id}
                                        className="acct-ava-item"
                                        title={`独立绑定：${ag.displayName || ag.name}`}
                                      >
                                        <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                                      </span>
                                    ))}
                                  </span>
                                </span>
                              )}
                              {acc.lapsed ? (
                                <button
                                  type="button"
                                  className="btn primary xs"
                                  onClick={() =>
                                    openAddModal(
                                      acc.adapter,
                                      acc.authKind === "setup_token" ||
                                        acc.authKind === "api_key"
                                        ? "token"
                                        : "oauth",
                                      acc.alias,
                                    )
                                  }
                                >
                                  重登
                                </button>
                              ) : !acc.active ? (
                                <button
                                  type="button"
                                  className="btn primary xs"
                                  disabled={busySwitchId !== ""}
                                  onClick={() => void handleSwitch(acc.id)}
                                >
                                  {busySwitchId === acc.id ? "切换中..." : "设为当前"}
                                </button>
                              ) : null}

                              {!acc.lapsed && (
                                <button
                                  type="button"
                                  className="icon-btn acct-card-icon-btn"
                                  title="刷新此号状态"
                                  disabled={busyRefreshId === acc.id}
                                  onClick={() => void handleRefreshOne(acc.id)}
                                >
                                  <RefreshCw
                                    size={12}
                                    className={busyRefreshId === acc.id ? "is-spinning" : ""}
                                  />
                                </button>
                              )}

                              <button
                                type="button"
                                className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
                                title="备注、可用池与移除"
                                aria-expanded={expanded}
                                onClick={() => {
                                  setExpandedAccId((prev) => (prev === acc.id ? "" : acc.id));
                                  setConfirmRemoveId("");
                                }}
                              >
                                <SlidersHorizontal size={13} />
                              </button>
                            </div>
                          </div>

                          {!acc.lapsed && (
                            <>
                              {acc.quota?.windows && acc.quota.windows.length > 0 ? (
                                (() => {
                                  const hasAnyPace = acc.quota.windows.some(
                                    (win) => !(win.display && win.usedPercent === 0) && computeQuotaPace(win, false) !== null,
                                  );
                                  return (
                                    <div className="acct-quota-list">
                                      {acc.quota.windows.map((w) => {
                                        if (w.display && w.usedPercent === 0) {
                                          return (
                                            <div key={w.name} className="acct-q-head">
                                              <span className="acct-q-name">{w.name}</span>
                                              <span className="acct-q-pct">{w.display}</span>
                                            </div>
                                          );
                                        }
                                        const pace = computeQuotaPace(w, false);
                                        return (
                                          <div key={w.name} className="acct-q-win" title={pace?.tooltip}>
                                            <div className="acct-q-head">
                                              <span className="acct-q-name">{w.name}</span>
                                              <span className="acct-q-right">
                                                {w.resetsAt && (
                                                  <span className="acct-q-reset">
                                                    {fmtResetShort(w.resetsAt)}
                                                  </span>
                                                )}
                                                <span className="acct-q-pct">
                                                  已用 {Math.round(w.usedPercent * 10) / 10}%
                                                </span>
                                              </span>
                                            </div>
                                            <QuotaBar
                                              fillPct={w.usedPercent}
                                              tone={barTone(w.usedPercent)}
                                              pace={pace}
                                              reservePaceSlot={hasAnyPace}
                                              haloColor="var(--subtle)"
                                            />
                                          </div>
                                        );
                                      })}
                                    </div>
                                  );
                                })()
                              ) : acc.quota?.error ? (
                                <div className="acct-quota-hint is-err">{acc.quota.error}</div>
                              ) : busyRefreshId === acc.id ? (
                                <div className="acct-quota-hint">正在查询最新状态...</div>
                              ) : (
                                <div className="acct-quota-hint">{sourceText}</div>
                              )}
                            </>
                          )}
                        </div>

                        {expanded && (
                          <div className="acct-card-expand">
                            <div className="acct-exp-row">
                              <span className="acct-exp-label">账号备注</span>
                              <input
                                className="acct-alias-input"
                                value={aliasDraft}
                                placeholder={acc.email || acc.user}
                                onChange={(e) => setAliasDraft(e.target.value)}
                                onBlur={() => void handleCommitAlias(acc)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") {
                                    (e.target as HTMLInputElement).blur();
                                  }
                                }}
                              />
                            </div>

                            {currentCap.supportsAutoSwitch && (
                              <div className="acct-exp-row">
                                <span
                                  className="acct-exp-label"
                                  title="取消勾选后，自动切换将跳过此账号（仍可手动设为当前）"
                                >
                                  参与自动切换可用池
                                </span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={acc.inPool}
                                  className={`acct-toggle sm${acc.inPool ? " is-on" : ""}`}
                                  onClick={() => void handleToggleInPool(acc)}
                                />
                              </div>
                            )}

                            <div className="acct-exp-row">
                              <span className="acct-exp-label">凭据来源</span>
                              <span className="acct-muted-val">{sourceText}</span>
                            </div>

                            <div className="acct-exp-foot">
                              <span className="acct-exp-note">
                                仅从猫咖保险库移除，不影响本机登录与远端订阅
                              </span>
                              {confirmRemoveId === acc.id ? (
                                <div className="acct-remove-confirm">
                                  <span>确认移除？</span>
                                  <button
                                    type="button"
                                    className="btn danger xs"
                                    disabled={busyRemoveId === acc.id}
                                    onClick={() => void handleDelete(acc)}
                                  >
                                    {busyRemoveId === acc.id ? "移除中…" : "移除"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn ghost xs"
                                    disabled={busyRemoveId === acc.id}
                                    onClick={() => setConfirmRemoveId("")}
                                  >
                                    取消
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="btn danger-ghost xs"
                                  onClick={() => setConfirmRemoveId(acc.id)}
                                >
                                  <Trash2 size={12} />
                                  <span>移除</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* Add / Import Account or API Provider Submodal */}
      {addOpen && (
        <div
          className="acct-submodal-scrim"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeAddModal();
          }}
        >
          <div className="acct-submodal" role="dialog" aria-modal="true" aria-label="添加账号或密钥">
            <div className="acct-submodal-head">
              <span className="acct-submodal-title">
                {addEntityKind === "provider" ? (
                  addKeyTargetProvider ? (
                    <>
                      <ProviderGlyph preset={addKeyTargetProvider.preset} size={16} />
                      <span>为「{addKeyTargetProvider.name}」添加 Key</span>
                    </>
                  ) : (
                    <span>添加账号或密钥</span>
                  )
                ) : (
                  <>
                    <HarnessGlyph adapter={addAdapter} size={16} />
                    <span>添加 {addCap?.label || addAdapter} 账号</span>
                  </>
                )}
              </span>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭"
                onClick={closeAddModal}
              >
                <X size={15} />
              </button>
            </div>

            <div className="acct-submodal-body">
              {!addKeyTargetProvider && (
                <div className="acct-seg">
                  <button
                    type="button"
                    className={`acct-seg-btn${addEntityKind === "account" ? " is-active" : ""}`}
                    onClick={() => {
                      setAddEntityKind("account");
                      setAddErr("");
                    }}
                  >
                    平台账号 (OAuth)
                  </button>
                  <button
                    type="button"
                    className={`acct-seg-btn${addEntityKind === "provider" ? " is-active" : ""}`}
                    onClick={() => {
                      void cancelAddFlow();
                      setAddFlow(null);
                      setAddEntityKind("provider");
                      setAddErr("");
                    }}
                  >
                    API 服务商 / 密钥
                  </button>
                </div>
              )}

              {addEntityKind === "provider" ? (
                <>
                  {addErr && <div className="acct-submodal-err">{addErr}</div>}
                  <AddAPIProviderForm
                    presets={providerPresets}
                    targets={providerTargets}
                    existingProvider={addKeyTargetProvider}
                    busy={addBusy}
                    onBusyChange={setAddBusy}
                    onError={setAddErr}
                    onSaved={(prov, nextSnap, msg) => {
                      applySnap(nextSnap);
                      setSelection({ kind: "provider", id: prov.id });
                      showNotice(msg);
                      onAccountsChanged?.();
                      closeAddModal();
                    }}
                  />
                </>
              ) : (
                <>
              {/* Dynamic CLI selector grid across native-account built-in harnesses */}
              <div>
                <div className="acct-field-label">选择 CLI</div>
                <div className="acct-cli-grid">
                  {addableAdapters.map((adp) => (
                    <button
                      key={adp.id}
                      type="button"
                      className={`acct-cli-chip${addAdapter === adp.id ? " is-active" : ""}${!adp.installed ? " is-uninstalled" : ""}`}
                      title={adp.installed ? adp.label : `${adp.label}（本机未检测到 CLI）`}
                      onClick={() => selectAddAdapter(adp.id)}
                    >
                      <HarnessGlyph adapter={adp.id} size={13} />
                      <span>{adp.label}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* Dynamic add-mode tabs for the selected CLI */}
              <div className="acct-seg">
                {addCap?.canOAuthAdd && (
                  <button
                    type="button"
                    className={`acct-seg-btn${addMode === "oauth" ? " is-active" : ""}`}
                    onClick={() => {
                      setAddMode("oauth");
                      setAddErr("");
                    }}
                  >
                    官方登录
                  </button>
                )}
                {addCap?.canTokenAdd && (
                  <button
                    type="button"
                    className={`acct-seg-btn${addMode === "token" ? " is-active" : ""}`}
                    onClick={() => {
                      void cancelAddFlow();
                      setAddFlow(null);
                      setAddMode("token");
                      setAddErr("");
                    }}
                  >
                    {addCap.tokenLabel || "令牌 / 配置"}
                  </button>
                )}
                <button
                  type="button"
                  className={`acct-seg-btn${addMode === "import" ? " is-active" : ""}`}
                  onClick={() => {
                    void cancelAddFlow();
                    setAddFlow(null);
                    setAddMode("import");
                    setAddErr("");
                  }}
                >
                  Magpie 导入
                </button>
              </div>

              {addMode !== "import" && (
                <div>
                  <label className="acct-field-label" htmlFor="acct-new-alias">
                    账号备注（可选，可随时修改）
                  </label>
                  <input
                    id="acct-new-alias"
                    className="acct-text-input"
                    value={addAlias}
                    onChange={(e) => setAddAlias(e.target.value)}
                    placeholder="如：公司号、私人主号、备用 Pro"
                  />
                </div>
              )}

              {addMode === "oauth" && addCap?.canOAuthAdd && (
                <div className="acct-flow-box">
                  {(addCap.loginMethods?.length ?? 0) > 1 && !addFlow && (
                    <div className="acct-method-row">
                      {addCap.loginMethods!.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={`acct-method-chip${addMethod === m.id ? " is-active" : ""}`}
                          onClick={() => setAddMethod(m.id)}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  )}

                  {!addFlow ? (
                    <div className="acct-flow-desc">
                      在临时隔离目录启动官方 <code>{addCap.label}</code> 登录流程，可复制链接到其他 Chrome Profile 或无痕窗口授权，
                      <strong>不会影响你当前正在使用的账号</strong>。
                    </div>
                  ) : (
                    <div className="acct-flow-live">
                      <div className="acct-flow-status">
                        {(addFlow.status === "starting" ||
                          addFlow.status === "waiting") && (
                          <Loader2 size={13} className="is-spinning" />
                        )}
                        <span>
                          {addFlow.authUrl
                            ? "请在目标浏览器窗口完成官方授权，授权后自动保存"
                            : "正在启动官方 CLI 获取授权链接..."}
                        </span>
                      </div>

                      {addFlow.userCode && (
                        <div className="acct-code-row">
                          <span className="acct-user-code">{addFlow.userCode}</span>
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => void handleCopy(addFlow.userCode!, "code")}
                          >
                            {copiedKey === "code" ? <Check size={12} /> : <Copy size={12} />}
                            <span>{copiedKey === "code" ? "已复制" : "复制设备码"}</span>
                          </button>
                        </div>
                      )}

                      {addFlow.authUrl && (
                        <>
                          <div className="acct-auth-url">{addFlow.authUrl}</div>
                          <div className="acct-url-actions">
                            <a
                              className="btn primary sm"
                              href={addFlow.authUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              <ExternalLink size={12} />
                              <span>直接打开授权页</span>
                            </a>
                            <button
                              type="button"
                              className="btn sm"
                              onClick={() => void handleCopy(addFlow.authUrl!, "url")}
                            >
                              {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
                              <span>
                                {copiedKey === "url" ? "已复制链接" : "复制链接（贴到其他浏览器）"}
                              </span>
                            </button>
                          </div>
                        </>
                      )}

                      {addFlow.acceptsInput && (
                        <div className="acct-cb-row">
                          <input
                            className="acct-text-input"
                            value={callbackInput}
                            onChange={(e) => setCallbackInput(e.target.value)}
                            placeholder="若需手动粘贴回调 URL 或授权码，贴在此处回车"
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleSendCallback();
                            }}
                          />
                          <button
                            type="button"
                            className="btn sm"
                            onClick={() => void handleSendCallback()}
                          >
                            提交
                          </button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {addMode === "token" && addCap?.canTokenAdd && (
                <div className="acct-flow-box">
                  <div className="acct-flow-desc">
                    {addCap.tokenHint || `粘贴 ${addCap.label} 凭证内容。`}
                  </div>
                  {isMultilineToken ? (
                    <textarea
                      className="acct-textarea"
                      rows={3}
                      value={addToken}
                      onChange={(e) => setAddToken(e.target.value)}
                      placeholder={addCap.tokenPlaceholder || "{...}"}
                    />
                  ) : (
                    <input
                      type="password"
                      className="acct-text-input"
                      value={addToken}
                      onChange={(e) => setAddToken(e.target.value)}
                      placeholder={addCap.tokenPlaceholder || "输入令牌或 API Key"}
                    />
                  )}
                </div>
              )}

              {addMode === "import" && (
                <div className="acct-flow-box">
                  <div className="acct-flow-desc">
                    从本机 <code>~/.config/magpie/logins.json</code> 导入所有受支持 CLI 的账号；
                    已存在的同账号会自动跳过。
                    {snap?.magpieAvailable ? (
                      <div style={{ marginTop: 4 }}>
                        当前检测到 <strong>{snap.magpieImportCount}</strong> 个可导入的新账号。
                      </div>
                    ) : (
                      <div style={{ marginTop: 4 }}>未检测到本机 Magpie 登录文件。</div>
                    )}
                  </div>
                </div>
              )}

              {addErr && <div className="acct-submodal-err">{addErr}</div>}
                </>
              )}
            </div>

            <div className="acct-submodal-foot">
              <button type="button" className="btn ghost" onClick={closeAddModal}>
                取消
              </button>
              {addEntityKind === "provider" ? (
                <button
                  type="submit"
                  form="acct-add-provider-form"
                  className="btn primary"
                  disabled={addBusy}
                >
                  {addBusy
                    ? "保存中..."
                    : addKeyTargetProvider
                      ? "保存密钥"
                      : "保存并同步"}
                </button>
              ) : (
                <>
                  {addMode === "oauth" && !addFlow && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={addBusy}
                      onClick={() => void startIsolatedLogin()}
                    >
                      {addBusy ? "启动中..." : "生成授权链接"}
                    </button>
                  )}
                  {addMode === "token" && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={addBusy}
                      onClick={() => void handleSaveTokenAccount()}
                    >
                      {addBusy ? "保存中..." : "保存账号"}
                    </button>
                  )}
                  {addMode === "import" && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={addBusy || !snap?.magpieAvailable}
                      onClick={() => void handleImportMagpie()}
                    >
                      {addBusy ? "导入中..." : "确认导入"}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
