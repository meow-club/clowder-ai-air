import {
  Check,
  ChevronDown,
  ChevronRight,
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
  type AccountQuotaWindow,
  type AccountsSnapshot,
  type AdapterAccountCapability,
  type Agent,
  type LoginFlowSnapshot,
} from "../lib/api";
import { mergeAccountReadings } from "../lib/quotaTrend";
import { quotaTone, focusQuotaCard, quotaTime, toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import { subscribeGlobalEvents } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import {
  hasInteractiveMenuCue,
  loginAutoOpenKey,
  missingLoginCLI,
  LOGIN_OUTPUT_STALL_MS,
  shouldAutoExpandLoginOutput,
  terminalLoginCommandForAdapter,
} from "../lib/loginFlowView";
import { openExternalLink } from "../lib/openRouter";
import { computeQuotaPace } from "../lib/quotaPace";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "./AgentAvatar";
import { AddAPIProviderForm, APIProviderWorkspace } from "./APIProviderWorkspace";
import { ProviderGlyph } from "./ProviderGlyph";
import { QuotaBar } from "./QuotaBar";
import { SettingsHeader } from "./SettingsHeader";
import "./AccountsSettingsTab.css";
import "./HarnessLoginModal.css";

interface AccountsSettingsTabProps {
  agents: Agent[];
  onOpenTrend?: (id: string) => void;
  initialProvider?: import("../lib/api").ProviderFocus;
  initialAdapter?: string;
  onOpenCLITools: (id: string) => void;
  onClose: () => void;
  onAccountsChanged?: () => void;
}

type AddTabMode = "oauth" | "token" | "import";
type AddEntityKind = "account" | "provider";
type RailSelection =
  | { kind: "adapter"; id: string }
  | { kind: "provider"; id: string };

function fmtResetShort(iso: string, compact: boolean): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return tr("即将重置", "Resets soon");
  const mins = Math.floor(diff / 60000);

  const hrs = Math.floor(mins / 60);
  const duration = mins < 60 ? mins + "m"
    : hrs < 48 ? hrs + "h " + mins % 60 + "m"
    : Math.floor(hrs / 24) + "d " + hrs % 24 + "h";
  return compact ? duration : tr(duration + " 后重置", "Resets in " + duration);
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
      return tr(`本机 ${label}`, `Local ${label}`);
    case "magpie":
      return tr("Magpie 导入", "Magpie import");
    case "setup-token":
      return "setup-token";
    case "api-key":
      return tr("API Key / 配置", "API Key / Config");
    case "oauth":
      return tr("猫咖保险库", "Clowder Vault");
    default:
      return tr("猫咖保险库", "Clowder Vault");
  }
}

function shortRailLabel(label: string): string {
  return label.replace(/\s*\(DSH\)$/, "");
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

function groupWindows(windows: AccountQuotaWindow[]) {
  const groups = new Map<string, AccountQuotaWindow[]>();
  for (const win of windows) {
    const key = win.group || win.name;
    const group = groups.get(key) ?? [];
    group.push(win);
    groups.set(key, group);
  }
  return groups;
}

function QuotaDetails({ windows, compact = false }: { windows: AccountQuotaWindow[]; compact?: boolean }) {
  const { L } = useI18n();
  const remaining = useQuotaDisplay();
  const groups = groupWindows(windows);
  return (
    <div className="acct-quota-list" data-cols={groups.size >= 2 ? "2" : "1"}>
      {Array.from(groups, ([key, items]) => (
        <div key={key} className="acct-q-group">
          {items[0].group && <div className="acct-q-group-label">{key}</div>}
          {items.map((w) => {
            const textOnly = w.display && w.usedPercent === 0;
            const tone = quotaTone(w.usedPercent);
            const pace = computeQuotaPace(w, remaining);
            const pct = (remaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")) + Math.round((remaining ? 100 - w.usedPercent : w.usedPercent) * 10) / 10 + "%";
            return (
              <div key={w.name} className="acct-q-win" title={pace?.tooltip}>
                <div className="acct-q-head">
                  <span className="acct-q-name">{w.name}</span>
                  {w.resetsAt && <span className="acct-q-reset" title={fmtResetShort(w.resetsAt, false)}>· {fmtResetShort(w.resetsAt, compact)}</span>}
                  <span className={`acct-q-pct${textOnly ? "" : ` is-${tone}`}`} title={textOnly ? undefined : pct}>
                    {textOnly ? w.display : pct}
                  </span>
                </div>
                {!textOnly && <QuotaBar fillPct={remaining ? 100 - w.usedPercent : w.usedPercent} tone={tone} pace={pace} haloColor="var(--card)" />}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}

function QuotaSummary({ windows }: { windows: AccountQuotaWindow[] }) {
  const { L } = useI18n();
  const remaining = useQuotaDisplay();
  const peaks = Array.from(groupWindows(windows), ([key, items]) => {
    const peak = items.reduce((a, b) => a.usedPercent >= b.usedPercent ? a : b);
    return [key, peak] as const;
  });
  return (
    <div className="acct-summary">
      {peaks.map(([key, w]) => (
        <span key={key} className="acct-mini" data-used={w.usedPercent > 0} title={key + " · " + w.name}>
          {key.replace(/ models$/i, "").replace("Claude and GPT", "Claude & GPT")}
          {w.display && !w.usedPercent ? w.display : (
            <>
              <QuotaBar fillPct={remaining ? 100 - w.usedPercent : w.usedPercent} tone={quotaTone(w.usedPercent)} pace={null} />
              <b>{remaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")}{Math.round((remaining ? 100 - w.usedPercent : w.usedPercent) * 10) / 10}%</b>
            </>
          )}
        </span>
      ))}
    </div>
  );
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
  const [managedAccId, setManagedAccId] = useState<string>("");
  const [aliasDraft, setAliasDraft] = useState("");
  const [busySwitchId, setBusySwitchId] = useState<string>("");
  const remaining = useQuotaDisplay();
  const [busyRefreshIds, setBusyRefreshIds] = useState<Set<string>>(() => new Set());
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
  const [addAdapterLocked, setAddAdapterLocked] = useState(false);
  const [addAdapter, setAddAdapter] = useState<string>("codex");
  const [addMode, setAddMode] = useState<AddTabMode>("oauth");
  const [addAlias, setAddAlias] = useState("");
  const [addMethod, setAddMethod] = useState<string>("");
  const [addToken, setAddToken] = useState("");
  const [addFlow, setAddFlow] = useState<LoginFlowSnapshot | null>(null);
  const [autoOpenState, setAutoOpenState] = useState<"idle" | "opened" | "failed">("idle");
  const [addErr, setAddErr] = useState("");
  const [addBusy, setAddBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<"" | "url" | "code" | "cmd">("");
  const [callbackInput, setCallbackInput] = useState("");
  const [lastAddOutput, setLastAddOutput] = useState("");
  const [showAddOutput, setShowAddOutput] = useState(false);
  const [addOutputStalled, setAddOutputStalled] = useState(false);

  const activeFlowIdRef = useRef("");
  const autoOpenedFlowKeyRef = useRef("");
  const userToggledAddOutputRef = useRef(false);

  const snapshotRequest = useRef(0);
  const latestSnap = useRef(cachedSnap);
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

  const pendingProvider = useRef(initialProvider);
  const [addPreset, setAddPreset] = useState<string>();
  const loadAccounts = useCallback(
    async (preferAdapter?: string, forceRefresh = false) => {
      try {
        const request = ++snapshotRequest.current;
        const data = await api.listAccounts(forceRefresh);
        if (request === snapshotRequest.current) applySnap(data);
        const focus = pendingProvider.current;
        pendingProvider.current = undefined;
        if (focus?.kind === "add") {
          setAddEntityKind("account");
          setAddOpen(true);
          return;
        }
        if (focus?.kind === "account") {
          const account = data.accounts.find(a => a.id === focus.id);
          if (account) setSelection({ kind: "adapter", id: account.adapter });
          return;
        }
        const provider = focus && (data.providers?.find((p) => p.id === focus.id)
          ?? data.providers?.find((p) => p.preset === focus.preset));
        if (provider) {
          setSelection({ kind: "provider", id: provider.id });
        } else {
          setSelection((prev) => resolveRailSelection(data, prev, preferAdapter));
          if (focus) {
            setAddPreset(focus.preset);
            setAddEntityKind("provider");
            setAddOpen(true);
          }
        }
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [applySnap],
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
  const [openQuotas, setOpenQuotas] = useState<Record<string, boolean>>({});
  const canFold = (a: AccountView) => !a.lapsed && !!a.quota?.windows?.length;
  const isOpen = (a: AccountView) => openQuotas[a.id] ?? a.active;
  const foldable = platformAccounts.filter(canFold);
  const allOpen = foldable.every(isOpen);
  const drawerRef = useRef<HTMLDialogElement>(null);
  const managedAcc = useMemo(
    () => platformAccounts.find((a) => a.id === managedAccId) ?? null,
    [platformAccounts, managedAccId],
  );
  const addCap = adapterMap.get(addAdapter) ?? addableAdapters[0];

  // Auto-expand unlogged section when there are zero logged-in CLIs yet.
  useEffect(() => {
    const dialog = drawerRef.current;
    const pane = dialog?.closest(".acct-main");
    if (!dialog || !pane) return;
    const align = () => {
      const { left, top, width, height } = pane.getBoundingClientRect();
      Object.assign(dialog.style, { left: left + "px", top: top + "px", width: width + "px", height: height + "px" });
    };
    align();
    const trigger = document.activeElement;
    dialog.showModal();
    const observer = new ResizeObserver(align);
    observer.observe(pane);
    window.addEventListener("resize", align);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", align);
      dialog.close();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    };
  }, [managedAcc?.id]);

  const isUnloggedExpanded = showUnlogged || loggedAdapters.length === 0;

  useEffect(() => {
    if (!managedAcc) {
      setAliasDraft("");
      return;
    }
    setAliasDraft(managedAcc.alias);
    setConfirmRemoveId("");
  }, [managedAcc?.id, managedAcc?.alias]);

  const focusId = useRef(initialProvider?.kind === "account" ? initialProvider.id : "");
  useEffect(() => {
    if (focusId.current && focusQuotaCard("account-" + focusId.current)) focusId.current = "";
  }, [platformAccounts]);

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
    return () => { snapshotRequest.current++; unsubscribe(); };
  }, [applySnap]);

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
    setManagedAccId("");
    setConfirmRemoveId("");
    setNotice("");
    setErrMsg("");
  };

  const handleSelectProvider = (id: string) => {
    setSelection({ kind: "provider", id });
    setManagedAccId("");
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
      setOpenQuotas({});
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
      showNotice(L(`备注已更新为「${res.account.alias}」`, `Label updated to "${res.account.alias}"`));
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
        res.account.inPool
          ? L(`「${acc.alias}」已加入可用池`, `"${acc.alias}" added to auto-switch pool`)
          : L(`「${acc.alias}」已移出自动切换池`, `"${acc.alias}" removed from auto-switch pool`),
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
          ? L(`${adapterLabel(adapter)} 已开启额度耗尽自动切换`, `Auto-switch on exhaustion enabled for ${adapterLabel(adapter)}`)
          : L(`${adapterLabel(adapter)} 已切回纯手动切号`, `Switched ${adapterLabel(adapter)} back to manual switching`),
      );
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    }
  };

  const handleRefreshOne = async (id: string) => {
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
  };

  const handleRefreshAll = async () => {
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
  };

  const handleDelete = async (acc: AccountView) => {
    setBusyRemoveId(acc.id);
    setErrMsg("");
    try {
      const res = await api.deleteAccount(acc.id);
      applySnap(res.snapshot);
      setConfirmRemoveId("");
      setManagedAccId((prev) => (prev === acc.id ? "" : prev));
      showNotice(L(`已从猫咖移除「${acc.alias}」`, `Removed "${acc.alias}" from Clowder`));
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
        const names = res.result.names?.join(L("、", ", ")) || L(`${res.result.imported} 个账号`, `${res.result.imported} account(s)`);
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
  };

  const handleImportMagpie = async () => {
    setAddBusy(true);
    setErrMsg("");
    setAddErr("");
    try {
      const res = await api.importMagpieAccounts();
      applySnap(res.snapshot);
      if (res.result.imported > 0) {
        showNotice(L(`已从 Magpie 导入 ${res.result.imported} 个账号`, `Imported ${res.result.imported} account(s) from Magpie`));
        if (res.snapshot.accounts.length > 0 && !currentAdapterId && !currentProvider) {
          setSelection({ kind: "adapter", id: res.snapshot.accounts[0].adapter });
        }
        onAccountsChanged?.();
        closeAddModal();
      } else {
        const msg = L("本机 Magpie 账号均已存在，无需重复导入", "All local Magpie accounts are already imported");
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
    setAutoOpenState("idle");
    autoOpenedFlowKeyRef.current = "";
    setAddErr("");
    setAddToken("");
    setCallbackInput("");
    setLastAddOutput("");
    setShowAddOutput(false);
    setAddOutputStalled(false);
    userToggledAddOutputRef.current = false;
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
    lockAdapter = false,
  ) => {
    const target =
      adapterId ||
      currentAdapterId ||
      loggedAdapters[0]?.id ||
      addableAdapters[0]?.id ||
      "codex";
    setAddAlias(presetAlias);
    setAddKeyTargetProvider(keyTargetProvider ?? null);
    setAddAdapterLocked(lockAdapter && !keyTargetProvider);
    setAddEntityKind(
      entityKind ?? (keyTargetProvider || selection.kind === "provider" ? "provider" : "account"),
    );
    selectAddAdapter(target, mode);
    setAddOpen(true);
  };

  const closeAddModal = useCallback(() => {
    setAddPreset(undefined);
    void cancelAddFlow();
    setAddOpen(false);
    setAddFlow(null);
    setAddKeyTargetProvider(null);
    setAddAdapterLocked(false);
    setAutoOpenState("idle");
    autoOpenedFlowKeyRef.current = "";
    setLastAddOutput("");
    setShowAddOutput(false);
    setAddOutputStalled(false);
    userToggledAddOutputRef.current = false;
  }, [cancelAddFlow]);

  useEffect(() => {
    if (!addOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeAddModal();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [addOpen, closeAddModal]);

  const installTarget = missingLoginCLI(addMode, addCap);
  const startIsolatedLogin = async (methodOverride?: string) => {
    if (!addCap?.installed) return;
    await cancelAddFlow();
    setAddErr("");
    setAddBusy(true);
    setAutoOpenState("idle");
    autoOpenedFlowKeyRef.current = "";
    setCallbackInput("");
    setLastAddOutput("");
    setShowAddOutput(false);
    setAddOutputStalled(false);
    userToggledAddOutputRef.current = false;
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
    const key = loginAutoOpenKey(addFlow, autoOpenedFlowKeyRef.current);
    if (!key) return;
    autoOpenedFlowKeyRef.current = key;
    let cancelled = false;
    void openExternalLink(addFlow.authUrl!, { silent: true }).then((ok) => {
      if (!cancelled) setAutoOpenState(ok ? "opened" : "failed");
    });
    return () => {
      cancelled = true;
    };
  }, [addOpen, addFlow]);

  const handleOpenAuthURL = async (url: string) => {
    const ok = await openExternalLink(url);
    if (ok) setAutoOpenState("opened");
  };

  useEffect(() => {
    if (!addOpen || !addFlow) return;
    if (addFlow.status !== "starting" && addFlow.status !== "waiting") {
      if (addFlow.status === "succeeded") {
        activeFlowIdRef.current = "";
        void loadAccounts(addAdapter, true).then(() => {
          showNotice(
            L(
              `已添加 ${adapterLabel(addAdapter)} 账号${addFlow.account ? `「${addFlow.account}」` : ""}`,
              `Added ${adapterLabel(addAdapter)} account${addFlow.account ? ` "${addFlow.account}"` : ""}`,
            ),
          );
          onAccountsChanged?.();
          closeAddModal();
        });
      } else {
        activeFlowIdRef.current = "";
        setLastAddOutput(addFlow.output?.trim() || "");
        if (addFlow.output?.trim() && !userToggledAddOutputRef.current) {
          setShowAddOutput(true);
        }
        setAddErr(
          addFlow.error ||
            L("授权登录未完成，请重新尝试", "Authorization did not complete. Please try again."),
        );
        setAddFlow(null);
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
      setAddErr(
        L(
          `请先输入 ${addCap?.tokenLabel || "凭证"} 内容`,
          `Please enter ${addCap?.tokenLabel || "credentials"}`,
        ),
      );
      return;
    }
    setAddBusy(true);
    setAddErr("");
    try {
      const res = await api.addTokenAccount(addAdapter, addToken.trim(), addAlias.trim());
      applySnap(res.snapshot);
      setSelection({ kind: "adapter", id: res.account.adapter });
      showNotice(
        L(
          `已添加 ${adapterLabel(addAdapter)} 账号「${res.account.alias}」`,
          `Added ${adapterLabel(addAdapter)} account "${res.account.alias}"`,
        ),
      );
      onAccountsChanged?.();
      closeAddModal();
    } catch (e) {
      setAddErr(e instanceof Error ? e.message : String(e));
    } finally {
      setAddBusy(false);
    }
  };

  const needsAddStallWatch = Boolean(
    addOpen &&
      addFlow &&
      (addFlow.status === "starting" || addFlow.status === "waiting") &&
      addFlow.output?.trim() &&
      !addFlow.authUrl &&
      !addFlow.userCode &&
      !addFlow.browserLaunched,
  );

  useEffect(() => {
    if (!needsAddStallWatch) {
      setAddOutputStalled(false);
      return;
    }
    const timer = window.setTimeout(() => setAddOutputStalled(true), LOGIN_OUTPUT_STALL_MS);
    return () => window.clearTimeout(timer);
  }, [needsAddStallWatch, addFlow?.flowId]);

  useEffect(() => {
    if (
      addFlow &&
      !userToggledAddOutputRef.current &&
      shouldAutoExpandLoginOutput(addFlow, addOutputStalled)
    ) {
      setShowAddOutput(true);
    }
  }, [addFlow, addOutputStalled]);

  const handleCopy = async (text: string, key: "url" | "code" | "cmd") => {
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
          {syncedCount > 0 && <span className="acct-cli-cnt">{L(`${syncedCount}端`, `${syncedCount}`)}</span>}
          <span className={`acct-dot ${dotCls}`} />
        </span>
      </button>
    );
  };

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
              disabled={addBusy}
              onClick={() => void handleImportMagpie()}
              title={L("从本机 ~/.config/magpie/logins.json 导入所有受支持 CLI 账号", "Import all supported CLI accounts from ~/.config/magpie/logins.json")}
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
              disabled={busyRefreshAll || (accounts.length === 0 && providers.length === 0)}
              onClick={() => void handleRefreshAll()}
              title={L("并发刷新所有账号额度与 API 服务商余额", "Refresh all account quotas and API provider balances")}
            >
              <RefreshCw size={12} className={busyRefreshAll ? "is-spinning" : ""} />
              <span>{L("全部刷新", "Refresh all")}</span>
            </button>
          </>
        }
      />

      <div className="acct-split">
        {/* Left CLI index rail — dynamically derived from runtime.BuiltinSpecs() */}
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
                {isUnloggedExpanded &&
                  unloggedAdapters.map((adp) => renderRailRow(adp, true))}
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
              <button
                type="button"
                className="acct-cli-row is-dim"
                onClick={() => openAddModal(undefined, undefined, "", "provider")}
              >
                <Plus size={14} />
                <span className="acct-cli-name">{L("添加服务商密钥", "Add provider key")}</span>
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
              <span>{L("添加账号或密钥", "Add account or key")}</span>
            </button>
          </div>
        </aside>

        {/* Right Workspace — either API Provider or Native Account CLI */}
        <div className={currentProvider ? "acct-main" : "acct-main acct-platform"}>
          {loading ? (
            <div className="acct-empty">{L("正在读取本机账号...", "Loading local accounts...")}</div>
          ) : currentProvider ? (
            <APIProviderWorkspace
              onOpenCLITools={onOpenCLITools}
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
              <div className="acct-empty-title">{L("暂无受支持的 CLI", "No supported CLIs")}</div>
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
                          ? L(`共 ${platformAccounts.length} 个账号`, `${platformAccounts.length} account(s)`)
                          : L("未配置账号", "No accounts configured")}
                      </div>
                    </div>
                  </div>
                  {foldable.length > 0 && (
                    <button type="button" className="acct-fold-all"
                      onClick={() => setOpenQuotas(Object.fromEntries(foldable.map(a => [a.id, !allOpen])))}>
                      {allOpen ? L("全部收起", "Collapse all") : L("全部展开", "Expand all")}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => openAddModal(currentCap.id, undefined, "", "account", null, true)}
                  >
                    <Plus size={12} />
                    <span>{L("添加账号", "Add account")}</span>
                  </button>
                </div>

                {platformAccounts.length > 0 && (
                  <div className="acct-plat-policy">
                    <div className="acct-plat-policy-left">
                      <span
                        className="acct-plat-policy-lbl"
                        title={L("未独立绑定账号的成员将自动跟随本机当前账号", "Members without a dedicated account follow the active local account")}
                      >
                        {L("跟随当前", "Following active")}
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
                        <span className="acct-muted-val">{L("均已独立绑号", "All bound individually")}</span>
                      )}
                    </div>

                    {currentCap.supportsAutoSwitch ? (
                      <div className="acct-plat-policy-right">
                        <span
                          className="acct-plat-policy-lbl"
                          title={L("开启后，当前账号窗口耗尽时，猫咖自动切换至可用池中下一个有余量的账号", "When enabled, automatically switches to the next available account in the pool when quota runs out")}
                        >
                          {L("耗尽自动切", "Auto-switch")}
                        </span>
                        <button
                          type="button"
                          role="switch"
                          aria-label={L(`${currentCap.label} 耗尽自动切换`, `${currentCap.label} auto-switch on exhaustion`)}
                          aria-checked={Boolean(snap?.autoSwitch?.[currentCap.id])}
                          className={`acct-toggle sm${snap?.autoSwitch?.[currentCap.id] ? " is-on" : ""}`}
                          onClick={() => void handleToggleAutoSwitch(currentCap.id)}
                        />
                      </div>
                    ) : (
                      <span className="acct-muted-val">{L("手动切号", "Manual switch")}</span>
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
                      ? L(`${currentCap.label} 暂未在猫咖启用`, `${currentCap.label} is not enabled in Clowder`)
                      : L(`${currentCap.label} 尚未登录`, `${currentCap.label} is not signed in`)}
                  </div>
                  <div className="acct-empty-desc">
                    {(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0
                      ? L(
                          "检测到本机已有登录凭据（此前已从猫咖移除），可随时一键重新导入，或添加其他账号。",
                          "Local credentials were detected (previously removed from Clowder). Re-import them in one click or add another account.",
                        )
                      : L(
                          "添加账号后，猫咖将记住凭据，支持多号额度比对与单持有者原子切号。",
                          "Add accounts to store credentials, compare quotas, and switch accounts atomically.",
                        )}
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
                        <span>{L("重新导入本机账号", "Re-import local account")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className={(snap?.dismissedLive?.[currentCap.id] ?? 0) > 0 ? "btn" : "btn primary"}
                      onClick={() => openAddModal(currentCap.id, undefined, "", "account", null, true)}
                    >
                      <Plus size={13} />
                      <span>{L(`添加 ${currentCap.label} 账号`, `Add ${currentCap.label} account`)}</span>
                    </button>
                    {snap?.magpieAvailable && (
                      <button
                        type="button"
                        className="btn"
                        disabled={addBusy}
                        onClick={() => void handleImportMagpie()}
                      >
                        <Download size={13} />
                        <span>{L("从 Magpie 导入", "Import from Magpie")}</span>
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
                        {L(
                          `检测到 ${snap?.dismissedLive?.[currentCap.id]} 个已从猫咖移除的本机登录凭据`,
                          `Detected ${snap?.dismissedLive?.[currentCap.id]} local credential(s) previously removed from Clowder`,
                        )}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyRediscover}
                        onClick={() => void handleRediscoverLive(currentCap.id)}
                      >
                        {busyRediscover ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
                        <span>{L("重新导入", "Re-import")}</span>
                      </button>
                    </div>
                  )}

                  {platformAccounts.map((acc) => {
                    const expanded = managedAccId === acc.id;
                    const open = isOpen(acc);
                    const toggle = () => setOpenQuotas(prev => ({ ...prev, [acc.id]: !open }));
                    const boundAgents = boundAgentsByAccount.get(acc.id) ?? [];
                    const emailSub = acc.email || acc.user || "";
                    const showSubEmail = Boolean(emailSub && emailSub !== acc.alias);
                    const sourceText = `${fmtSourceLabel(acc, currentCap.label)}${
                      acc.until ? L(` · 到期 ${fmtDateShort(acc.until)}`, ` · Expires ${fmtDateShort(acc.until)}`) : ""
                    }`;

                    return (
                      <div key={acc.id} id={"account-" + acc.id} className="acct-card">
                        <div className="acct-card-main">
                          <div className="acct-card-top">
                            <div className="acct-card-who" onClick={canFold(acc) ? toggle : undefined}>
                              {canFold(acc) && (
                                <button type="button" className="acct-fold" aria-expanded={open}
                                  aria-label={acc.alias + L(" 额度", " quota")}>
                                  <ChevronDown size={14} />
                                </button>
                              )}
                              <span className={`acct-dot ${accountDotClass(acc)}`} />
                              <div className="acct-card-name-wrap">
                                <div className="acct-card-name-line">
                                  <span className="acct-card-name" title={acc.alias}>
                                    {acc.alias}
                                  </span>
                                  {acc.active ? (
                                    <span className="acct-chip is-blue">{L("当前", "Active")}</span>
                                  ) : acc.lapsed ? (
                                    <span className="acct-chip is-danger">{L("需重登", "Sign in")}</span>
                                  ) : null}
                                  {canFold(acc) && !open && currentCap.supportsAutoSwitch && !acc.inPool && (
                                    <span className="acct-chip is-no-auto">{L("不自动切", "Auto-switch off")}</span>
                                  )}
                                </div>
                                {(!canFold(acc) || open) && (acc.plan || showSubEmail) && (
                                  <div className="acct-card-meta-line">
                                    {acc.plan && (
                                      <span className="acct-chip is-neutral">{acc.plan}</span>
                                    )}
                                    {showSubEmail && (
                                      <span className="acct-card-email" title={emailSub}>
                                        {emailSub}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className="acct-card-actions">
                              {boundAgents.length > 0 && (
                                <span
                                  className="acct-bound-group"
                                  title={L(
                                    `独立绑定成员：${boundAgents.map((a) => a.displayName || a.name).join("、")}`,
                                    `Dedicated members: ${boundAgents.map((a) => a.displayName || a.name).join(", ")}`,
                                  )}
                                >
                                  <span className="acct-ava-stack">
                                    {boundAgents.map((ag) => (
                                      <span
                                        key={ag.id}
                                        className="acct-ava-item"
                                        title={L(`独立绑定：${ag.displayName || ag.name}`, `Dedicated: ${ag.displayName || ag.name}`)}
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
                                  className="btn primary btn-sm"
                                  onClick={() =>
                                    openAddModal(
                                      acc.adapter,
                                      acc.authKind === "setup_token" ||
                                        acc.authKind === "api_key"
                                        ? "token"
                                        : "oauth",
                                      acc.alias,
                                      "account",
                                      null,
                                      true,
                                    )
                                  }
                                >
                                  {L("重登", "Re-auth")}
                                </button>
                              ) : !acc.active ? (
                                <button
                                  type="button"
                                  className="btn primary btn-sm"
                                  disabled={busySwitchId !== ""}
                                  onClick={() => void handleSwitch(acc.id)}
                                >
                                  {busySwitchId === acc.id ? L("切换中...", "Switching...") : L("设为当前", "Set active")}
                                </button>
                              ) : null}

                              {!acc.lapsed && (
                                <button
                                  type="button"
                                  className="icon-btn acct-card-icon-btn"
                                  title={L("刷新此号状态", "Refresh account status")}
                                  disabled={busyRefreshAll || busyRefreshIds.has(acc.id)}
                                  onClick={() => void handleRefreshOne(acc.id)}
                                >
                                  <RefreshCw
                                    size={12}
                                    className={busyRefreshAll || busyRefreshIds.has(acc.id) ? "is-spinning" : ""}
                                  />
                                </button>
                              )}

                              <button
                                type="button"
                                className={`icon-btn acct-card-icon-btn${expanded ? " is-active" : ""}`}
                                title={L("备注、可用池与移除", "Label, auto-switch pool & remove")}
                                aria-expanded={expanded}
                                onClick={() => {
                                  setManagedAccId((prev) => (prev === acc.id ? "" : acc.id));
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
                                open ? <QuotaDetails windows={acc.quota.windows} compact /> : (
                                  <div onClick={toggle}><QuotaSummary windows={acc.quota.windows} /></div>
                                )
                              ) : acc.quota?.error ? (
                                <div className="acct-quota-hint is-err">{acc.quota.error}</div>
                              ) : busyRefreshAll || busyRefreshIds.has(acc.id) ? (
                                <div className="acct-quota-hint">{L("正在查询最新状态...", "Checking latest status...")}</div>
                              ) : (
                                <div className="acct-quota-hint">{currentCap.supportsQuota ? L("暂无缓存", "No cached quota") : sourceText}</div>
                              )}
                              {currentCap.supportsQuota && <div className="acct-quota-footer">
                                {acc.quota?.readAt && <span>{L("更新于 ", "Updated ")}{quotaTime(acc.quota.readAt)}</span>}
                                {busyRefreshAll || busyRefreshIds.has(acc.id) ? L("更新中…", "Updating…") : acc.quota?.error && <>
                                  {canFold(acc) && <span title={acc.quota.error}>{L("网络异常，保留旧值", "Refresh failed, showing previous values")}</span>}
                                  <button type="button" onClick={() => void handleRefreshOne(acc.id)}>{L("重试", "Retry")}</button>
                                </>}
                                {canFold(acc) && onOpenTrend && <button type="button" className="acct-trend-link" onClick={() => onOpenTrend(acc.id)}>{L("用量趋势", "Usage trend")}</button>}
                              </div>}
                            </>
                          )}
                        </div>

                        {expanded && (
                          <dialog ref={drawerRef} className="acct-drawer" aria-label={acc.alias}
                            onKeyDown={e => { if (e.key === "Escape") e.stopPropagation(); }}
                            onCancel={() => setManagedAccId("")}
                            onClick={e => { if (e.target === e.currentTarget) setManagedAccId(""); }}>
                          <div className="acct-drawer-panel">
                            <div className="acct-exp-row">
                              <strong className="acct-drawer-title" title={acc.alias}>{acc.alias}</strong>
                              <button type="button" className="icon-btn" aria-label={L("关闭", "Close")} onClick={() => setManagedAccId("")}><X size={16} /></button>
                            </div>
                            {errMsg && <div role="alert" className="acct-quota-hint is-err">{errMsg}</div>}
                            <div className="acct-exp-row">
                              <span className="acct-exp-label">{L("账号备注", "Account label")}</span>
                              <input
                                className="acct-alias-input"
                                aria-label={L("账号备注", "Account label")}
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
                                  title={L("取消勾选后，自动切换将跳过此账号（仍可手动设为当前）", "When off, auto-switch skips this account (you can still set it active manually)")}
                                >
                                  {L("参与自动切换可用池", "Include in auto-switch pool")}
                                </span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={acc.inPool}
                                  aria-label={L("参与自动切换可用池", "Include in auto-switch pool")}
                                  className={`acct-toggle sm${acc.inPool ? " is-on" : ""}`}
                                  onClick={() => void handleToggleInPool(acc)}
                                />
                              </div>
                            )}

                            <div className="acct-exp-row">
                              <span className="acct-exp-label">{L("凭据来源", "Source")}</span>
                              <span className="acct-muted-val">{sourceText}</span>
                            </div>

                            {canFold(acc) && acc.quota && <QuotaDetails windows={acc.quota.windows} />}
                            <div className="acct-exp-foot">
                              <span className="acct-exp-note">
                                {L("仅从猫咖保险库移除，不影响本机登录与远端订阅", "Removes from Clowder Vault only; does not affect local login or remote subscription")}
                              </span>
                              {confirmRemoveId === acc.id ? (
                                <div className="acct-remove-confirm">
                                  <span>{L("确认移除？", "Confirm remove?")}</span>
                                  <button
                                    type="button"
                                    className="btn danger-fill btn-sm"
                                    disabled={busyRemoveId === acc.id}
                                    onClick={() => void handleDelete(acc)}
                                  >
                                    {busyRemoveId === acc.id ? L("移除中…", "Removing…") : L("移除", "Remove")}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn ghost btn-sm"
                                    disabled={busyRemoveId === acc.id}
                                    onClick={() => setConfirmRemoveId("")}
                                  >
                                    {L("取消", "Cancel")}
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="btn danger-ghost btn-sm"
                                  onClick={() => setConfirmRemoveId(acc.id)}
                                >
                                  <Trash2 size={12} />
                                  <span>{L("移除", "Remove")}</span>
                                </button>
                              )}
                            </div>
                          </div>
                          </dialog>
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
          <div className="acct-submodal" role="dialog" aria-modal="true" aria-label={L("添加账号或密钥", "Add account or key")}>
            <div className="acct-submodal-head">
              <span className="acct-submodal-title">
                {addEntityKind === "provider" ? (
                  addKeyTargetProvider ? (
                    <>
                      <ProviderGlyph preset={addKeyTargetProvider.preset} size={16} />
                      <span>{L(`为「${addKeyTargetProvider.name}」添加 Key`, `Add key for "${addKeyTargetProvider.name}"`)}</span>
                    </>
                  ) : (
                    <span>{L("添加账号或密钥", "Add account or key")}</span>
                  )
                ) : (
                  <>
                    <HarnessGlyph adapter={addAdapter} size={16} />
                    <span>{L(`添加 ${addCap?.label || addAdapter} 账号`, `Add ${addCap?.label || addAdapter} account`)}</span>
                  </>
                )}
              </span>
              <button
                type="button"
                className="icon-btn"
                aria-label={L("关闭", "Close")}
                onClick={closeAddModal}
              >
                <X size={15} />
              </button>
            </div>

            <div className="acct-submodal-body">
              {!addKeyTargetProvider && !addAdapterLocked && (
                <div className="seg seg-full">
                  <button
                    type="button"
                    className={`seg-btn${addEntityKind === "account" ? " is-active" : ""}`}
                    onClick={() => {
                      setAddEntityKind("account");
                      setAddErr("");
                    }}
                  >
                    {L("平台账号 (OAuth)", "Platform Account (OAuth)")}
                  </button>
                  <button
                    type="button"
                    className={`seg-btn${addEntityKind === "provider" ? " is-active" : ""}`}
                    onClick={() => {
                      void cancelAddFlow();
                      setAddFlow(null);
                      setAddEntityKind("provider");
                      setAddErr("");
                    }}
                  >
                    {L("API 服务商 / 密钥", "API Provider / Key")}
                  </button>
                </div>
              )}

              {addEntityKind === "provider" ? (
                <>
                  {addErr && <div className="acct-submodal-err">{addErr}</div>}
                  <AddAPIProviderForm
                    onOpenCLITools={(id) => { closeAddModal(); onOpenCLITools(id); }}
                    initialPreset={addPreset}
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
              {!addAdapterLocked && (
                <div>
                  <div className="acct-field-label">{L("选择 CLI", "Choose CLI")}</div>
                  <div className="acct-cli-grid">
                    {addableAdapters.map((adp) => (
                      <button
                        key={adp.id}
                        type="button"
                        className={`acct-cli-chip${addAdapter === adp.id ? " is-active" : ""}${!adp.installed ? " is-uninstalled" : ""}`}
                        title={adp.installed ? adp.label : L(`${adp.label}（本机未检测到 CLI）`, `${adp.label} (CLI not detected locally)`)}
                        onClick={() => selectAddAdapter(adp.id)}
                      >
                        <HarnessGlyph adapter={adp.id} size={13} />
                        <span>{adp.label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Dynamic add-mode tabs for the selected CLI */}
              <div className="seg seg-full">
                {addCap?.canOAuthAdd && (
                  <button
                    type="button"
                    className={`seg-btn${addMode === "oauth" ? " is-active" : ""}`}
                    onClick={() => {
                      setAddMode("oauth");
                      setAddErr("");
                    }}
                  >
                    {L("官方登录", "Official Sign-In")}
                  </button>
                )}
                {addCap?.canTokenAdd && (
                  <button
                    type="button"
                    className={`seg-btn${addMode === "token" ? " is-active" : ""}`}
                    onClick={() => {
                      void cancelAddFlow();
                      setAddFlow(null);
                      setAddMode("token");
                      setAddErr("");
                    }}
                  >
                    {addCap.tokenLabel || L("令牌 / 配置", "Token / Config")}
                  </button>
                )}
                <button
                  type="button"
                  className={`seg-btn${addMode === "import" ? " is-active" : ""}`}
                  onClick={() => {
                    void cancelAddFlow();
                    setAddFlow(null);
                    setAddMode("import");
                    setAddErr("");
                  }}
                >
                  {L("Magpie 导入", "Magpie Import")}
                </button>
              </div>

              {addMode !== "import" && (
                <div>
                  <label className="acct-field-label" htmlFor="acct-new-alias">
                    {L("账号备注（可选，可随时修改）", "Account label (optional, editable anytime)")}
                  </label>
                  <input
                    id="acct-new-alias"
                    className="acct-text-input"
                    value={addAlias}
                    onChange={(e) => setAddAlias(e.target.value)}
                    placeholder={L("如：公司号、私人主号、备用 Pro", "e.g., Work, Personal, Backup Pro")}
                  />
                </div>
              )}

              {addMode === "oauth" && addCap?.canOAuthAdd && (
                <div className="acct-flow-box">
                  {!installTarget && (addCap.loginMethods?.length ?? 0) > 1 && !addFlow && (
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

                  {installTarget ? (
                    <div className="acct-flow-desc">
                      {L(`未检测到 ${addCap.label} CLI，安装后即可使用官方登录。`, `Install the ${addCap.label} CLI to use official sign-in.`)}
                    </div>
                  ) : !addFlow ? (
                    <div className="acct-flow-desc">
                      {L(
                        <>
                          将在系统浏览器完成 <code>{addCap.label}</code> 官方授权，完成后自动入库，
                          <strong>不影响当前正在使用的账号</strong>。
                        </>,
                        <>
                          Opens official <code>{addCap.label}</code> sign-in in your browser. Saved automatically while <strong>your active account stays intact</strong>.
                        </>,
                      )}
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
                            ? addFlow.browserLaunched || autoOpenState === "opened"
                              ? L(
                                  "已在系统浏览器打开授权页，完成后自动保存",
                                  "Opened sign-in in your browser; saved automatically once authorized",
                                )
                              : L(
                                  "请打开浏览器完成官方授权，完成后自动保存",
                                  "Open the sign-in page in your browser; saved automatically once authorized",
                                )
                            : addFlow.browserLaunched
                              ? L(
                                  `已在系统浏览器打开 ${addCap.label} 登录页，完成后自动保存`,
                                  `Opened ${addCap.label} sign-in in your browser; saved automatically once authorized`,
                                )
                              : addOutputStalled || hasInteractiveMenuCue(addFlow.output)
                                ? L(
                                    `已收到 ${addCap.label} 输出但未识别到授权链接，请查看下方日志确认状态`,
                                    `Received output from ${addCap.label} without a sign-in link. Check the output below.`,
                                  )
                                : L("正在启动官方 CLI 获取授权链接...", "Starting official CLI to get authorization link...")}
                        </span>
                      </div>

                      {addFlow.userCode && (
                        <div className="acct-code-row">
                          <span className="acct-user-code">{addFlow.userCode}</span>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleCopy(addFlow.userCode!, "code")}
                          >
                            {copiedKey === "code" ? <Check size={12} /> : <Copy size={12} />}
                            <span>{copiedKey === "code" ? L("已复制", "Copied") : L("复制设备码", "Copy device code")}</span>
                          </button>
                        </div>
                      )}

                      {addFlow.authUrl && (
                        <div className="acct-url-actions">
                          <button
                            type="button"
                            className="btn primary btn-sm"
                            onClick={() => void handleOpenAuthURL(addFlow.authUrl!)}
                          >
                            <ExternalLink size={12} />
                            <span>
                              {addFlow.browserLaunched || autoOpenState === "opened"
                                ? L("重新打开授权页", "Reopen sign-in page")
                                : L("打开授权页", "Open sign-in page")}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm"
                            title={L("复制链接到其他浏览器或无痕窗口", "Copy link for another browser or incognito window")}
                            onClick={() => void handleCopy(addFlow.authUrl!, "url")}
                          >
                            {copiedKey === "url" ? <Check size={12} /> : <Copy size={12} />}
                            <span>
                              {copiedKey === "url"
                                ? L("已复制", "Copied")
                                : L("复制链接", "Copy link")}
                            </span>
                          </button>
                        </div>
                      )}

                      {addFlow.acceptsInput && (
                        <div className="acct-cb-row">
                          <input
                            className="acct-text-input"
                            value={callbackInput}
                            onChange={(e) => setCallbackInput(e.target.value)}
                            placeholder={L("若需手动粘贴回调 URL 或授权码，贴在此处回车", "Paste callback URL or code here and press Enter")}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void handleSendCallback();
                            }}
                          />
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => void handleSendCallback()}
                          >
                            {L("提交", "Submit")}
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
                    {addCap.tokenHint || L(`粘贴 ${addCap.label} 凭证内容。`, `Paste ${addCap.label} credentials.`)}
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
                      placeholder={addCap.tokenPlaceholder || L("输入令牌或 API Key", "Enter token or API Key")}
                    />
                  )}
                </div>
              )}

              {addMode === "import" && (
                <div className="acct-flow-box">
                  <div className="acct-flow-desc">
                    {L(
                      <>
                        从本机 <code>~/.config/magpie/logins.json</code> 导入所有受支持 CLI 的账号；
                        已存在的同账号会自动跳过。
                      </>,
                      <>
                        Import accounts for all supported CLIs from <code>~/.config/magpie/logins.json</code>; existing accounts are skipped automatically.
                      </>,
                    )}
                    {snap?.magpieAvailable ? (
                      <div style={{ marginTop: 4 }}>
                        {L(
                          <>当前检测到 <strong>{snap.magpieImportCount}</strong> 个可导入的新账号。</>,
                          <>Found <strong>{snap.magpieImportCount}</strong> new account(s) ready to import.</>,
                        )}
                      </div>
                    ) : (
                      <div style={{ marginTop: 4 }}>{L("未检测到本机 Magpie 登录文件。", "No local Magpie login file detected.")}</div>
                    )}
                  </div>
                </div>
              )}

              {addErr && <div className="acct-submodal-err">{addErr}</div>}
              {addMode === "oauth" && addErr && !addFlow && (
                <div className="login-fallback-cmd">
                  <span className="login-fallback-label">{addAdapter === "devin" ? L("终端登录会替换当前生效账号", "Terminal sign-in replaces the active account") : L("终端登录命令", "Terminal command")}</span>
                  <div className="login-fallback-row">
                    <code className="login-fallback-code">{terminalLoginCommandForAdapter(addAdapter)}</code>
                    <button
                      type="button"
                      className="login-inline-btn"
                      onClick={() => void handleCopy(terminalLoginCommandForAdapter(addAdapter), "cmd")}
                    >
                      {copiedKey === "cmd" ? <Check size={12} /> : <Copy size={12} />}
                      <span>{copiedKey === "cmd" ? L("已复制", "Copied") : L("复制命令", "Copy")}</span>
                    </button>
                  </div>
                </div>
              )}
              {addMode === "oauth" && Boolean((addFlow?.output || lastAddOutput).trim()) && (
                <div className="login-log-wrap">
                  <button
                    type="button"
                    className="login-log-toggle"
                    onClick={() => {
                      userToggledAddOutputRef.current = true;
                      setShowAddOutput((v) => !v);
                    }}
                  >
                    {showAddOutput ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span>{L("查看 CLI 输出", "View CLI output")}</span>
                  </button>
                  {showAddOutput && (
                    <pre className="login-log-pre">{(addFlow?.output || lastAddOutput).trim()}</pre>
                  )}
                </div>
              )}
                </>
              )}
            </div>

            <div className="acct-submodal-foot">
              <button type="button" className="btn ghost" onClick={closeAddModal}>
                {L("取消", "Cancel")}
              </button>
              {addEntityKind === "provider" ? (
                <button
                  type="submit"
                  form="acct-add-provider-form"
                  className="btn primary"
                  disabled={addBusy}
                >
                  {addBusy
                    ? L("保存中...", "Saving...")
                    : addKeyTargetProvider
                      ? L("保存密钥", "Save key")
                      : L("保存并同步", "Save & sync")}
                </button>
              ) : (
                <>
                  {installTarget ? (
                    <button type="button" className="btn primary" onClick={() => onOpenCLITools(installTarget)}>
                      {L("前往 CLI 工具安装", "Install in CLI Tools")}
                    </button>
                  ) : addMode === "oauth" && !addFlow && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={addBusy}
                      onClick={() => void startIsolatedLogin()}
                    >
                      {addBusy
                        ? L("启动中...", "Starting...")
                        : addErr
                          ? L("重新尝试", "Try again")
                          : L("打开浏览器登录", "Open browser sign-in")}
                    </button>
                  )}
                  {addMode === "token" && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={addBusy}
                      onClick={() => void handleSaveTokenAccount()}
                    >
                      {addBusy ? L("保存中...", "Saving...") : L("保存账号", "Save account")}
                    </button>
                  )}
                  {addMode === "import" && (
                    <button
                      type="button"
                      className="btn primary"
                      disabled={addBusy || !snap?.magpieAvailable}
                      onClick={() => void handleImportMagpie()}
                    >
                      {addBusy ? L("导入中...", "Importing...") : L("确认导入", "Confirm import")}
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
