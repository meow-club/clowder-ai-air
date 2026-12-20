import { RefreshSpinner } from "./WorkingIndicator";
import { quotaTone, focusQuotaCard, quotaTime, toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Tag,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  subscribeGlobalEvents,
  usageRequestsCsvUrl,
  type Agent,
  type Locale,
  type UsageBucket,
  type UsageHeatmapDay,
  type UsageHeatmapResponse,
  type UsageLedgerResponse,
  type UsageLedgerRow,
  type UsageModelGroup,
  type UsageModelPrice,
  type UsageQuotaCard,
  type UsageQuotasResponse,
  type UsageSettings,
  type UsageSummaryResponse,
} from "../lib/api";
import { trendSeries, trendTicks, labelIndices, bucketTime, bucketTotal, type TrendMetric } from "../lib/usageTrend";
import { tr, useI18n } from "../lib/i18n";
import { computeQuotaPace, quotaNotStarted } from "../lib/quotaPace";
import { TOOLTIP_ANCHOR_GAP_PX, TOOLTIP_VIEWPORT_PAD_PX } from "../lib/tooltip";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { AVATAR_SIZE, AgentAvatar, HarnessGlyph } from "./AgentAvatar";
import { NumberField } from "./NumberField";
import { ProviderGlyph } from "./ProviderGlyph";
import { QuotaTrendChart } from "./QuotaTrendChart";
import { mergeQuotasPreservingHistory } from "../lib/quotaTrend";
import { QuotaBar, type QuotaBarTone } from "./QuotaBar";
import { SearchField } from "./SearchField";
import { SelectField } from "./SelectField";
import "./UsagePage.css";
import "./UsageQuotas.css";
import "./UsagePriceModal.css";

type UsageTab = "overview" | "requests" | "topics";
type PeriodPreset = "today" | "24h" | "7d" | "30d" | "all" | "custom";
type SortKey = "tokens" | "cost" | "calls" | "name";
type HeatMetric = "tokens" | "calls" | "cost";

type TrendStyle = "bars" | "line";
type SplitBy = "model" | "agent" | "project";

const SERIES_PALETTE = [
  "var(--blue)",
  "var(--green)",
  "var(--amber)",
  "#0ea5e9",
  "#e0608f",
  "#8b5cf6",
  "#64748b",
  "#94a3b8",
];

function browserTZ(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

function fmtNum(n: number): string {
  const v = Math.max(0, Math.round(n || 0));
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2).replace(/\.00$/, "")}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2).replace(/\.0+$/, "")}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(v >= 100_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  return String(v);
}

function fmtExact(n: number): string {
  return Math.round(n || 0).toLocaleString("en-US");
}

function fmtMoney(usd: number, currency: "USD" | "CNY", rate: number): string {
  const v = (usd || 0) * (currency === "CNY" ? rate || 7.25 : 1);
  const sym = currency === "CNY" ? "¥" : "$";
  if (v === 0) return `${sym}0.00`;
  if (v < 0.01) return `${sym}${v.toFixed(4)}`;
  if (v < 100) return `${sym}${v.toFixed(2)}`;
  return `${sym}${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtDuration(ms: number): string {
  if (!ms || ms <= 0) return "—";
  if (ms < 1000) return `${ms}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  if (m < 60) return `${m}m ${rem}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtResetCountdown(iso?: string, nowMs = Date.now(), locale?: Locale): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - nowMs;
  if (Number.isNaN(diff) || diff <= 0) return tr("即将重置", "Resets soon", locale);
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return tr(`${mins}m 后重置`, `Resets in ${mins}m`, locale);
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return tr(`${hrs}h ${mins % 60}m 后重置`, `Resets in ${hrs}h ${mins % 60}m`, locale);
  const days = Math.floor(hrs / 24);
  return tr(`${days}d ${hrs % 24}h 后重置`, `Resets in ${days}d ${hrs % 24}h`, locale);
}

function maskAccount(s?: string): string {
  if (!s) return "";
  const at = s.indexOf("@");
  if (at > 1) {
    return `${s.slice(0, 2)}***${s.slice(at)}`;
  }
  if (s.length <= 4) return "****";
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

function fmtTimeShort(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const da = String(d.getDate()).padStart(2, "0");
  return `${mo}/${da} ${hh}:${mm}`;
}

function QuotaProviderIcon({ provider, size = 18 }: { provider: string; size?: number }) {
  const key = (provider || "").trim().toLowerCase();
  switch (key) {
    case "opencode-go":
      return <HarnessGlyph adapter="opencode" size={size} />;
    case "agy":
    case "antigravity":
      return <HarnessGlyph adapter="antigravity" size={size} />;
    case "codex":
    case "claude":
    case "devin":
    case "grok":
    case "kimi":
    case "deepseek":
    case "gemini":
    case "pi":
    case "opencode":
      return <HarnessGlyph adapter={key} size={size} />;
    case "google-ai-ultra":
      return <HarnessGlyph adapter="gemini" size={size} />;
    case "zai":
    case "anthropic":
    case "openai":
    case "openrouter":
      return <ProviderGlyph preset={key} size={size} />;
    default:
      return <HarnessGlyph adapter={key} size={size} />;
  }
}

interface UsagePageProps {
  quotaTarget?: string;
  onQuotaLocated?: () => void;
  onOpenAccountSettings?: (target: import("../lib/api").ProviderFocus) => void;
  agents?: Agent[];
  onJumpToTopic: (topicId: string, msgId?: string) => void;
}

function summaryCacheKey(params: { period?: string; from?: string; to?: string; tz?: string }): string {
  return `${VIEW_CACHE_KEYS.usageSummaryPrefix}${params.period ?? ""}|${params.from ?? ""}|${params.to ?? ""}|${params.tz ?? ""}`;
}

function ledgerCacheKey(params: {
  period?: string;
  from?: string;
  to?: string;
  tz?: string;
  agentId?: string;
  model?: string;
  projectId?: string;
  status?: string;
  day?: string;
  q?: string;
  splitBy?: string;
  offset: number;
}): string {
  return `${VIEW_CACHE_KEYS.usageLedgerPrefix}${params.period ?? ""}|${params.from ?? ""}|${params.to ?? ""}|${params.tz ?? ""}|${params.agentId ?? ""}|${params.model ?? ""}|${params.projectId ?? ""}|${params.status ?? ""}|${params.day ?? ""}|${params.q ?? ""}|${params.splitBy ?? ""}|${params.offset}`;
}

function heatmapCacheKey(params: {
  tz?: string;
  agentId?: string;
  model?: string;
  projectId?: string;
  status?: string;
}): string {
  return `${VIEW_CACHE_KEYS.usageHeatmapPrefix}${params.tz ?? ""}|${params.agentId ?? ""}|${params.model ?? ""}|${params.projectId ?? ""}|${params.status ?? ""}`;
}

export function UsagePage({ quotaTarget, onQuotaLocated, agents: knownAgents = [], onJumpToTopic, onOpenAccountSettings }: UsagePageProps) {
  const { L } = useI18n();
  const agentById = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of knownAgents) {
      m.set(a.id, a);
    }
    return m;
  }, [knownAgents]);
  const [tab, setTab] = useState<UsageTab>("overview");
  const [period, setPeriod] = useState<PeriodPreset>("30d");
  const [customFrom, setCustomFrom] = useState(() => {
    const d = new Date();
    d.setDate(d.getDate() - 13);
    return d.toISOString().slice(0, 10);
  });
  const [customTo, setCustomTo] = useState(() => new Date().toISOString().slice(0, 10));

  const tz = useMemo(() => browserTZ(), []);
  const rangeParams = useMemo(() => {
    if (period === "custom") {
      return { from: customFrom, to: customTo, tz };
    }
    return { period, tz };
  }, [period, customFrom, customTo, tz]);
  const initialSummary = getCached<UsageSummaryResponse>(summaryCacheKey(rangeParams)) ?? null;
  const initialQuotas = getCached<UsageQuotasResponse>(VIEW_CACHE_KEYS.usageQuotas) ?? null;

  const [summary, setSummary] = useState<UsageSummaryResponse | null>(initialSummary);
  const [summaryLoading, setSummaryLoading] = useState(!initialSummary);
  const [quotas, setQuotas] = useState<UsageQuotasResponse | null>(initialQuotas);
  const quotaRequest = useRef(0);
  const lastQuotas = useRef(initialQuotas);
  const applyQuotas = useCallback((next: UsageQuotasResponse) => {
    const merged = mergeQuotasPreservingHistory(lastQuotas.current, next);
    lastQuotas.current = merged;
    setCached(VIEW_CACHE_KEYS.usageQuotas, merged);
    setQuotas(merged);
    setNowMs(Date.now());
  }, []);
  const [quotasInitialLoading, setQuotasInitialLoading] = useState(!initialQuotas);
  const [refreshingAllQuotas, setRefreshingAllQuotas] = useState(false);
  const [refreshingProviders, setRefreshingProviders] = useState<Record<string, boolean>>({});
  const quotaShowRemaining = useQuotaDisplay();
  useEffect(() => {
    if (!quotaTarget) return;
    if (tab !== "overview") setTab("overview");
    else if (focusQuotaCard("quota-" + quotaTarget)) onQuotaLocated?.();
  }, [tab, quotaTarget, quotas, onQuotaLocated]);
  const [maskAccounts, setMaskAccounts] = useState<boolean>(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const [settings, setSettings] = useState<UsageSettings>(
    () =>
      getCached<UsageSettings>(VIEW_CACHE_KEYS.usageSettings) ?? {
        currency: "USD",
        usdToCny: 7.25,
        customPrices: {},
      },
  );

  // Breakdown UI state
  const [sortBy, setSortBy] = useState<SortKey>("tokens");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [editingModel, setEditingModel] = useState<UsageModelGroup | null>(null);

  // Requests (Ledger) state
  const [ledger, setLedger] = useState<UsageLedgerResponse | null>(
    () =>
      getCached<UsageLedgerResponse>(
        ledgerCacheKey({ ...rangeParams, splitBy: "model", offset: 0 }),
      ) ?? null,
  );
  const [ledgerError, setLedgerError] = useState("");
  const ledgerRequest = useRef(0);
  const [ledgerLoading, setLedgerLoading] = useState(false);
  const [heatmap, setHeatmap] = useState<UsageHeatmapResponse | null>(
    () => getCached<UsageHeatmapResponse>(heatmapCacheKey({ tz })) ?? null,
  );
  const [heatMetric, setHeatMetric] = useState<HeatMetric>("tokens");
  const [trendMetric, setTrendMetric] = useState<TrendMetric>("tokens");
  const [trendStyle, setTrendStyle] = useState<TrendStyle>("bars");
  const [splitBy, setSplitBy] = useState<SplitBy>("model");
  const [filterAgent, setFilterAgent] = useState("");
  const [filterModel, setFilterModel] = useState("");
  const [filterProject, setFilterProject] = useState("");
  const [filterStatus, setFilterStatus] = useState("all");
  const [filterDay, setFilterDay] = useState("");
  const [filterQ, setFilterQ] = useState("");
  const [ledgerOffset, setLedgerOffset] = useState(0);
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);

  // Topics tab search & sort
  const [topicQ, setTopicQ] = useState("");
  const [topicSort, setTopicSort] = useState<"tokens" | "cost" | "calls">("tokens");

  const loadSettings = useCallback(async () => {
    try {
      const cfg = await fetchCached(VIEW_CACHE_KEYS.usageSettings, () => api.getUsageSettings());
      setSettings(cfg);
    } catch {
      // ignore
    }
  }, []);

  const loadSummary = useCallback(async () => {
    const cacheKey = summaryCacheKey(rangeParams);
    const hit = getCached<UsageSummaryResponse>(cacheKey);
    if (hit) {
      setSummary(hit);
    } else {
      setSummaryLoading(true);
    }
    try {
      const res = await fetchCached(cacheKey, () => api.getUsageSummary(rangeParams), {
        bucketPrefix: VIEW_CACHE_KEYS.usageSummaryPrefix,
        maxBucketEntries: 12,
      });
      setSummary(res);
    } finally {
      setSummaryLoading(false);
    }
  }, [rangeParams]);

  const loadQuotas = useCallback(async (refresh = false, provider = "", accountId = "") => {
    const cleanProv = provider.trim();
    const cleanAccId = accountId.trim();
    const refreshKey = cleanAccId || cleanProv;
    if (refresh) {
      if (refreshKey) {
        setRefreshingProviders((prev) => ({ ...prev, [refreshKey]: true }));
      } else {
        setRefreshingAllQuotas(true);
      }
    } else if (!getCached<UsageQuotasResponse>(VIEW_CACHE_KEYS.usageQuotas)) {
      setQuotasInitialLoading(true);
    }
    try {
      const request = ++quotaRequest.current;
      const res = refresh
        ? await api.refreshUsageQuotas({
            provider: cleanProv || undefined,
            accountId: cleanAccId || undefined,
            days: 30,
          })
        : await api.getUsageQuotas({ days: 30 });
      if (request === quotaRequest.current) applyQuotas(res);
    } finally {
      if (refresh) {
        if (refreshKey) {
          setRefreshingProviders((prev) => {
            if (!prev[refreshKey]) return prev;
            const next = { ...prev };
            delete next[refreshKey];
            return next;
          });
        } else {
          setRefreshingAllQuotas(false);
        }
      } else {
        setQuotasInitialLoading(false);
      }
    }
  }, [applyQuotas]);

  const loadLedger = useCallback(async () => {
    const query = {
      ...rangeParams,
      agentId: filterAgent || undefined,
      model: filterModel || undefined,
      projectId: filterProject || undefined,
      status: filterStatus !== "all" ? filterStatus : undefined,
      day: filterDay || undefined,
      q: filterQ.trim() || undefined,
      splitBy,
      offset: ledgerOffset,
    };
    const request = ++ledgerRequest.current;
    setLedgerError("");
    const cacheKey = ledgerCacheKey(query);
    const hit = getCached<UsageLedgerResponse>(cacheKey);
    if (hit) {
      setLedger(hit);
    } else {
      setLedgerLoading(true);
    }
    try {
      const res = await fetchCached(
        cacheKey,
        () =>
          api.getUsageRequests({
            ...query,
            limit: 50,
          }),
        {
          bucketPrefix: VIEW_CACHE_KEYS.usageLedgerPrefix,
          maxBucketEntries: 24,
        },
      );
      if (request === ledgerRequest.current) setLedger(res);
    } catch (error) {
      if (request !== ledgerRequest.current) return;
      setLedger(null);
      setLedgerError(String(error));
    } finally {
      if (request === ledgerRequest.current) setLedgerLoading(false);
    }
  }, [
    rangeParams,
    filterAgent,
    filterModel,
    filterProject,
    filterStatus,
    filterDay,
    filterQ,
    splitBy,
    ledgerOffset,
  ]);

  const loadHeatmap = useCallback(async () => {
    const query = {
      tz,
      agentId: filterAgent || undefined,
      model: filterModel || undefined,
      projectId: filterProject || undefined,
      status: filterStatus !== "all" ? filterStatus : undefined,
    };
    const cacheKey = heatmapCacheKey(query);
    const hit = getCached<UsageHeatmapResponse>(cacheKey);
    if (hit) {
      setHeatmap(hit);
    }
    try {
      const res = await fetchCached(cacheKey, () => api.getUsageHeatmap(query), {
        bucketPrefix: VIEW_CACHE_KEYS.usageHeatmapPrefix,
        maxBucketEntries: 12,
      });
      setHeatmap(res);
    } catch {
      // ignore
    }
  }, [tz, filterAgent, filterModel, filterProject, filterStatus]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    void loadQuotas(false);
  }, [loadQuotas]);

  useEffect(() => {
    return subscribeGlobalEvents({
      onUsageQuotasUpdated: next => { quotaRequest.current++; applyQuotas(next); },
    });
  }, [applyQuotas]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (tab === "requests") {
      void loadLedger();
    }
  }, [tab, loadLedger]);

  useEffect(() => {
    if (tab === "requests") {
      void loadHeatmap();
    }
  }, [tab, loadHeatmap]);

  const currency = settings.currency;
  const usdToCny = settings.usdToCny || 7.25;

  const toggleCurrency = async () => {
    const next: UsageSettings = {
      ...settings,
      currency: currency === "USD" ? "CNY" : "USD",
    };
    setSettings(next);
    setCached(VIEW_CACHE_KEYS.usageSettings, next);
    const saved = await api.saveUsageSettings(next);
    setCached(VIEW_CACHE_KEYS.usageSettings, saved);
    setSettings(saved);
    void loadSummary();
  };

  const handleSaveModelPrice = async (model: string, price: UsageModelPrice | null) => {
    const nextPrices = { ...(settings.customPrices ?? {}) };
    const key = model.toLowerCase().trim();
    if (price === null) {
      delete nextPrices[key];
    } else {
      nextPrices[key] = price;
    }
    const saved = await api.saveUsageSettings({
      ...settings,
      customPrices: nextPrices,
    });
    setCached(VIEW_CACHE_KEYS.usageSettings, saved);
    setSettings(saved);
    setEditingModel(null);
    await loadSummary();
    if (tab === "requests") {
      await loadLedger();
      await loadHeatmap();
    }
  };

  const handleDrillDay = (dateKey: string) => {
    // Only daily buckets (YYYY-MM-DD) drill down to a day filter
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      setFilterDay(dateKey);
      setLedgerOffset(0);
      setTab("requests");
    }
  };

  const handleRefreshAll = () => {
    void loadSummary();
    void loadQuotas(true);
    if (tab === "requests") {
      void loadLedger();
      void loadHeatmap();
    }
  };

  const activeTotals = tab === "requests" && ledger ? ledger.totals : summary?.totals;
  const heroCost = activeTotals ? fmtMoney(activeTotals.costUsd, currency, usdToCny) : "—";

  return (
    <div className="usage-page">
      {/* Top Bar */}
      <header className="usage-topbar">
        <div className="usage-segs" role="tablist" aria-label={L("用量视图", "Usage views")}>
          {(
            [
              ["overview", L("概览", "Overview")],
              ["requests", L("明细", "Requests")],
              ["topics", L("话题", "Topics")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              className={`usage-seg${tab === id ? " is-active" : ""}`}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="usage-segs" role="group" aria-label={L("时间范围", "Date range")}>
          {(
            [
              ["today", L("今天", "Today")],
              ["24h", "24h"],
              ["7d", L("7 天", "7d")],
              ["30d", L("30 天", "30d")],
              ["all", L("全部", "All")],
              ["custom", L("自定义", "Custom")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className={`usage-seg${period === id ? " is-active" : ""}`}
              onClick={() => {
                setPeriod(id);
                setFilterDay("");
                setLedgerOffset(0);
              }}
            >
              {label}
            </button>
          ))}
        </div>

        {period === "custom" && (
          <div className="usage-range-custom">
            <input
              type="date"
              className="usage-date-input"
              value={customFrom}
              onChange={(e) => setCustomFrom(e.target.value)}
              aria-label={L("开始日期", "Start date")}
            />
            <span>→</span>
            <input
              type="date"
              className="usage-date-input"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              aria-label={L("结束日期", "End date")}
            />
          </div>
        )}

        <div className="usage-spacer" />

        <div className="usage-topbar-right">
          <button
            type="button"
            className="usage-pill-btn"
            onClick={() => void toggleCurrency()}
            title={L("切换显示币种（USD / CNY）", "Switch currency (USD / CNY)")}
          >
            {currency === "USD" ? "$ USD" : "¥ CNY"}
          </button>

          <button
            type="button"
            className="usage-pill-btn"
            onClick={handleRefreshAll}
            disabled={summaryLoading || refreshingAllQuotas}
            title={L("刷新用量与本机额度", "Refresh usage and local quotas")}
          >
            <RefreshSpinner active={summaryLoading || refreshingAllQuotas} size={12.5} />
            <span>{L("刷新", "Refresh")}</span>
          </button>

          <div className="usage-cost-hero" title={L("按官方标价及自定义单价估算", "Estimated from list and custom token prices")}>
            <span className="usage-cost-val">≈ {heroCost}</span>
            <span className="usage-cost-note">{L("标价", "Est.")}</span>
          </div>
        </div>
      </header>

      {/* Main Scroll Area */}
      <div className="usage-scroll">
        <div className="usage-container">
          {tab === "overview" && (
            <OverviewTab
              onOpenAccountSettings={onOpenAccountSettings}
              agentById={agentById}
              summary={summary}
              loading={summaryLoading}
              quotas={quotas}
              quotasLoading={quotasInitialLoading}
              refreshingAllQuotas={refreshingAllQuotas}
              refreshingProviders={refreshingProviders}
              nowMs={nowMs}
              quotaShowRemaining={quotaShowRemaining}
              onToggleQuotaMode={toggleQuotaDisplay}
              maskAccounts={maskAccounts}
              onToggleMask={() => setMaskAccounts((v) => !v)}
              onRefreshQuota={(prov, accId) => void loadQuotas(true, prov, accId)}
              currency={currency}
              usdToCny={usdToCny}
              sortBy={sortBy}
              onChangeSort={setSortBy}
              collapsed={collapsed}
              onToggleCollapse={(k) => setCollapsed((p) => ({ ...p, [k]: !p[k] }))}
              onEditModelPrice={setEditingModel}
              onDrillDay={handleDrillDay}
              onDrillAgent={(agentId) => {
                setFilterAgent(agentId);
                setLedgerOffset(0);
                setTab("requests");
              }}
              onDrillModel={(model) => {
                setFilterModel(model);
                setLedgerOffset(0);
                setTab("requests");
              }}
              onDrillProject={(projectId) => {
                setFilterProject(projectId);
                setLedgerOffset(0);
                setTab("requests");
              }}
            />
          )}

          {tab === "requests" && (
            <RequestsTab
              ledgerError={ledgerError}
              onRetry={loadLedger}
              agentById={agentById}
              ledger={ledger}
              loading={ledgerLoading}
              heatmap={heatmap}
              heatMetric={heatMetric}
              onChangeHeatMetric={setHeatMetric}
              trendMetric={trendMetric}
              onChangeTrendMetric={setTrendMetric}
              trendStyle={trendStyle}
              onChangeTrendStyle={setTrendStyle}
              splitBy={splitBy}
              onChangeSplitBy={setSplitBy}
              filterAgent={filterAgent}
              onChangeAgent={(v) => {
                setFilterAgent(v);
                setLedgerOffset(0);
              }}
              filterModel={filterModel}
              onChangeModel={(v) => {
                setFilterModel(v);
                setLedgerOffset(0);
              }}
              filterProject={filterProject}
              onChangeProject={(v) => {
                setFilterProject(v);
                setLedgerOffset(0);
              }}
              filterStatus={filterStatus}
              onChangeStatus={(v) => {
                setFilterStatus(v);
                setLedgerOffset(0);
              }}
              filterDay={filterDay}
              onChangeDay={(v) => {
                setFilterDay(v);
                setLedgerOffset(0);
              }}
              filterQ={filterQ}
              onChangeQ={(v) => {
                setFilterQ(v);
                setLedgerOffset(0);
              }}
              offset={ledgerOffset}
              onChangeOffset={setLedgerOffset}
              expandedRowId={expandedRowId}
              onToggleExpand={(id) => setExpandedRowId((cur) => (cur === id ? null : id))}
              csvUrl={usageRequestsCsvUrl({
                ...rangeParams,
                agentId: filterAgent || undefined,
                model: filterModel || undefined,
                projectId: filterProject || undefined,
                status: filterStatus !== "all" ? filterStatus : undefined,
                day: filterDay || undefined,
                q: filterQ.trim() || undefined,
              })}
              currency={currency}
              usdToCny={usdToCny}
              onJumpToTopic={onJumpToTopic}
            />
          )}

          {tab === "topics" && (
            <TopicsTab
              agentById={agentById}
              summary={summary}
              loading={summaryLoading}
              currency={currency}
              usdToCny={usdToCny}
              query={topicQ}
              onChangeQuery={setTopicQ}
              sortKey={topicSort}
              onChangeSort={setTopicSort}
              onJumpToTopic={onJumpToTopic}
            />
          )}
        </div>
      </div>

      {editingModel && (
        <ModelPriceModal
          model={editingModel}
          onClose={() => setEditingModel(null)}
          onSave={(price) => void handleSaveModelPrice(editingModel.model, price)}
        />
      )}
    </div>
  );
}

/* ==================== TAB 1: OVERVIEW ==================== */

interface OverviewTabProps {
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
  agentById: Map<string, Agent>;
  summary: UsageSummaryResponse | null;
  loading: boolean;
  quotas: UsageQuotasResponse | null;
  quotasLoading: boolean;
  refreshingAllQuotas: boolean;
  refreshingProviders: Record<string, boolean>;
  nowMs: number;
  quotaShowRemaining: boolean;
  onToggleQuotaMode: () => void;
  maskAccounts: boolean;
  onToggleMask: () => void;
  onRefreshQuota: (provider: string, accountId?: string) => void;
  currency: "USD" | "CNY";
  usdToCny: number;
  sortBy: SortKey;
  onChangeSort: (s: SortKey) => void;
  collapsed: Record<string, boolean>;
  onToggleCollapse: (key: string) => void;
  onEditModelPrice: (m: UsageModelGroup) => void;
  onDrillDay: (dateKey: string) => void;
  onDrillAgent: (agentId: string) => void;
  onDrillModel: (model: string) => void;
  onDrillProject: (projectId: string) => void;
}

function OverviewTab({
  onOpenAccountSettings,
  agentById,
  summary,
  loading,
  quotas,
  quotasLoading,
  refreshingAllQuotas,
  refreshingProviders,
  nowMs,
  quotaShowRemaining,
  onToggleQuotaMode,
  maskAccounts,
  onToggleMask,
  onRefreshQuota,
  currency,
  usdToCny,
  sortBy,
  onChangeSort,
  collapsed,
  onToggleCollapse,
  onEditModelPrice,
  onDrillDay,
  onDrillAgent,
  onDrillModel,
  onDrillProject,
}: OverviewTabProps) {
  const { L } = useI18n();
  const totals = summary?.totals;

  const sortGroups = <T extends { totals: { totalTokens: number; costUsd: number; calls: number } }>(
    list: T[],
    nameOf: (x: T) => string,
  ): T[] => {
    const copy = [...list];
    copy.sort((a, b) => {
      if (sortBy === "cost") return b.totals.costUsd - a.totals.costUsd;
      if (sortBy === "calls") return b.totals.calls - a.totals.calls;
      if (sortBy === "name") return nameOf(a).localeCompare(nameOf(b));
      return b.totals.totalTokens - a.totals.totalTokens;
    });
    return copy;
  };

  const agents = useMemo(
    () => sortGroups(summary?.byAgent ?? [], (a) => a.name),
    [summary?.byAgent, sortBy],
  );
  const models = useMemo(
    () => sortGroups(summary?.byModel ?? [], (m) => m.model),
    [summary?.byModel, sortBy],
  );
  const projects = useMemo(
    () => sortGroups(summary?.byProject ?? [], (p) => p.name),
    [summary?.byProject, sortBy],
  );

  const cards = quotas?.cards ?? [];
  const providerCardCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const c of cards) {
      counts.set(c.provider, (counts.get(c.provider) ?? 0) + 1);
    }
    return counts;
  }, [cards]);

  return (
    <>
      {/* Local Subscription Quotas (B part) */}
      {(cards.length > 0 || quotasLoading || onOpenAccountSettings) && (
        <section className="usage-quota-section">
          <div className="usage-sec-head" style={{ marginBottom: 10 }}>
            <span className="usage-sec-title" style={{ cursor: "default" }}>
              {L("本机订阅额度", "Local Quotas")}
              <span className="usage-sec-count">{cards.length}</span>
              <span
                className="usage-quota-legend"
                title={L(
                  "圆点滑块位置代表当前时间下按匀速消耗的预期比例",
                  "Dot marker shows expected linear pace at the current time",
                )}
              >
                {L("圆点为匀速预期", "Dot = linear pace")}
              </span>
              {quotas?.refreshing && cards.length > 0 && (
                <span
                  className="usage-quota-legend"
                  title={L("正在后台静默拉取最新订阅额度", "Refreshing latest quotas in the background")}
                >
                  {L("· 后台更新中…", "· Updating…")}
                </span>
              )}
            </span>
            <div className="usage-sec-actions">
              <button
                type="button"
                className="usage-pill-btn"
                onClick={onToggleQuotaMode}
                title={L("切换显示剩余比例或已用比例", "Toggle between remaining and used percentage")}
              >
                {quotaShowRemaining ? L("显示剩余", "Remaining") : L("显示已用", "Used")}
              </button>
              <button
                type="button"
                className={`usage-pill-btn${maskAccounts ? " is-active" : ""}`}
                onClick={onToggleMask}
                title={L("截图前隐藏账号邮箱", "Mask account emails before sharing screenshots")}
              >
                {maskAccounts ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
                <span>{maskAccounts ? L("已打码", "Masked") : L("隐藏账号", "Mask accounts")}</span>
              </button>
            </div>
          </div>

          {onOpenAccountSettings && !quotasLoading && !quotas?.refreshing && !providerCardCounts.has("opencode-go") && (
            <button type="button" className="usage-pill-btn" style={{ marginBottom: 10 }}
              onClick={() => onOpenAccountSettings({ kind: "provider", preset: "opencode-go" })}>
              <QuotaProviderIcon provider="opencode-go" size={14} />
              {L("添加 OpenCode Go", "Add OpenCode Go")}
            </button>
          )}
          {!cards.length && !quotasLoading && onOpenAccountSettings && (
            <button type="button" className="usage-pill-btn" onClick={() => onOpenAccountSettings({ kind: "add" })}>
              {L("去设置页添加账号", "Add an account in Settings")}
            </button>
          )}
          <div className="usage-quotas-grid">
            {cards.length === 0 && quotasLoading ? (
              <div className="usage-quota-card" style={{ color: "var(--ink-3)", fontSize: "0.89286rem" }}>
                {L(
                  "正在读取本机各 CLI 订阅额度…",
                  "Loading local CLI subscription quotas…",
                )}
              </div>
            ) : (
              cards.map((card) => {
                const refreshKey = card.accountId || card.provider;
                const multiForProvider = (providerCardCounts.get(card.provider) ?? 0) > 1;
                return (
                  <QuotaCardView
                    key={card.accountId || `${card.provider}-${card.account ?? ""}`}
                    card={card}
                    onOpenAccountSettings={onOpenAccountSettings}
                    nowMs={nowMs}
                    showRemaining={quotaShowRemaining}
                    maskAccountName={maskAccounts}
                    showActiveBadge={multiForProvider && card.active === true}
                    bgRefreshing={Boolean(quotas?.refreshing)}
                    refreshing={
                      refreshingAllQuotas ||
                      Boolean(refreshingProviders[refreshKey]) ||
                      Boolean(refreshingProviders[card.provider])
                    }
                    onRefresh={() => onRefreshQuota(card.provider, card.accountId)}
                  />
                );
              })
            )}
          </div>
        </section>
      )}

      {/* 4-column Magpie KPI strip */}
      <section className="usage-kpi-strip" aria-label={L("核心用量指标", "Key usage metrics")}>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{totals ? fmtNum(totals.totalTokens) : loading ? "…" : "0"}</div>
          <div className="usage-kpi-label">{L("TOKEN", "TOKENS")}</div>
          <div className="usage-kpi-sub">
            {L(
              `输入 ${fmtNum(totals?.inputTokens ?? 0)} · 输出 ${fmtNum(totals?.outputTokens ?? 0)}`,
              `In ${fmtNum(totals?.inputTokens ?? 0)} · Out ${fmtNum(totals?.outputTokens ?? 0)}`,
            )}
          </div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{totals ? fmtNum(totals.cacheReadTokens) : "0"}</div>
          <div className="usage-kpi-label">{L("缓存读取", "CACHE READ")}</div>
          <div className="usage-kpi-sub">
            {L(
              `命中率 ${Math.round((totals?.cacheHitRate ?? 0) * 100)}%`,
              `Hit rate ${Math.round((totals?.cacheHitRate ?? 0) * 100)}%`,
            )}
            {(totals?.cacheWriteTokens ?? 0) > 0
              ? L(` · 写入 ${fmtNum(totals?.cacheWriteTokens ?? 0)}`, ` · Write ${fmtNum(totals?.cacheWriteTokens ?? 0)}`)
              : ""}
          </div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">
            {totals && totals.reasoningTokens > 0
              ? fmtNum(totals.reasoningTokens)
              : totals && totals.medianTps > 0
                ? `${totals.medianTps} t/s`
                : "—"}
          </div>
          <div className="usage-kpi-label">
            {totals && totals.reasoningTokens > 0
              ? L("推理 TOKEN", "REASONING")
              : L("输出速度", "SPEED")}
          </div>
          <div className="usage-kpi-sub">
            {totals && totals.medianTps > 0
              ? L(
                  `中位 ${totals.medianTps} tok/s · 首字 ${fmtDuration(totals.medianTtftMs)}`,
                  `Median ${totals.medianTps} tok/s · TTFT ${fmtDuration(totals.medianTtftMs)}`,
                )
              : L(
                  `累计耗时 ${fmtDuration(totals?.durationMs ?? 0)}`,
                  `Total time ${fmtDuration(totals?.durationMs ?? 0)}`,
                )}
          </div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{totals ? fmtExact(totals.calls) : "0"}</div>
          <div className="usage-kpi-label">{L("次调用", "CALLS")}</div>
          <div className="usage-kpi-sub">
            {L(`${summary?.activeTopics ?? 0} 个话题`, `${summary?.activeTopics ?? 0} topics`)}
            {(totals?.errors ?? 0) > 0
              ? L(` · ${totals?.errors} 次异常`, ` · ${totals?.errors} errors`)
              : ""}
          </div>
        </div>
      </section>

      {/* Main Bar Chart */}
      <OverviewBarChart
        buckets={summary?.buckets ?? []}
        hourly={summary?.hourly ?? false}
        currency={currency}
        usdToCny={usdToCny}
        onSelectBucket={onDrillDay}
      />

      {/* Unpriced models hint */}
      {summary && summary.unpricedModels.length > 0 && (
        <div className="usage-sec-head" style={{ fontSize: "0.85714rem", color: "var(--amber)" }}>
          <span>
            {L(
              `${summary.unpricedModels.length} 个模型暂无官方标价（${summary.unpricedModels.slice(0, 3).join("、")}${summary.unpricedModels.length > 3 ? "…" : ""}），可在下方模型清单点击单价标签自定义价格。`,
              `${summary.unpricedModels.length} models have no list price (${summary.unpricedModels.slice(0, 3).join(", ")}${summary.unpricedModels.length > 3 ? "…" : ""}). Click a price tag below to set custom rates.`,
            )}
          </span>
        </div>
      )}

      {/* Breakdown sort bar + collapsible sections */}
      {totals && totals.calls === 0 && !loading ? (
        <div className="usage-empty">
          {L(
            "当前时间范围内还没有猫咖对话调用记录，试试切换到「全部」或先和成员聊几句。",
            "No usage records in this range yet. Try switching to “All” or start a chat first.",
          )}
        </div>
      ) : (
        <>
          {/* Agents Breakdown */}
          <section>
            <div className="usage-sec-head" style={{ marginBottom: 8 }}>
              <button
                type="button"
                className="usage-sec-title"
                onClick={() => onToggleCollapse("agents")}
              >
                {collapsed.agents ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <span>{L("成员", "Members")}</span>
                <span className="usage-sec-count">{agents.length}</span>
              </button>
              <div className="usage-sec-actions">
                <div className="usage-segs">
                  {(
                    [
                      ["tokens", L("Token", "Tokens")],
                      ["cost", L("花费", "Cost")],
                      ["calls", L("调用", "Calls")],
                      ["name", L("名称", "Name")],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      className={`usage-seg${sortBy === k ? " is-active" : ""}`}
                      onClick={() => onChangeSort(k)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            {!collapsed.agents && (
              <div className="usage-list">
                {agents.map((ag) => {
                  const share =
                    totals && totals.totalTokens > 0
                      ? ag.totals.totalTokens / totals.totalTokens
                      : totals && totals.calls > 0
                        ? ag.totals.calls / totals.calls
                        : 0;
                  return (
                    <div
                      key={ag.agentId}
                      className="usage-list-row is-clickable"
                      onClick={() => onDrillAgent(ag.agentId)}
                      title={L("点击查看该成员的调用明细", "View request details for this member")}
                    >
                      <div className="usage-row-who">
                        <AgentAvatar
                          agent={
                            agentById.get(ag.agentId) ?? {
                              name: ag.name,
                              displayName: ag.name,
                              adapter: ag.adapter ?? "",
                              color: ag.color ?? "",
                              avatar: "",
                            }
                          }
                          size={AVATAR_SIZE.control}
                        />
                        <div className="usage-row-text">
                          <span className="usage-row-name">{ag.name}</span>
                          <span className="usage-row-sub">
                            {ag.adapter || "cli"} · {L("缓存命中", "Cache hit")}{" "}
                            {Math.round(ag.totals.cacheHitRate * 100)}%
                            {ag.totals.medianTps > 0 ? ` · ${ag.totals.medianTps} tok/s` : ""}
                          </span>
                        </div>
                      </div>
                      <div className="usage-row-bar-box">
                        <div className="usage-row-track">
                          <div
                            className="usage-row-fill"
                            style={{
                              width: `${Math.max(2, Math.round(share * 100))}%`,
                              background: ag.color || "var(--blue)",
                            }}
                          />
                        </div>
                        <span className="usage-row-share">{Math.round(share * 100)}%</span>
                      </div>
                      <div className="usage-row-metrics">
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">{fmtNum(ag.totals.totalTokens)}</span>
                          <span className="usage-row-metric-sub">
                            {L(`${ag.totals.calls} 次`, `${ag.totals.calls} calls`)}
                          </span>
                        </div>
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">
                            {fmtMoney(ag.totals.costUsd, currency, usdToCny)}
                          </span>
                          <span className="usage-row-metric-sub">
                            {L(`出 ${fmtNum(ag.totals.outputTokens)}`, `Out ${fmtNum(ag.totals.outputTokens)}`)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Models Breakdown */}
          <section>
            <div className="usage-sec-head" style={{ marginBottom: 8 }}>
              <button
                type="button"
                className="usage-sec-title"
                onClick={() => onToggleCollapse("models")}
              >
                {collapsed.models ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                <span>{L("模型", "Models")}</span>
                <span className="usage-sec-count">{models.length}</span>
              </button>
            </div>
            {!collapsed.models && (
              <div className="usage-list">
                {models.map((m) => {
                  const share =
                    totals && totals.totalTokens > 0
                      ? m.totals.totalTokens / totals.totalTokens
                      : totals && totals.calls > 0
                        ? m.totals.calls / totals.calls
                        : 0;
                  const priceLabel =
                    m.priceSource === "custom"
                      ? L("自定义价", "Custom")
                      : m.priceSource === "unpriced"
                        ? L("设单价", "Set price")
                        : m.price
                          ? `$${m.price.input}/$${m.price.output}`
                          : L("单价", "Price");
                  return (
                    <div
                      key={m.model || "__unknown__"}
                      className="usage-list-row is-clickable"
                      onClick={() => onDrillModel(m.model || "__unknown__")}
                      title={L("点击查看该模型的调用明细", "View request details for this model")}
                    >
                      <div className="usage-row-who">
                        <div className="usage-row-text">
                          <span className="usage-row-name">
                            {m.displayName || m.model || L("未记录模型", "Unknown model")}
                          </span>
                          <span className="usage-row-sub">
                            {m.model && m.displayName && m.displayName !== m.model ? `${m.model} · ` : ""}
                            {m.model
                              ? m.adapter || "model"
                              : L("早期历史记录未存模型名", "Legacy record without model name")}{" "}
                            · {L("缓存命中", "Cache hit")} {Math.round(m.totals.cacheHitRate * 100)}%
                          </span>
                        </div>
                      </div>
                      <div className="usage-row-bar-box">
                        <div className="usage-row-track">
                          <div
                            className="usage-row-fill"
                            style={{ width: `${Math.max(2, Math.round(share * 100))}%` }}
                          />
                        </div>
                        <span className="usage-row-share">{Math.round(share * 100)}%</span>
                      </div>
                      <div className="usage-row-metrics">
                        {m.model && (
                          <button
                            type="button"
                            className={`usage-price-btn${
                              m.priceSource === "custom"
                                ? " is-custom"
                                : m.priceSource === "unpriced"
                                  ? " is-unpriced"
                                  : ""
                            }`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onEditModelPrice(m);
                            }}
                            title={L(
                              "自定义该模型的每百万 Token 单价（USD）",
                              "Set custom USD / 1M token pricing for this model",
                            )}
                          >
                            <Tag size={11} />
                            <span>{priceLabel}</span>
                          </button>
                        )}
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">{fmtNum(m.totals.totalTokens)}</span>
                          <span className="usage-row-metric-sub">
                            {L(`${m.totals.calls} 次`, `${m.totals.calls} calls`)}
                          </span>
                        </div>
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">
                            {fmtMoney(m.totals.costUsd, currency, usdToCny)}
                          </span>
                          <span className="usage-row-metric-sub">
                            {L(`出 ${fmtNum(m.totals.outputTokens)}`, `Out ${fmtNum(m.totals.outputTokens)}`)}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Projects Breakdown */}
          {projects.length > 0 && (
            <section>
              <div className="usage-sec-head" style={{ marginBottom: 8 }}>
                <button
                  type="button"
                  className="usage-sec-title"
                  onClick={() => onToggleCollapse("projects")}
                >
                  {collapsed.projects ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                  <span>{L("项目", "Projects")}</span>
                  <span className="usage-sec-count">{projects.length}</span>
                </button>
              </div>
              {!collapsed.projects && (
                <div className="usage-list">
                  {projects.map((p) => {
                    const share =
                      totals && totals.totalTokens > 0
                        ? p.totals.totalTokens / totals.totalTokens
                        : totals && totals.calls > 0
                          ? p.totals.calls / totals.calls
                          : 0;
                    return (
                      <div
                        key={p.projectId}
                        className="usage-list-row is-clickable"
                        onClick={() => onDrillProject(p.projectId)}
                        title={L("点击查看该项目的调用明细", "View request details for this project")}
                      >
                        <div className="usage-row-who">
                          <div className="usage-row-text">
                            <span className="usage-row-name">{p.name}</span>
                            <span className="usage-row-sub">
                              {L(
                                `缓存命中 ${Math.round(p.totals.cacheHitRate * 100)}% · 工具调用 ${p.totals.toolCalls} 次`,
                                `Cache hit ${Math.round(p.totals.cacheHitRate * 100)}% · ${p.totals.toolCalls} tool calls`,
                              )}
                            </span>
                          </div>
                        </div>
                        <div className="usage-row-bar-box">
                          <div className="usage-row-track">
                            <div
                              className="usage-row-fill"
                              style={{
                                width: `${Math.max(2, Math.round(share * 100))}%`,
                                background: "var(--green)",
                              }}
                            />
                          </div>
                          <span className="usage-row-share">{Math.round(share * 100)}%</span>
                        </div>
                        <div className="usage-row-metrics">
                          <div className="usage-row-metric">
                            <span className="usage-row-metric-main">{fmtNum(p.totals.totalTokens)}</span>
                            <span className="usage-row-metric-sub">
                              {L(`${p.totals.calls} 次`, `${p.totals.calls} calls`)}
                            </span>
                          </div>
                          <div className="usage-row-metric">
                            <span className="usage-row-metric-main">
                              {fmtMoney(p.totals.costUsd, currency, usdToCny)}
                            </span>
                            <span className="usage-row-metric-sub">
                              {L(`出 ${fmtNum(p.totals.outputTokens)}`, `Out ${fmtNum(p.totals.outputTokens)}`)}
                            </span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}
        </>
      )}
    </>
  );
}

/* ==================== QUOTA CARD ==================== */

function QuotaCardView({
  onOpenAccountSettings,
  card,
  nowMs,
  showRemaining,
  maskAccountName,
  showActiveBadge,
  bgRefreshing,
  refreshing,
  onRefresh,
}: {
  onOpenAccountSettings?: UsagePageProps["onOpenAccountSettings"];
  card: UsageQuotaCard;
  nowMs: number;
  showRemaining: boolean;
  maskAccountName: boolean;
  showActiveBadge: boolean;
  bgRefreshing: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const { L, resolvedLocale } = useI18n();
  // Group windows by optional group label (e.g. Antigravity's Gemini Models / Claude and GPT models)
  const grouped = useMemo(() => {
    const out: { group: string; windows: UsageQuotaCard["windows"] }[] = [];
    for (const w of card.windows ?? []) {
      const g = w.group ?? "";
      const last = out[out.length - 1];
      if (last && last.group === g) {
        last.windows.push(w);
      } else {
        out.push({ group: g, windows: [w] });
      }
    }
    return out;
  }, [card.windows]);

  const hasAnyPace = useMemo(
    () => (card.windows ?? []).some((w) => !w.display && computeQuotaPace(w, showRemaining, nowMs) !== null),
    [card.windows, showRemaining, nowMs],
  );

  const accountDisplay = useMemo(() => {
    const acct = card.account ? (maskAccountName ? maskAccount(card.account) : card.account) : "";
    const alias = card.alias ? (maskAccountName ? maskAccount(card.alias) : card.alias) : "";
    if (alias && acct && alias !== acct) return `${alias} · ${acct}`;
    return alias || acct;
  }, [card.account, card.alias, maskAccountName]);

  return (
    <div className="usage-quota-card" id={card.accountId ? "quota-" + card.accountId : undefined}>
      <div className="usage-quota-top">
        <div className="usage-quota-brand">
          <span className="usage-quota-brand-icon">
            <QuotaProviderIcon provider={card.provider} size={18} />
          </span>
          <div className="usage-quota-meta">
            <div className="usage-quota-name-row">
              <span className="usage-quota-name">{card.name}</span>
              {card.plan && <span className="usage-quota-plan">{card.plan}</span>}
              {showActiveBadge && (
                <span className="usage-quota-active-pill">{L("当前", "Active")}</span>
              )}
            </div>
            {accountDisplay && (
              <span className="usage-quota-acct" title={maskAccountName ? undefined : accountDisplay}>
                {accountDisplay}
              </span>
            )}
          </div>
        </div>
        <div className="usage-quota-right">
        {card.accountId && onOpenAccountSettings && (
          <button type="button" className="usage-pill-btn" onClick={() => onOpenAccountSettings({ kind: "account", id: card.accountId! })}>
            {L("管理", "Manage")}
          </button>
        )}
        {card.provider === "opencode-go" && onOpenAccountSettings && (
          <button type="button" className="usage-pill-btn" onClick={() => onOpenAccountSettings({ kind: "provider", preset: card.provider })}>
            {L("管理密钥", "Manage keys")}
          </button>
        )}
          {card.balance && <span className="usage-quota-balance">{card.balance}</span>}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 26, height: 26 }}
            title={L("立即刷新该账号额度", "Refresh this account quota")}
            onClick={onRefresh}
            disabled={refreshing}
          >
            <RefreshSpinner active={refreshing} size={12.5} />
          </button>
        </div>
      </div>

      {card.error && <div className="usage-quota-err quota-error-actions">
        <span title={card.error}>{grouped.length && !card.lapsed ? L("网络异常，保留旧值", "Refresh failed, showing previous values") : card.error}</span>
        {card.accountId && onOpenAccountSettings && card.lapsed ?
          <button type="button" onClick={() => onOpenAccountSettings({ kind: "account", id: card.accountId! })}>{L("去重登", "Sign in")}</button> :
          <button type="button" disabled={refreshing} onClick={onRefresh}>{L("重试", "Retry")}</button>}
      </div>}

      {grouped.length === 0 && !card.error && !card.balance && (
        <div className="usage-quota-pending">
          {refreshing || bgRefreshing
            ? L("正在拉取该账号额度…", "Loading quota for this account…")
            : L("暂无缓存额度，点击右上角刷新", "No cached quota yet — click refresh")}
        </div>
      )}

      {grouped.length > 0 && (
        <div className="usage-quota-windows">
          {grouped.map((sec) => (
            <div key={sec.group || "__root__"} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {sec.group && <div className="usage-quota-group-label">{sec.group}</div>}
              {sec.windows.map((w) => {
                const used = Math.min(100, Math.max(0, w.usedPercent || 0));
                const rem = Math.max(0, Math.round((100 - used) * 10) / 10);
                const pctShown = showRemaining ? rem : Math.round(used * 10) / 10;
                const fillPct = showRemaining ? rem : used;
                const tone: QuotaBarTone = quotaTone(used);
                const pace = computeQuotaPace(w, showRemaining, nowMs);
                return (
                  <div key={`${sec.group}-${w.name}`} className="usage-quota-win" title={pace?.tooltip}>
                    <div className="usage-quota-win-head">
                      <span className="usage-quota-win-name">{w.name}</span>
                      <span className="usage-quota-win-nums">
                        {quotaNotStarted(w, nowMs) ? (
                          <span className="usage-quota-reset">{L("尚未开始", "Not started")}</span>
                        ) : w.resetsAt && (
                          <span className="usage-quota-reset">
                            {fmtResetCountdown(w.resetsAt, nowMs, resolvedLocale)}
                          </span>
                        )}
                        <span className="usage-quota-pct">
                          {w.display ? w.display : (showRemaining ? L("剩余 ", "Remaining ") : L("已用 ", "Used ")) + `${pctShown}%`}
                        </span>
                      </span>
                    </div>
                    {!w.display && (
                      <QuotaBar
                        fillPct={fillPct}
                        tone={tone}
                        pace={pace}
                        reservePaceSlot={hasAnyPace}
                      />
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      <QuotaTrendChart card={card} nowMs={nowMs} showRemaining={showRemaining} />
      {card.readAt && (
        <div className="usage-quota-foot">
          <span>{L(`更新于 ${quotaTime(card.readAt)}`, `Updated ${quotaTime(card.readAt)}`)}</span>
          {(refreshing || bgRefreshing) && <span>{L("更新中…", "Updating…")}</span>}
          {card.until && (
            <span>{L(`有效至 ${card.until.slice(0, 10)}`, `Valid until ${card.until.slice(0, 10)}`)}</span>
          )}
        </div>
      )}
    </div>
  );
}

/* ==================== OVERVIEW BAR CHART ==================== */

function OverviewBarChart({
  buckets,
  hourly,
  currency,
  usdToCny,
  onSelectBucket,
}: {
  buckets: UsageBucket[];
  hourly: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onSelectBucket: (key: string) => void;
}) {
  const { L } = useI18n();
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const maxVal = useMemo(() => Math.max(1, ...buckets.map((b) => b.totalTokens)), [buckets]);

  const axisMarks = useMemo(() => {
    if (buckets.length === 0) return [];
    const step = Math.max(1, Math.floor((buckets.length - 1) / 5));
    const indices: number[] = [];
    for (let i = 0; i < buckets.length; i += step) indices.push(i);
    if (indices[indices.length - 1] !== buckets.length - 1) {
      indices.push(buckets.length - 1);
    }
    return indices.map((i) => buckets[i].label);
  }, [buckets]);

  const hovered = hoverIdx !== null ? buckets[hoverIdx] : null;
  const W = 1000;
  const H = 160;
  const n = Math.max(1, buckets.length);
  const slot = W / n;
  const barW = Math.max(3, Math.min(34, slot * 0.74));

  return (
    <section className="usage-card">
      <div className="usage-chart-wrap" onMouseLeave={() => setHoverIdx(null)}>
        <div className="usage-chart-header">
          <div>
            <span className="usage-chart-title">
              {hourly ? L("按小时消耗", "Hourly Usage") : L("每日消耗", "Daily Usage")}
            </span>
            <span className="usage-chart-sub">
              {L("淡色：输入与缓存 · 深色帽：输出", "Light: input & cache · Dark cap: output")}
              {!hourly ? L(" · 点击柱条下钻当天明细", " · Click a bar to filter that day") : ""}
            </span>
          </div>
          <span className="usage-chart-max">{L(`峰值 ${fmtNum(maxVal)}`, `Peak ${fmtNum(maxVal)}`)}</span>
        </div>

        <svg className="usage-bars-svg" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
          {buckets.map((b, i) => {
            const totalH = b.totalTokens > 0 ? Math.max(3, (b.totalTokens / maxVal) * (H - 8)) : 0;
            const outRatio = b.totalTokens > 0 ? b.outputTokens / b.totalTokens : 0;
            const capH = b.outputTokens > 0 ? Math.max(2.5, Math.min(totalH, totalH * outRatio)) : 0;
            const x = i * slot + (slot - barW) / 2;
            const y = H - totalH;
            return (
              <g
                key={b.key}
                className="usage-bar-hit"
                onMouseEnter={() => setHoverIdx(i)}
                onClick={() => onSelectBucket(b.key)}
              >
                <rect x={i * slot} y={0} width={slot} height={H} fill="transparent" />
                {totalH > 0 && (
                  <>
                    <rect
                      className="usage-bar-main"
                      x={x}
                      y={y}
                      width={barW}
                      height={totalH}
                      rx={2.5}
                    />
                    {capH > 0 && (
                      <rect
                        className="usage-bar-cap"
                        x={x}
                        y={y}
                        width={barW}
                        height={capH}
                        rx={2}
                      />
                    )}
                  </>
                )}
              </g>
            );
          })}
        </svg>

        <div className="usage-axis-labels">
          {axisMarks.map((lbl, idx) => (
            <span key={`${lbl}-${idx}`}>{lbl}</span>
          ))}
        </div>

        {hovered && hoverIdx !== null && (
          <div
            className="usage-tooltip"
            style={{
              top: 28,
              left: hoverIdx > buckets.length * 0.65 ? undefined : `${Math.min(72, (hoverIdx / n) * 100)}%`,
              right: hoverIdx > buckets.length * 0.65 ? `${Math.min(72, ((n - hoverIdx - 1) / n) * 100)}%` : undefined,
            }}
          >
            <div className="usage-tooltip-title">{hovered.key.replace("T", " ")}</div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">{L("总 Token", "Total Tokens")}</span>
              <span className="usage-tooltip-v">{fmtNum(hovered.totalTokens)}</span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">{L("输入 / 输出", "Input / Output")}</span>
              <span className="usage-tooltip-v">
                {fmtNum(hovered.inputTokens)} / {fmtNum(hovered.outputTokens)}
              </span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">{L("缓存读 / 写", "Cache Read / Write")}</span>
              <span className="usage-tooltip-v">
                {fmtNum(hovered.cacheReadTokens)} / {fmtNum(hovered.cacheWriteTokens)}
              </span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">{L("调用次数", "Calls")}</span>
              <span className="usage-tooltip-v">
                {L(`${hovered.calls} 次`, `${hovered.calls}`)}
              </span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">{L("估算花费", "Est. Cost")}</span>
              <span className="usage-tooltip-v">{fmtMoney(hovered.costUsd, currency, usdToCny)}</span>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/* ==================== TAB 2: REQUESTS (LEDGER + HEATMAP + SPEEDS) ==================== */

interface RequestsTabProps {
  ledgerError: string;
  onRetry: () => void;
  agentById: Map<string, Agent>;
  ledger: UsageLedgerResponse | null;
  loading: boolean;
  heatmap: UsageHeatmapResponse | null;
  heatMetric: HeatMetric;
  onChangeHeatMetric: (m: HeatMetric) => void;
  trendMetric: TrendMetric;
  onChangeTrendMetric: (m: TrendMetric) => void;
  trendStyle: TrendStyle;
  onChangeTrendStyle: (s: TrendStyle) => void;
  splitBy: SplitBy;
  onChangeSplitBy: (s: SplitBy) => void;
  filterAgent: string;
  onChangeAgent: (v: string) => void;
  filterModel: string;
  onChangeModel: (v: string) => void;
  filterProject: string;
  onChangeProject: (v: string) => void;
  filterStatus: string;
  onChangeStatus: (v: string) => void;
  filterDay: string;
  onChangeDay: (v: string) => void;
  filterQ: string;
  onChangeQ: (v: string) => void;
  offset: number;
  onChangeOffset: (o: number) => void;
  expandedRowId: string | null;
  onToggleExpand: (id: string) => void;
  csvUrl: string;
  currency: "USD" | "CNY";
  usdToCny: number;
  onJumpToTopic: (topicId: string, msgId?: string) => void;
}

function RequestsTab({
  ledgerError,
  onRetry,
  agentById,
  ledger,
  loading,
  heatmap,
  heatMetric,
  onChangeHeatMetric,
  trendMetric,
  onChangeTrendMetric,
  trendStyle,
  onChangeTrendStyle,
  splitBy,
  onChangeSplitBy,
  filterAgent,
  onChangeAgent,
  filterModel,
  onChangeModel,
  filterProject,
  onChangeProject,
  filterStatus,
  onChangeStatus,
  filterDay,
  onChangeDay,
  filterQ,
  onChangeQ,
  offset,
  onChangeOffset,
  expandedRowId,
  onToggleExpand,
  csvUrl,
  currency,
  usdToCny,
  onJumpToTopic,
}: RequestsTabProps) {
  const { L } = useI18n();
  const rows = ledger?.rows ?? [];
  const totalRows = ledger?.totalRows ?? 0;
  const limit = ledger?.limit ?? 50;

  return (
    <>
      {/* Filter Toolbar */}
      <div className="usage-filters">
        <SelectField
          variant="filter"
          defaultValue=""
          ariaLabel={L("按成员筛选", "Filter by member")}
          value={filterAgent}
          options={[
            { value: "", label: L("全部成员", "All Members") },
            ...(ledger?.agents ?? []).map((a) => ({
              value: a.id,
              label: a.label,
              count: a.count,
            })),
          ]}
          onChange={onChangeAgent}
        />

        <SelectField
          variant="filter"
          defaultValue=""
          ariaLabel={L("按模型筛选", "Filter by model")}
          value={filterModel}
          options={[
            { value: "", label: L("全部模型", "All Models") },
            ...(ledger?.models ?? []).map((m) => ({
              value: m.id,
              label: m.label,
              count: m.count,
            })),
          ]}
          onChange={onChangeModel}
        />

        <SelectField
          variant="filter"
          defaultValue=""
          ariaLabel={L("按项目筛选", "Filter by project")}
          value={filterProject}
          options={[
            { value: "", label: L("全部项目", "All Projects") },
            ...(ledger?.projects ?? []).map((p) => ({
              value: p.id,
              label: p.label,
              count: p.count,
            })),
          ]}
          onChange={onChangeProject}
        />

        <div className="usage-segs">
          {(
            [
              ["all", L("全部", "All")],
              ["ok", L("成功", "OK")],
              ["error", L("异常", "Errors")],
            ] as const
          ).map(([id, lbl]) => (
            <button
              key={id}
              type="button"
              className={`usage-seg${filterStatus === id ? " is-active" : ""}`}
              onClick={() => onChangeStatus(id)}
            >
              {lbl}
            </button>
          ))}
        </div>

        {filterDay && (
          <span className="usage-day-chip">
            <span>{L(`仅看 ${filterDay}`, `Day: ${filterDay}`)}</span>
            <button
              type="button"
              onClick={() => onChangeDay("")}
              title={L("清除日期筛选", "Clear date filter")}
            >
              <X size={12} />
            </button>
          </span>
        )}

        <div className="usage-spacer" />

        <SearchField
          variant="card"
          size="sm"
          className="usage-search"
          placeholder={L("搜索话题、模型、成员…", "Search topics, models, members…")}
          value={filterQ}
          onChange={onChangeQ}
        />

        <a className="usage-pill-btn" href={csvUrl} download style={{ textDecoration: "none" }}>
          <Download size={12.5} />
          <span>{L("导出 CSV", "Export CSV")}</span>
        </a>
      </div>

      {/* 53-week Heatmap */}
      {heatmap && (
        <HeatmapSection
          heatmap={heatmap}
          metric={heatMetric}
          onChangeMetric={onChangeHeatMetric}
          selectedDay={filterDay}
          onSelectDay={(d) => onChangeDay(d === filterDay ? "" : d)}
          currency={currency}
          usdToCny={usdToCny}
        />
      )}

      {/* Split Trend + Ranked Legend */}
      {ledger && ledger.buckets.length > 0 && ledger.series.length > 0 && (
        <SplitTrendSection
          agentById={agentById}
          ledger={ledger}
          metric={trendMetric}
          onChangeMetric={onChangeTrendMetric}
          style={trendStyle}
          onChangeStyle={onChangeTrendStyle}
          splitBy={splitBy}
          onChangeSplitBy={onChangeSplitBy}
          currency={currency}
          usdToCny={usdToCny}
        />
      )}

      {/* Model Speed Leaderboard */}
      {ledger && ledger.speeds.length > 0 && (
        <section className="usage-card" style={{ padding: 0, overflow: "hidden" }}>
          <div style={{ padding: "12px 16px", borderBottom: "1px solid var(--hairline)" }}>
            <span className="usage-chart-title">{L("模型速度排行", "Model Speed")}</span>
            <span className="usage-chart-sub">
              {L("输出 ≥ 20 tokens 的成功回合中位数", "Median across completed turns with ≥ 20 output tokens")}
            </span>
          </div>
          <table className="usage-table">
            <thead>
              <tr>
                <th>{L("模型", "Model")}</th>
                <th className="is-num">{L("输出速度", "Speed")}</th>
                <th className="is-num">{L("首字延迟 (TTFT)", "TTFT")}</th>
                <th className="is-num">{L("平均输出", "Avg Out")}</th>
                <th className="is-num">{L("样本", "Samples")}</th>
              </tr>
            </thead>
            <tbody>
              {ledger.speeds.map((sp) => (
                <tr key={sp.model}>
                  <td>
                    <span style={{ fontWeight: 550, color: "var(--ink-strong)" }}>
                      {sp.displayName || sp.model}
                    </span>
                    {sp.adapter && (
                      <span style={{ marginLeft: 6, fontSize: "0.78571rem", color: "var(--ink-3)" }}>
                        {sp.adapter}
                      </span>
                    )}
                  </td>
                  <td className="is-num" style={{ fontWeight: 600, color: "var(--ink-strong)" }}>
                    {sp.medianTps} tok/s
                  </td>
                  <td className="is-num">{fmtDuration(sp.medianTtftMs)}</td>
                  <td className="is-num">{fmtNum(sp.avgOutput)}</td>
                  <td className="is-num">{sp.samples}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {/* Request Ledger Table */}
      <section>
        {!ledgerError && (
          <div className="usage-pager" style={{ marginBottom: 6 }}>
            <span>
              {L("共 ", "Total ")}
              <strong>{fmtExact(totalRows)}</strong>
              {L(" 条调用", " calls")}
              {ledger
                ? L(
                    ` · 总 Token ${fmtNum(ledger.totals.totalTokens)} · 估算 ${fmtMoney(ledger.totals.costUsd, currency, usdToCny)}`,
                    ` · ${fmtNum(ledger.totals.totalTokens)} tokens · Est. ${fmtMoney(ledger.totals.costUsd, currency, usdToCny)}`,
                  )
                : ""}
            </span>
            {loading && <span>{L("加载中…", "Loading…")}</span>}
          </div>
        )}

        {ledgerError ? (
          <div role="alert" className="usage-empty" style={{ overflowWrap: "anywhere" }}>
            {L("调用明细加载失败", "Failed to load requests")} · {ledgerError}{" "}
            <button type="button" className="usage-pill-btn" onClick={onRetry}>{L("重试", "Retry")}</button>
          </div>
        ) : loading && !ledger ? null : rows.length === 0 ? (
          <div className="usage-empty">{L("没有符合筛选条件的调用记录", "No matching request records")}</div>
        ) : (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>{L("时间", "Time")}</th>
                  <th>{L("话题", "Topic")}</th>
                  <th>{L("成员", "Member")}</th>
                  <th>{L("模型", "Model")}</th>
                  <th className="is-num">{L("输入 / 缓存", "In / Cache")}</th>
                  <th className="is-num">{L("输出", "Out")}</th>
                  <th className="is-num">{L("耗时 / 速度", "Time / Speed")}</th>
                  <th className="is-num">{L("花费", "Cost")}</th>
                  <th>{L("状态", "Status")}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const isOpen = expandedRowId === r.messageId;
                  return (
                    <LedgerTableRow
                      key={r.messageId}
                      row={r}
                      agent={agentById.get(r.agentId)}
                      isOpen={isOpen}
                      currency={currency}
                      usdToCny={usdToCny}
                      onToggle={() => onToggleExpand(r.messageId)}
                      onJump={() => onJumpToTopic(r.topicId, r.messageId)}
                    />
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {totalRows > limit && (
          <div className="usage-pager" style={{ marginTop: 10 }}>
            <span>
              {L(
                `第 ${offset + 1} – ${Math.min(totalRows, offset + rows.length)} 条，共 ${totalRows} 条`,
                `Showing ${offset + 1}–${Math.min(totalRows, offset + rows.length)} of ${totalRows}`,
              )}
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="usage-pill-btn"
                disabled={offset <= 0}
                onClick={() => onChangeOffset(Math.max(0, offset - limit))}
              >
                {L("上一页", "Previous")}
              </button>
              <button
                type="button"
                className="usage-pill-btn"
                disabled={offset + limit >= totalRows}
                onClick={() => onChangeOffset(offset + limit)}
              >
                {L("下一页", "Next")}
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}

function LedgerTableRow({
  row,
  agent,
  isOpen,
  currency,
  usdToCny,
  onToggle,
  onJump,
}: {
  row: UsageLedgerRow;
  agent?: Agent;
  isOpen: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onToggle: () => void;
  onJump: () => void;
}) {
  const { L } = useI18n();
  const isErr = row.status === "error" || row.status === "interrupted";
  return (
    <>
      <tr className="usage-tr-data" onClick={onToggle}>
        <td style={{ whiteSpace: "nowrap", color: "var(--ink-2)" }}>{fmtTimeShort(row.createdAt)}</td>
        <td>
          <button
            type="button"
            className="usage-topic-link"
            onClick={(e) => {
              e.stopPropagation();
              onJump();
            }}
            title={L(`跳转到话题「${row.topicTitle}」`, `Open topic “${row.topicTitle}”`)}
          >
            {row.topicTitle}
          </button>
        </td>
        <td style={{ whiteSpace: "nowrap" }}>
          <span className="usage-member-cell">
            <AgentAvatar
              agent={
                agent ?? {
                  name: row.agentName,
                  displayName: row.agentName,
                  adapter: row.adapter ?? "",
                  color: "",
                  avatar: "",
                }
              }
              size={AVATAR_SIZE.compact}
            />
            <span>{row.agentName}</span>
          </span>
        </td>
        <td style={{ whiteSpace: "nowrap", color: "var(--ink-2)" }}>
          {row.model || L("未记录模型", "Unknown model")}
        </td>
        <td className="is-num">
          {fmtNum(row.inputTokens)}
          {row.cacheReadTokens > 0 && (
            <span style={{ color: "var(--ink-3)", marginLeft: 4 }}>+{fmtNum(row.cacheReadTokens)}</span>
          )}
        </td>
        <td className="is-num">{fmtNum(row.outputTokens)}</td>
        <td className="is-num" style={{ whiteSpace: "nowrap" }}>
          {fmtDuration(row.durationMs)}
          {row.tps > 0 && <span style={{ color: "var(--ink-3)", marginLeft: 5 }}>{row.tps}t/s</span>}
        </td>
        <td className="is-num" style={{ fontWeight: 550 }}>
          {fmtMoney(row.costUsd, currency, usdToCny)}
        </td>
        <td>
          <span className={`usage-status-pill ${isErr ? "is-err" : "is-ok"}`}>
            {row.status === "complete"
              ? L("成功", "OK")
              : row.status === "interrupted"
                ? L("中断", "Stopped")
                : L("异常", "Error")}
          </span>
        </td>
      </tr>
      {isOpen && (
        <tr>
          <td colSpan={9} className="usage-detail-cell">
            <div className="usage-detail-grid">
              <div>
                <div className="usage-detail-k">{L("输入 / 缓存读 / 缓存写", "Input / Cache Read / Write")}</div>
                <div className="usage-detail-v">
                  {fmtExact(row.inputTokens)} / {fmtExact(row.cacheReadTokens)} / {fmtExact(row.cacheWriteTokens)}
                </div>
              </div>
              <div>
                <div className="usage-detail-k">{L("输出 / 推理 Token", "Output / Reasoning Tokens")}</div>
                <div className="usage-detail-v">
                  {fmtExact(row.outputTokens)} / {fmtExact(row.reasoningTokens)}
                </div>
              </div>
              <div>
                <div className="usage-detail-k">{L("首字延迟 / 工具调用", "TTFT / Tool Calls")}</div>
                <div className="usage-detail-v">
                  {fmtDuration(row.ttftMs)} / {L(`${row.toolCalls} 次`, `${row.toolCalls}`)}
                </div>
              </div>
              <div>
                <div className="usage-detail-k">{L("项目 / 通道 / 计价来源", "Project / Channel / Pricing")}</div>
                <div className="usage-detail-v">
                  {row.projectName || L("无", "None")} ·{" "}
                  {row.channel === "dm" ? L("私聊", "DM") : L("公屏", "Public")} · {row.priceSource}
                </div>
              </div>
              {row.errorText && (
                <div style={{ gridColumn: "1 / -1" }}>
                  <div className="usage-detail-k">{L("错误信息", "Error")}</div>
                  <div className="usage-detail-v" style={{ color: "var(--danger)" }}>
                    {row.errorText}
                  </div>
                </div>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

/* ==================== 53-WEEK HEATMAP ==================== */

const HEAT_WEEKDAYS_EN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const HEAT_MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function getHeatWeekdays(locale: Locale): string[] {
  return [
    tr("周日", HEAT_WEEKDAYS_EN[0], locale),
    tr("周一", HEAT_WEEKDAYS_EN[1], locale),
    tr("周二", HEAT_WEEKDAYS_EN[2], locale),
    tr("周三", HEAT_WEEKDAYS_EN[3], locale),
    tr("周四", HEAT_WEEKDAYS_EN[4], locale),
    tr("周五", HEAT_WEEKDAYS_EN[5], locale),
    tr("周六", HEAT_WEEKDAYS_EN[6], locale),
  ];
}

function getHeatAxis(locale: Locale): { row: number; label: string }[] {
  const wd = getHeatWeekdays(locale);
  return [
    { row: 1, label: wd[0] },
    { row: 3, label: wd[2] },
    { row: 5, label: wd[4] },
    { row: 7, label: wd[6] },
  ];
}

function heatDayMeta(
  date: string,
  locale: Locale,
): { dayNum: number; weekday: number; month: number; label: string } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (utc.getUTCFullYear() !== year || utc.getUTCMonth() !== month - 1 || utc.getUTCDate() !== day) {
    return null;
  }
  const weekday = utc.getUTCDay();
  const weekdays = getHeatWeekdays(locale);
  return {
    dayNum: Math.floor(utc.getTime() / 86_400_000),
    weekday,
    month,
    label: tr(
      `${year}年${month}月${day}日 ${weekdays[weekday]}`,
      `${HEAT_MONTHS_EN[month - 1]} ${day}, ${year} (${HEAT_WEEKDAYS_EN[weekday]})`,
      locale,
    ),
  };
}

function HeatmapSection({
  heatmap,
  metric,
  onChangeMetric,
  selectedDay,
  onSelectDay,
  currency,
  usdToCny,
}: {
  heatmap: UsageHeatmapResponse;
  metric: HeatMetric;
  onChangeMetric: (m: HeatMetric) => void;
  selectedDay: string;
  onSelectDay: (d: string) => void;
  currency: "USD" | "CNY";
  usdToCny: number;
}) {
  const { L, resolvedLocale } = useI18n();
  const [tip, setTip] = useState<{ day: UsageHeatmapDay; label: string; el: HTMLElement } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const heatAxis = useMemo(() => getHeatAxis(resolvedLocale), [resolvedLocale]);

  const layout = useMemo(() => {
    const points = heatmap.days.flatMap((day) => {
      const meta = heatDayMeta(day.date, resolvedLocale);
      return meta ? [{ day, meta }] : [];
    });
    points.sort((a, b) => a.meta.dayNum - b.meta.dayNum);
    if (points.length === 0) return { colCount: 0, cells: [], months: [] };
    const baseDay = points[0].meta.dayNum - points[0].meta.weekday;
    const colCount = Math.floor((points[points.length - 1].meta.dayNum - baseDay) / 7) + 1;
    const months: { key: string; col: number; label: string }[] = [];
    for (const { day, meta } of points) {
      const key = day.date.slice(0, 7);
      if (months.length > 0 && months[months.length - 1].key === key) continue;
      months.push({
        key,
        col: Math.floor((meta.dayNum - baseDay) / 7),
        label: tr(`${meta.month}月`, HEAT_MONTHS_EN[meta.month - 1], resolvedLocale),
      });
    }
    if (months.length > 1 && months[1].col - months[0].col < 3) months.shift();
    return {
      colCount,
      months,
      cells: points.map(({ day, meta }) => ({
        day,
        label: meta.label,
        col: Math.floor((meta.dayNum - baseDay) / 7),
        row: meta.weekday,
      })),
    };
  }, [heatmap.days, resolvedLocale]);

  useEffect(() => {
    const hide = () => setTip(null);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
    window.addEventListener("blur", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("resize", hide);
      window.removeEventListener("blur", hide);
    };
  }, []);

  useLayoutEffect(() => {
    const tipEl = tipRef.current;
    if (!tip || !tipEl) return;
    const anchor = tip.el.getBoundingClientRect();
    const width = tipEl.offsetWidth;
    const height = tipEl.offsetHeight;
    const pad = TOOLTIP_VIEWPORT_PAD_PX;
    const gap = TOOLTIP_ANCHOR_GAP_PX;
    let left = anchor.right + gap;
    if (left + width > window.innerWidth - pad) left = anchor.left - gap - width;
    left = Math.max(pad, Math.min(left, window.innerWidth - pad - width));
    let top = anchor.bottom + gap;
    if (top + height > window.innerHeight - pad) top = anchor.top - gap - height;
    top = Math.max(pad, Math.min(top, window.innerHeight - pad - height));
    tipEl.style.left = `${Math.round(left)}px`;
    tipEl.style.top = `${Math.round(top)}px`;
  }, [tip, currency, usdToCny]);

  const valOf = (d: UsageHeatmapDay) =>
    metric === "calls" ? d.calls : metric === "cost" ? d.costUsd : d.tokens;
  const maxV =
    metric === "calls" ? heatmap.maxCalls : metric === "cost" ? heatmap.maxCost : heatmap.maxTokens;

  const levelOf = (v: number): string => {
    if (v <= 0 || maxV <= 0) return "";
    const ratio = v / maxV;
    if (ratio >= 0.72) return "l4";
    if (ratio >= 0.42) return "l3";
    if (ratio >= 0.16) return "l2";
    return "l1";
  };

  return (
    <section className="usage-card">
      <div className="usage-chart-header">
        <div>
          <span className="usage-chart-title">{L("用量热力图", "Activity Heatmap")}</span>
          <span className="usage-chart-sub">
            {L("过去 53 周每日记录 · 点击某天过滤明细", "Past 53 weeks · Click a day to filter requests")}
          </span>
        </div>
        <div className="usage-segs">
          {(
            [
              ["tokens", L("Token", "Tokens")],
              ["calls", L("调用", "Calls")],
              ["cost", L("花费", "Cost")],
            ] as const
          ).map(([id, lbl]) => (
            <button
              key={id}
              type="button"
              className={`usage-seg${metric === id ? " is-active" : ""}`}
              onClick={() => onChangeMetric(id)}
            >
              {lbl}
            </button>
          ))}
        </div>
      </div>

      <div className="usage-heat-body">
        <div className="usage-heat-weekdays" aria-hidden="true">
          {heatAxis.map((item) => (
            <span key={item.row} className="usage-heat-weekday" style={{ gridRow: item.row }}>
              {item.label}
            </span>
          ))}
        </div>
        <div className="usage-heat-scroll">
          <div className="usage-heat-inner">
            <div className="usage-heat-months" aria-hidden="true">
              {layout.months.map((m) => (
                <span key={m.key} className="usage-heat-month" style={{ left: m.col * 14 }}>
                  {m.label}
                </span>
              ))}
            </div>
            <div
              className="usage-heat-grid"
              style={{ gridTemplateColumns: `repeat(${Math.max(1, layout.colCount)}, 11px)` }}
            >
              {layout.cells.map(({ day, label, col, row }) => {
                const lvl = levelOf(valOf(day));
                return (
                  <button
                    key={day.date}
                    type="button"
                    className={`usage-heat-cell ${lvl}${selectedDay === day.date ? " is-selected" : ""}`}
                    style={{ gridColumn: col + 1, gridRow: row + 1 }}
                    onMouseEnter={(e) => setTip({ day, label, el: e.currentTarget })}
                    onMouseLeave={() => setTip(null)}
                    onFocus={(e) => setTip({ day, label, el: e.currentTarget })}
                    onBlur={() => setTip(null)}
                    onClick={() => onSelectDay(day.date)}
                    aria-label={L(
                      `${label}：${fmtNum(day.tokens)} token · ${day.calls} 次调用 · ${fmtMoney(day.costUsd, currency, usdToCny)}`,
                      `${label}: ${fmtNum(day.tokens)} tokens · ${day.calls} calls · ${fmtMoney(day.costUsd, currency, usdToCny)}`,
                    )}
                    aria-pressed={selectedDay === day.date}
                    aria-describedby={tip?.day.date === day.date ? "usage-heat-tooltip" : undefined}
                  />
                );
              })}
            </div>
          </div>
        </div>
      </div>

      <div className="usage-heat-foot">
        <span>{L(`${heatmap.startDate} 至 ${heatmap.endDate}`, `${heatmap.startDate} to ${heatmap.endDate}`)}</span>
        <span className="usage-heat-scale">
          <span>{L("少", "Less")}</span>
          <span className="usage-heat-cell" />
          <span className="usage-heat-cell l1" />
          <span className="usage-heat-cell l2" />
          <span className="usage-heat-cell l3" />
          <span className="usage-heat-cell l4" />
          <span>{L("多", "More")}</span>
        </span>
      </div>

      {tip &&
        createPortal(
          <div
            ref={tipRef}
            id="usage-heat-tooltip"
            role="tooltip"
            className="clowder-tooltip-box usage-heat-tooltip"
          >
            <div className="clowder-tooltip-main usage-heat-tooltip-line">{tip.label}</div>
            <div className="clowder-tooltip-sub usage-heat-tooltip-line">
              {L(
                `${fmtNum(tip.day.tokens)} token · ${tip.day.calls} 次调用 · ${fmtMoney(tip.day.costUsd, currency, usdToCny)}`,
                `${fmtNum(tip.day.tokens)} tokens · ${tip.day.calls} calls · ${fmtMoney(tip.day.costUsd, currency, usdToCny)}`,
              )}
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}

/* ==================== SPLIT TREND CHART ==================== */

function SplitTrendSection({
  agentById,
  ledger,
  metric,
  onChangeMetric,
  style,
  onChangeStyle,
  splitBy,
  onChangeSplitBy,
  currency,
  usdToCny,
}: {
  agentById: Map<string, Agent>;
  ledger: UsageLedgerResponse;
  metric: TrendMetric;
  onChangeMetric: (m: TrendMetric) => void;
  style: TrendStyle;
  onChangeStyle: (s: TrendStyle) => void;
  splitBy: SplitBy;
  onChangeSplitBy: (s: SplitBy) => void;
  currency: "USD" | "CNY";
  usdToCny: number;
}) {
  const { L } = useI18n();
  const buckets = ledger.buckets;
  const series = useMemo(() => trendSeries(ledger.series, metric).map((s, i) => ({
    ...s, color: s.color || SERIES_PALETTE[i % SERIES_PALETTE.length],
  })), [ledger.series, metric]);
  const plot = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 760, height: 226 });
  const [active, setActive] = useState<number | null>(null);
  const [pinned, setPinned] = useState(false);
  const [hoveredSeriesKey, setHoveredSeriesKey] = useState<string | null>(null);

  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setSize({ width, height });
    });
    observer.observe(plot.current!);
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    setActive(null);
    setPinned(false);
    setHoveredSeriesKey(null);
  }, [ledger, metric, style, splitBy]);

  useEffect(() => {
    if (!pinned) return;
    const dismiss = (event: PointerEvent) => {
      if (plot.current?.contains(event.target as Node)) return;
      setActive(null);
      setPinned(false);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [pinned]);

  const ticks = useMemo(() => trendTicks(buckets.map(b => bucketTotal(b, metric)),
    style === "line" ? series.map(s => s.points) : [], metric !== "cost"), [buckets, metric, series, style]);
  const format = (v: number) => metric === "cost" ? fmtMoney(v, currency, usdToCny)
    : metric === "tokens" ? fmtNum(v) : fmtExact(v);
  const axis = (v: number) => metric === "cost" ? format(v) : fmtNum(v);
  const left = Math.max(42, ...ticks.map(t => axis(t).length * 7 + 10));
  const width = Math.max(1, size.width - left - 6);
  const bottom = Math.max(10, size.height - 22);
  const slot = width / buckets.length;
  const bar = Math.min(28, slot * 0.72);
  const x = (i: number) => left + slot * (i + 0.5);
  const y = (v: number) => bottom - (bottom - 10) * v / ticks[4];
  const opacity = (key: string) => hoveredSeriesKey && hoveredSeriesKey !== key ? 0.2 : 1;
  const tipWidth = Math.min(252, size.width);
  const anchor = active === null ? 0 : x(active);
  const tipLeft = anchor + 12 + tipWidth <= size.width ? anchor + 12 : Math.max(0, anchor - tipWidth - 12);
  const row = (s: typeof series[number], value: number) => {
    const label = s.isOther ? L("其他（" + s.label + " 项）", "Other (" + s.label + ")") : s.label;
    return (
      <>
        <div className="usage-legend-left">
          <span className="usage-legend-swatch" style={{ background: s.color }} />
          {ledger.splitBy === "agent" && !s.isOther && (
            <AgentAvatar size={AVATAR_SIZE.compact} agent={agentById.get(s.key) ?? {
              name: label, displayName: label, adapter: "", color: s.color, avatar: "",
            }} />
          )}
          <span className="usage-legend-label" title={label}>{label}</span>
        </div>
        <span className="usage-legend-val">{format(value)}</span>
      </>
    );
  };

  return (
    <section className="usage-card">
      <div className="usage-chart-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div className="usage-segs">
            {(
              [
                ["tokens", L("Token", "Tokens")],
                ["cost", L("花费", "Cost")],
                ["calls", L("调用", "Calls")],
              ] as const
            ).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                className={`usage-seg${metric === id ? " is-active" : ""}`}
                onClick={() => onChangeMetric(id)}
              >
                {lbl}
              </button>
            ))}
          </div>
          <div className="usage-segs">
            {(
              [
                ["bars", L("柱状", "Bars")],
                ["line", L("折线", "Line")],
              ] as const
            ).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                className={`usage-seg${style === id ? " is-active" : ""}`}
                onClick={() => onChangeStyle(id)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: "0.82143rem", color: "var(--ink-3)" }}>{L("拆分维度", "Group by")}</span>
          <div className="usage-segs">
            {(
              [
                ["model", L("模型", "Model")],
                ["agent", L("成员", "Member")],
                ["project", L("项目", "Project")],
              ] as const
            ).map(([id, lbl]) => (
              <button
                key={id}
                type="button"
                className={`usage-seg${splitBy === id ? " is-active" : ""}`}
                onClick={() => onChangeSplitBy(id)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="usage-trend-body" aria-busy={splitBy !== ledger.splitBy}>
        <div className="usage-trend-plot" ref={plot}>
          <svg width="100%" height="100%" viewBox={`0 0 ${size.width} ${size.height}`}
            onPointerLeave={() => { if (!pinned) setActive(null); }}>
            {ticks.map(t => (
              <g key={t}>
                <text x={left - 7} y={y(t) + 4} textAnchor="end">{axis(t)}</text>
                <line x1={left} x2={left + width} y1={y(t)} y2={y(t)}
                  stroke={t ? "var(--hairline)" : "var(--hairline-strong)"} strokeDasharray={t ? "3 4" : undefined} />
              </g>
            ))}
            {labelIndices(buckets.length, width).map(i => (
              <text key={i} x={Math.min(size.width - 20, x(i))} y={bottom + 17} textAnchor="middle">
                {buckets[i].label}
              </text>
            ))}
            {active !== null && (style === "bars"
              ? <rect x={x(active) - slot / 2} width={slot} height={bottom} fill="var(--hover)" />
              : <line x1={anchor} x2={anchor} y2={bottom} stroke="var(--ink-3)" strokeDasharray="3 3" />)}
            {style === "bars" ? buckets.map((b, i) => {
              let sum = 0;
              return (
                <g key={b.key} opacity={active === null || active === i ? 1 : 0.72}>
                  {series.map(s => {
                    const base = y(sum);
                    sum += s.points[i];
                    return <rect key={s.key} x={x(i) - bar / 2} y={y(sum)} width={bar}
                      height={base - y(sum)} rx={1.5} fill={s.color} opacity={opacity(s.key)} />;
                  })}
                </g>
              );
            }) : series.map(s => (
              <g key={s.key} opacity={opacity(s.key)}>
                <polyline points={s.points.map((v, i) => x(i) + "," + y(v)).join(" ")}
                  fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" />
                {(active !== null || buckets.length === 1) && (
                  <circle cx={x(active ?? 0)} cy={y(s.points[active ?? 0])} r={4}
                    fill={s.color} stroke="var(--paper)" strokeWidth={1.5} />
                )}
              </g>
            ))}
            {buckets.map((b, i) => (
              <rect key={b.key} x={left + slot * i} width={slot} height={bottom} fill="transparent"
                onPointerEnter={() => { if (!pinned) setActive(i); }}
                onClick={() => {
                  if (!window.matchMedia("(max-width: 900px), (pointer: coarse)").matches) return;
                  const close = pinned && active === i;
                  setPinned(!close);
                  setActive(close ? null : i);
                }} />
            ))}
          </svg>
          {active !== null && buckets[active] && (
            <div className="usage-tooltip" style={{ left: tipLeft, width: tipWidth }}>
              <div className="usage-tooltip-title">{bucketTime(buckets[active].key)}</div>
              {series.filter(s => s.points[active] > 0).sort((a, b) => b.points[active] - a.points[active])
                .map(s => <div key={s.key} className="usage-tooltip-row">{row(s, s.points[active])}</div>)}
              <div className="usage-tooltip-row usage-trend-total">
                <span>{L("合计", "Total")} · {buckets[active].calls} {L("次调用", "calls")}</span>
                <strong>{format(bucketTotal(buckets[active], metric))}</strong>
              </div>
            </div>
          )}
        </div>
        <div className="usage-trend-legend" onPointerLeave={() => setHoveredSeriesKey(null)}>
          {series.map(s => (
            <div key={s.key} className="usage-legend-item" onPointerEnter={() => setHoveredSeriesKey(s.key)}>
              {row(s, s.total)}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ==================== TAB 3: TOPICS (SESSIONS INSIGHTS) ==================== */

function TopicsTab({
  agentById,
  summary,
  loading,
  currency,
  usdToCny,
  query,
  onChangeQuery,
  sortKey,
  onChangeSort,
  onJumpToTopic,
}: {
  agentById: Map<string, Agent>;
  summary: UsageSummaryResponse | null;
  loading: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  query: string;
  onChangeQuery: (q: string) => void;
  sortKey: "tokens" | "cost" | "calls";
  onChangeSort: (s: "tokens" | "cost" | "calls") => void;
  onJumpToTopic: (topicId: string) => void;
}) {
  const { L } = useI18n();
  const topics = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (summary?.byTopic ?? []).filter(
      (t) =>
        !q ||
        t.title.toLowerCase().includes(q) ||
        (t.projectName ?? "").toLowerCase().includes(q),
    );
    return [...list].sort((a, b) => {
      if (sortKey === "cost") return b.totals.costUsd - a.totals.costUsd;
      if (sortKey === "calls") return b.totals.calls - a.totals.calls;
      return b.totals.totalTokens - a.totals.totalTokens;
    });
  }, [summary?.byTopic, query, sortKey]);

  const topTopics = topics.slice(0, 6);
  const topProjects = (summary?.byProject ?? []).slice(0, 6);
  const byHour = summary?.byHour ?? [];
  const maxHourCalls = Math.max(1, ...byHour.map((h) => h.calls));
  const topTopicMax = Math.max(1, ...topTopics.map((t) => t.totals.totalTokens));
  const topProjMax = Math.max(1, ...topProjects.map((p) => p.totals.totalTokens));
  const totals = summary?.totals;

  return (
    <>
      <section className="usage-kpi-strip">
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{summary?.activeTopics ?? 0}</div>
          <div className="usage-kpi-label">{L("活跃话题", "ACTIVE TOPICS")}</div>
          <div className="usage-kpi-sub">{L("本周期内产生调用的话题", "Topics with activity in this range")}</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtExact(totals?.calls ?? 0)}</div>
          <div className="usage-kpi-label">{L("成员回合", "TURNS")}</div>
          <div className="usage-kpi-sub">
            {L(`累计耗时 ${fmtDuration(totals?.durationMs ?? 0)}`, `Total time ${fmtDuration(totals?.durationMs ?? 0)}`)}
          </div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtExact(totals?.toolCalls ?? 0)}</div>
          <div className="usage-kpi-label">{L("工具调用", "TOOL CALLS")}</div>
          <div className="usage-kpi-sub">{L("读写文件、命令与检索总计", "File ops, commands & search total")}</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtMoney(totals?.costUsd ?? 0, currency, usdToCny)}</div>
          <div className="usage-kpi-label">{L("估算花费", "EST. COST")}</div>
          <div className="usage-kpi-sub">
            {L(`总计 ${fmtNum(totals?.totalTokens ?? 0)} tokens`, `${fmtNum(totals?.totalTokens ?? 0)} tokens total`)}
          </div>
        </div>
      </section>

      <div className="usage-insight-grid">
        {/* Top Topics */}
        <section className="usage-card">
          <div className="usage-chart-title">{L("最耗话题 Top", "Top Topics")}</div>
          {topTopics.length === 0 ? (
            <div style={{ padding: "24px 0", fontSize: "0.85714rem", color: "var(--ink-3)" }}>{L("暂无数据", "No data")}</div>
          ) : (
            <div className="usage-mini-bars">
              {topTopics.map((t) => (
                <div
                  key={t.topicId}
                  className="usage-mini-bar-row"
                  style={{ cursor: "pointer" }}
                  onClick={() => onJumpToTopic(t.topicId)}
                >
                  <div className="usage-mini-bar-top">
                    <span className="usage-mini-bar-name">{t.title}</span>
                    <span className="usage-mini-bar-val">
                      {fmtNum(t.totals.totalTokens)} · {fmtMoney(t.totals.costUsd, currency, usdToCny)}
                    </span>
                  </div>
                  <div className="usage-row-track">
                    <div
                      className="usage-row-fill"
                      style={{ width: `${Math.max(3, Math.round((t.totals.totalTokens / topTopicMax) * 100))}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* 24-Hour Activity Distribution */}
        <section className="usage-card">
          <div className="usage-chart-header" style={{ marginBottom: 4 }}>
            <span className="usage-chart-title">{L("24 小时活跃分布", "24-Hour Activity")}</span>
            <span className="usage-chart-max">
              {L(`峰值 ${maxHourCalls} 次/时`, `Peak ${maxHourCalls}/hr`)}
            </span>
          </div>
          <svg className="usage-hours-svg" viewBox="0 0 480 110" preserveAspectRatio="none">
            {byHour.map((hb) => {
              const h = hb.calls > 0 ? Math.max(4, (hb.calls / maxHourCalls) * 96) : 2;
              const x = hb.hour * 20 + 3;
              return (
                <g key={hb.hour}>
                  <rect
                    x={x}
                    y={104 - h}
                    width={14}
                    height={h}
                    rx={2.5}
                    fill={hb.calls > 0 ? "var(--blue)" : "var(--hairline)"}
                    opacity={hb.calls > 0 ? 0.8 : 1}
                  >
                    <title>
                      {L(
                        `${String(hb.hour).padStart(2, "0")}:00 · ${hb.calls} 次调用 · ${fmtNum(hb.tokens)} tokens`,
                        `${String(hb.hour).padStart(2, "0")}:00 · ${hb.calls} calls · ${fmtNum(hb.tokens)} tokens`,
                      )}
                    </title>
                  </rect>
                </g>
              );
            })}
          </svg>
          <div className="usage-axis-labels">
            <span>00:00</span>
            <span>06:00</span>
            <span>12:00</span>
            <span>18:00</span>
            <span>23:00</span>
          </div>
        </section>

        {/* Top Projects */}
        <section className="usage-card">
          <div className="usage-chart-title">{L("项目消耗分布", "Top Projects")}</div>
          {topProjects.length === 0 ? (
            <div style={{ padding: "24px 0", fontSize: "0.85714rem", color: "var(--ink-3)" }}>{L("暂无数据", "No data")}</div>
          ) : (
            <div className="usage-mini-bars">
              {topProjects.map((p) => (
                <div key={p.projectId} className="usage-mini-bar-row">
                  <div className="usage-mini-bar-top">
                    <span className="usage-mini-bar-name">{p.name}</span>
                    <span className="usage-mini-bar-val">
                      {fmtNum(p.totals.totalTokens)} · {fmtMoney(p.totals.costUsd, currency, usdToCny)}
                    </span>
                  </div>
                  <div className="usage-row-track">
                    <div
                      className="usage-row-fill"
                      style={{
                        width: `${Math.max(3, Math.round((p.totals.totalTokens / topProjMax) * 100))}%`,
                        background: "var(--green)",
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Agent Share */}
        <section className="usage-card">
          <div className="usage-chart-title">{L("成员贡献分布", "Member Breakdown")}</div>
          {(summary?.byAgent ?? []).length === 0 ? (
            <div style={{ padding: "24px 0", fontSize: "0.85714rem", color: "var(--ink-3)" }}>{L("暂无数据", "No data")}</div>
          ) : (
            <div className="usage-mini-bars">
              {(summary?.byAgent ?? []).slice(0, 6).map((a) => {
                const maxA = Math.max(1, ...(summary?.byAgent ?? []).map((x) => x.totals.totalTokens));
                return (
                  <div key={a.agentId} className="usage-mini-bar-row">
                    <div className="usage-mini-bar-top">
                      <span className="usage-mini-bar-name is-member">
                        <AgentAvatar
                          agent={
                            agentById.get(a.agentId) ?? {
                              name: a.name,
                              displayName: a.name,
                              adapter: a.adapter ?? "",
                              color: a.color ?? "",
                              avatar: "",
                            }
                          }
                          size={AVATAR_SIZE.compact}
                        />
                        <span className="usage-mini-bar-label">{a.name}</span>
                      </span>
                      <span className="usage-mini-bar-val">
                        {L(`${a.totals.calls} 次`, `${a.totals.calls} calls`)} · {fmtNum(a.totals.totalTokens)}
                      </span>
                    </div>
                    <div className="usage-row-track">
                      <div
                        className="usage-row-fill"
                        style={{
                          width: `${Math.max(3, Math.round((a.totals.totalTokens / maxA) * 100))}%`,
                          background: a.color || "var(--blue)",
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* Full Topics Ranking List */}
      <section>
        <div className="usage-sec-head" style={{ marginBottom: 10 }}>
          <span className="usage-sec-title" style={{ cursor: "default" }}>
            {L("话题消耗清单", "Usage by Topic")}
            <span className="usage-sec-count">{topics.length}</span>
          </span>
          <div className="usage-sec-actions">
            <div className="usage-segs">
              {(
                [
                  ["tokens", L("按 Token", "Tokens")],
                  ["cost", L("按花费", "Cost")],
                  ["calls", L("按回合", "Turns")],
                ] as const
              ).map(([k, lbl]) => (
                <button
                  key={k}
                  type="button"
                  className={`usage-seg${sortKey === k ? " is-active" : ""}`}
                  onClick={() => onChangeSort(k)}
                >
                  {lbl}
                </button>
              ))}
            </div>
            <SearchField
              variant="card"
              size="sm"
              className="usage-search"
              placeholder={L("筛选话题或项目…", "Filter topics or projects…")}
              value={query}
              onChange={onChangeQuery}
            />
          </div>
        </div>

        {topics.length === 0 && !loading ? (
          <div className="usage-empty">{L("没有匹配的话题消耗记录", "No matching topic usage records")}</div>
        ) : (
          <div className="usage-list">
            {topics.map((t) => {
              const share =
                totals && totals.totalTokens > 0
                  ? t.totals.totalTokens / totals.totalTokens
                  : totals && totals.calls > 0
                    ? t.totals.calls / totals.calls
                    : 0;
              return (
                <div
                  key={t.topicId}
                  className="usage-list-row is-clickable"
                  onClick={() => onJumpToTopic(t.topicId)}
                >
                  <div className="usage-row-who">
                    <div className="usage-row-text">
                      <span className="usage-row-name">
                        {t.title}
                        <ArrowUpRight
                          size={12}
                          style={{ marginLeft: 4, verticalAlign: "-1px", color: "var(--ink-3)" }}
                        />
                      </span>
                      <span className="usage-row-sub">
                        {t.projectName || L("未关联项目", "No project")}
                        {t.lastActiveAt
                          ? L(` · 最近活跃 ${fmtTimeShort(t.lastActiveAt)}`, ` · Active ${fmtTimeShort(t.lastActiveAt)}`)
                          : ""}
                        {t.totals.cacheHitRate > 0
                          ? L(` · 缓存命中 ${Math.round(t.totals.cacheHitRate * 100)}%`, ` · Cache hit ${Math.round(t.totals.cacheHitRate * 100)}%`)
                          : ""}
                        {t.totals.toolCalls > 0
                          ? L(` · ${t.totals.toolCalls} 次工具调用`, ` · ${t.totals.toolCalls} tool calls`)
                          : ""}
                      </span>
                    </div>
                  </div>
                  <div className="usage-row-bar-box">
                    <div className="usage-row-track">
                      <div
                        className="usage-row-fill"
                        style={{
                          width: `${Math.max(2, Math.round(share * 100))}%`,
                        }}
                      />
                    </div>
                    <span className="usage-row-share">{Math.round(share * 100)}%</span>
                  </div>
                  <div className="usage-row-metrics">
                    <div className="usage-row-metric">
                      <span className="usage-row-metric-main">{fmtNum(t.totals.totalTokens)}</span>
                      <span className="usage-row-metric-sub">
                        {L(`${t.totals.calls} 回合`, `${t.totals.calls} turns`)}
                      </span>
                    </div>
                    <div className="usage-row-metric">
                      <span className="usage-row-metric-main">
                        {fmtMoney(t.totals.costUsd, currency, usdToCny)}
                      </span>
                      <span className="usage-row-metric-sub">{fmtDuration(t.totals.durationMs)}</span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>
    </>
  );
}

/* ==================== CUSTOM MODEL PRICE MODAL ==================== */

function ModelPriceModal({
  model,
  onClose,
  onSave,
}: {
  model: UsageModelGroup;
  onClose: () => void;
  onSave: (price: UsageModelPrice | null) => void;
}) {
  const { L } = useI18n();
  const [input, setInput] = useState(String(model.price?.input ?? ""));
  const [output, setOutput] = useState(String(model.price?.output ?? ""));
  const [cacheRead, setCacheRead] = useState(String(model.price?.cacheRead ?? ""));
  const [cacheWrite, setCacheWrite] = useState(String(model.price?.cacheWrite ?? ""));

  const parseNum = (s: string) => {
    const n = Number(s.trim());
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };

  return (
    <div className="usage-modal-backdrop" onClick={onClose}>
      <div className="usage-modal" onClick={(e) => e.stopPropagation()}>
        <div className="usage-modal-head">
          <span className="usage-modal-title">{L("自定义模型单价", "Custom Model Pricing")}</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
            <X size={15} />
          </button>
        </div>
        <div className="usage-modal-sub">
          {L("为 ", "Set USD per 1M token pricing for ")}
          <strong>{model.model}</strong>
          {L(
            " 设置每 100 万 Token 的美元价格（USD / 1M），保存后立即对全部历史记录生效。",
            ". Changes apply immediately to all historical records.",
          )}
        </div>
        <div className="usage-form-grid">
          <div className="usage-field">
            <label htmlFor="up-in">{L("输入 (Input)", "Input")}</label>
            <NumberField
              id="up-in"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder={L("例如 3.00", "e.g. 3.00")}
              value={input}
              onChange={setInput}
            />
          </div>
          <div className="usage-field">
            <label htmlFor="up-out">{L("输出 (Output)", "Output")}</label>
            <NumberField
              id="up-out"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder={L("例如 15.00", "e.g. 15.00")}
              value={output}
              onChange={setOutput}
            />
          </div>
          <div className="usage-field">
            <label htmlFor="up-cr">{L("缓存读取 (Cache Read)", "Cache Read")}</label>
            <NumberField
              id="up-cr"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder={L("留空默认输入 × 0.1", "Default: Input × 0.1")}
              value={cacheRead}
              onChange={setCacheRead}
            />
          </div>
          <div className="usage-field">
            <label htmlFor="up-cw">{L("缓存写入 (Cache Write)", "Cache Write")}</label>
            <NumberField
              id="up-cw"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder={L("留空默认输入 × 1.25", "Default: Input × 1.25")}
              value={cacheWrite}
              onChange={setCacheWrite}
            />
          </div>
        </div>
        <div className="usage-modal-foot">
          {model.priceSource === "custom" ? (
            <button type="button" className="usage-btn-ghost" onClick={() => onSave(null)}>
              {L("恢复默认标价", "Reset to Default")}
            </button>
          ) : (
            <span />
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="usage-btn-ghost" onClick={onClose}>
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="usage-btn-primary"
              onClick={() =>
                onSave({
                  input: parseNum(input),
                  output: parseNum(output),
                  cacheRead: parseNum(cacheRead),
                  cacheWrite: parseNum(cacheWrite),
                })
              }
            >
              {L("保存单价", "Save Pricing")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
