import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  RefreshCw,
  Tag,
  X,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  api,
  subscribeGlobalEvents,
  usageRequestsCsvUrl,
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
import { computeQuotaPace } from "../lib/quotaPace";
import { TOOLTIP_ANCHOR_GAP_PX, TOOLTIP_VIEWPORT_PAD_PX } from "../lib/tooltip";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { NumberField } from "./NumberField";
import { QuotaBar, type QuotaBarTone } from "./QuotaBar";
import { SelectField } from "./SelectField";
import "./UsagePage.css";
import "./UsageQuotas.css";
import "./UsagePriceModal.css";

type UsageTab = "overview" | "requests" | "topics";
type PeriodPreset = "today" | "24h" | "7d" | "30d" | "all" | "custom";
type SortKey = "tokens" | "cost" | "calls" | "name";
type HeatMetric = "tokens" | "calls" | "cost";
type TrendMetric = "tokens" | "cost" | "calls";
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

function fmtResetCountdown(iso?: string, nowMs = Date.now()): string {
  if (!iso) return "";
  const diff = new Date(iso).getTime() - nowMs;
  if (Number.isNaN(diff) || diff <= 0) return "即将重置";
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return `${mins}m 后重置`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m 后重置`;
  const days = Math.floor(hrs / 24);
  return `${days}d ${hrs % 24}h 后重置`;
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

function providerGlyph(prov: string): string {
  switch (prov) {
    case "codex":
      return "O";
    case "agy":
      return "A";
    case "claude":
      return "C";
    case "google-ai-ultra":
      return "U";
    case "zai":
      return "Z";
    case "kimi":
      return "K";
    case "deepseek":
      return "D";
    case "devin":
      return "V";
    case "grok":
      return "G";
    case "gemini":
      return "Ge";
    default:
      return prov.slice(0, 1).toUpperCase();
  }
}

interface UsagePageProps {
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

export function UsagePage({ onJumpToTopic }: UsagePageProps) {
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
  const [quotasInitialLoading, setQuotasInitialLoading] = useState(!initialQuotas);
  const [refreshingAllQuotas, setRefreshingAllQuotas] = useState(false);
  const [refreshingProviders, setRefreshingProviders] = useState<Record<string, boolean>>({});
  const [quotaShowRemaining, setQuotaShowRemaining] = useState<boolean>(true);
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

  const loadQuotas = useCallback(async (refresh = false, provider = "") => {
    const cleanProv = provider.trim();
    if (refresh) {
      if (cleanProv) {
        setRefreshingProviders((prev) => ({ ...prev, [cleanProv]: true }));
      } else {
        setRefreshingAllQuotas(true);
      }
    } else if (!getCached<UsageQuotasResponse>(VIEW_CACHE_KEYS.usageQuotas)) {
      setQuotasInitialLoading(true);
    }
    try {
      const res = refresh
        ? await fetchCached(
            VIEW_CACHE_KEYS.usageQuotas,
            () => api.refreshUsageQuotas({ provider: cleanProv || undefined, days: 0 }),
            { force: true },
          )
        : await fetchCached(VIEW_CACHE_KEYS.usageQuotas, () => api.getUsageQuotas({ days: 0 }));
      setQuotas(res);
      setNowMs(Date.now());
    } finally {
      if (refresh) {
        if (cleanProv) {
          setRefreshingProviders((prev) => {
            if (!prev[cleanProv]) return prev;
            const next = { ...prev };
            delete next[cleanProv];
            return next;
          });
        } else {
          setRefreshingAllQuotas(false);
        }
      } else {
        setQuotasInitialLoading(false);
      }
    }
  }, []);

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
      setLedger(res);
    } finally {
      setLedgerLoading(false);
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
      onUsageQuotasUpdated: (next) => {
        setCached(VIEW_CACHE_KEYS.usageQuotas, next);
        setQuotas(next);
        setNowMs(Date.now());
      },
    });
  }, []);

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
    if (tab === "requests") void loadLedger();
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
        <div className="usage-segs" role="tablist" aria-label="用量视图">
          {(
            [
              ["overview", "概览"],
              ["requests", "明细"],
              ["topics", "话题"],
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

        <div className="usage-segs" role="group" aria-label="时间范围">
          {(
            [
              ["today", "今天"],
              ["24h", "24h"],
              ["7d", "7 天"],
              ["30d", "30 天"],
              ["all", "全部"],
              ["custom", "自定义"],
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
              aria-label="开始日期"
            />
            <span>→</span>
            <input
              type="date"
              className="usage-date-input"
              value={customTo}
              onChange={(e) => setCustomTo(e.target.value)}
              aria-label="结束日期"
            />
          </div>
        )}

        <div className="usage-spacer" />

        <div className="usage-topbar-right">
          <button
            type="button"
            className="usage-pill-btn"
            onClick={() => void toggleCurrency()}
            title="切换显示币种（USD / CNY）"
          >
            {currency === "USD" ? "$ USD" : "¥ CNY"}
          </button>

          <button
            type="button"
            className="usage-pill-btn"
            onClick={handleRefreshAll}
            disabled={summaryLoading || refreshingAllQuotas}
            title="刷新用量与本机额度"
          >
            <RefreshCw size={12.5} className={summaryLoading || refreshingAllQuotas ? "usage-spin" : ""} />
            <span>刷新</span>
          </button>

          <div className="usage-cost-hero" title="按官方标价及自定义单价估算">
            <span className="usage-cost-val">≈ {heroCost}</span>
            <span className="usage-cost-note">标价</span>
          </div>
        </div>
      </header>

      {/* Main Scroll Area */}
      <div className="usage-scroll">
        <div className="usage-container">
          {tab === "overview" && (
            <OverviewTab
              summary={summary}
              loading={summaryLoading}
              quotas={quotas}
              quotasLoading={quotasInitialLoading}
              refreshingAllQuotas={refreshingAllQuotas}
              refreshingProviders={refreshingProviders}
              nowMs={nowMs}
              quotaShowRemaining={quotaShowRemaining}
              onToggleQuotaMode={() => setQuotaShowRemaining((v) => !v)}
              maskAccounts={maskAccounts}
              onToggleMask={() => setMaskAccounts((v) => !v)}
              onRefreshQuota={(prov) => void loadQuotas(true, prov)}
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
  onRefreshQuota: (provider: string) => void;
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

  return (
    <>
      {/* Local Subscription Quotas (B part) */}
      {(cards.length > 0 || quotasLoading) && (
        <section>
          <div className="usage-sec-head" style={{ marginBottom: 10 }}>
            <span className="usage-sec-title" style={{ cursor: "default" }}>
              本机订阅额度
              <span className="usage-sec-count">{cards.length}</span>
              <span className="usage-quota-legend" title="圆点滑块位置代表当前时间下按匀速消耗的预期比例">
                圆点为匀速预期
              </span>
              {quotas?.refreshing && cards.length > 0 && (
                <span className="usage-quota-legend" title="正在后台静默拉取最新订阅额度">
                  · 后台更新中…
                </span>
              )}
            </span>
            <div className="usage-sec-actions">
              <button
                type="button"
                className="usage-pill-btn"
                onClick={onToggleQuotaMode}
                title="切换显示剩余比例或已用比例"
              >
                {quotaShowRemaining ? "显示剩余" : "显示已用"}
              </button>
              <button
                type="button"
                className={`usage-pill-btn${maskAccounts ? " is-active" : ""}`}
                onClick={onToggleMask}
                title="截图前隐藏账号邮箱"
              >
                {maskAccounts ? <EyeOff size={12.5} /> : <Eye size={12.5} />}
                <span>{maskAccounts ? "已打码" : "隐藏账号"}</span>
              </button>
            </div>
          </div>

          <div className="usage-quotas-grid">
            {cards.length === 0 && quotasLoading ? (
              <div className="usage-quota-card" style={{ color: "var(--ink-3)", fontSize: 12.5 }}>
                正在读取本机 CLI 订阅额度（Codex / Antigravity / Claude）…
              </div>
            ) : (
              cards.map((card) => (
                <QuotaCardView
                  key={`${card.provider}-${card.account ?? ""}`}
                  card={card}
                  nowMs={nowMs}
                  showRemaining={quotaShowRemaining}
                  maskAccountName={maskAccounts}
                  refreshing={refreshingAllQuotas || Boolean(refreshingProviders[card.provider])}
                  onRefresh={() => onRefreshQuota(card.provider)}
                />
              ))
            )}
          </div>
        </section>
      )}

      {/* 4-column Magpie KPI strip */}
      <section className="usage-kpi-strip" aria-label="核心用量指标">
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{totals ? fmtNum(totals.totalTokens) : loading ? "…" : "0"}</div>
          <div className="usage-kpi-label">TOKEN</div>
          <div className="usage-kpi-sub">
            输入 {fmtNum(totals?.inputTokens ?? 0)} · 输出 {fmtNum(totals?.outputTokens ?? 0)}
          </div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{totals ? fmtNum(totals.cacheReadTokens) : "0"}</div>
          <div className="usage-kpi-label">缓存读取</div>
          <div className="usage-kpi-sub">
            命中率 {Math.round((totals?.cacheHitRate ?? 0) * 100)}%
            {(totals?.cacheWriteTokens ?? 0) > 0 ? ` · 写入 ${fmtNum(totals?.cacheWriteTokens ?? 0)}` : ""}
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
            {totals && totals.reasoningTokens > 0 ? "推理 TOKEN" : "输出速度"}
          </div>
          <div className="usage-kpi-sub">
            {totals && totals.medianTps > 0
              ? `中位 ${totals.medianTps} tok/s · 首字 ${fmtDuration(totals.medianTtftMs)}`
              : `累计耗时 ${fmtDuration(totals?.durationMs ?? 0)}`}
          </div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{totals ? fmtExact(totals.calls) : "0"}</div>
          <div className="usage-kpi-label">次调用</div>
          <div className="usage-kpi-sub">
            {summary?.activeTopics ?? 0} 个话题
            {(totals?.errors ?? 0) > 0 ? ` · ${totals?.errors} 次异常` : ""}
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
        <div className="usage-sec-head" style={{ fontSize: 12, color: "var(--amber)" }}>
          <span>
            {summary.unpricedModels.length} 个模型暂无官方标价（{summary.unpricedModels.slice(0, 3).join("、")}
            {summary.unpricedModels.length > 3 ? "…" : ""}），可在下方模型清单点击单价标签自定义价格。
          </span>
        </div>
      )}

      {/* Breakdown sort bar + collapsible sections */}
      {totals && totals.calls === 0 && !loading ? (
        <div className="usage-empty">当前时间范围内还没有猫咖对话调用记录，试试切换到「全部」或先和成员聊几句。</div>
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
                <span>成员</span>
                <span className="usage-sec-count">{agents.length}</span>
              </button>
              <div className="usage-sec-actions">
                <div className="usage-segs">
                  {(
                    [
                      ["tokens", "Token"],
                      ["cost", "花费"],
                      ["calls", "调用"],
                      ["name", "名称"],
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
                      title="点击查看该成员的调用明细"
                    >
                      <div className="usage-row-who">
                        <span
                          className="usage-row-dot"
                          style={{ background: ag.color || "var(--blue)" }}
                        />
                        <div className="usage-row-text">
                          <span className="usage-row-name">{ag.name}</span>
                          <span className="usage-row-sub">
                            {ag.adapter || "cli"} · 缓存命中 {Math.round(ag.totals.cacheHitRate * 100)}%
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
                          <span className="usage-row-metric-sub">{ag.totals.calls} 次</span>
                        </div>
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">
                            {fmtMoney(ag.totals.costUsd, currency, usdToCny)}
                          </span>
                          <span className="usage-row-metric-sub">
                            出 {fmtNum(ag.totals.outputTokens)}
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
                <span>模型</span>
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
                      ? "自定义价"
                      : m.priceSource === "unpriced"
                        ? "设单价"
                        : m.price
                          ? `$${m.price.input}/$${m.price.output}`
                          : "单价";
                  return (
                    <div
                      key={m.model || "__unknown__"}
                      className="usage-list-row is-clickable"
                      onClick={() => onDrillModel(m.model || "__unknown__")}
                      title="点击查看该模型的调用明细"
                    >
                      <div className="usage-row-who">
                        <div className="usage-row-text">
                          <span className="usage-row-name">
                            {m.displayName || m.model || "未记录模型"}
                          </span>
                          <span className="usage-row-sub">
                            {m.model && m.displayName && m.displayName !== m.model ? `${m.model} · ` : ""}
                            {m.model ? (m.adapter || "model") : "早期历史记录未存模型名"} · 缓存命中 {Math.round(m.totals.cacheHitRate * 100)}%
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
                            title="自定义该模型的每百万 Token 单价（USD）"
                          >
                            <Tag size={11} />
                            <span>{priceLabel}</span>
                          </button>
                        )}
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">{fmtNum(m.totals.totalTokens)}</span>
                          <span className="usage-row-metric-sub">{m.totals.calls} 次</span>
                        </div>
                        <div className="usage-row-metric">
                          <span className="usage-row-metric-main">
                            {fmtMoney(m.totals.costUsd, currency, usdToCny)}
                          </span>
                          <span className="usage-row-metric-sub">
                            出 {fmtNum(m.totals.outputTokens)}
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
                  <span>项目</span>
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
                        title="点击查看该项目的调用明细"
                      >
                        <div className="usage-row-who">
                          <div className="usage-row-text">
                            <span className="usage-row-name">{p.name}</span>
                            <span className="usage-row-sub">
                              缓存命中 {Math.round(p.totals.cacheHitRate * 100)}% · 工具调用 {p.totals.toolCalls} 次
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
                            <span className="usage-row-metric-sub">{p.totals.calls} 次</span>
                          </div>
                          <div className="usage-row-metric">
                            <span className="usage-row-metric-main">
                              {fmtMoney(p.totals.costUsd, currency, usdToCny)}
                            </span>
                            <span className="usage-row-metric-sub">
                              出 {fmtNum(p.totals.outputTokens)}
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
  card,
  nowMs,
  showRemaining,
  maskAccountName,
  refreshing,
  onRefresh,
}: {
  card: UsageQuotaCard;
  nowMs: number;
  showRemaining: boolean;
  maskAccountName: boolean;
  refreshing: boolean;
  onRefresh: () => void;
}) {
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

  return (
    <div className="usage-quota-card">
      <div className="usage-quota-top">
        <div className="usage-quota-brand">
          <span className={`usage-quota-badge-dot is-${card.provider}`}>
            {providerGlyph(card.provider)}
          </span>
          <div className="usage-quota-meta">
            <div className="usage-quota-name-row">
              <span className="usage-quota-name">{card.name}</span>
              {card.plan && <span className="usage-quota-plan">{card.plan}</span>}
            </div>
            {card.account && (
              <span className="usage-quota-acct">
                {maskAccountName ? maskAccount(card.account) : card.account}
              </span>
            )}
          </div>
        </div>
        <div className="usage-quota-right">
          {card.balance && <span className="usage-quota-balance">{card.balance}</span>}
          <button
            type="button"
            className="icon-btn"
            style={{ width: 26, height: 26 }}
            title="立即刷新该订阅额度"
            onClick={onRefresh}
            disabled={refreshing}
          >
            <RefreshCw size={12.5} className={refreshing ? "usage-spin" : ""} />
          </button>
        </div>
      </div>

      {card.error && <div className="usage-quota-err">{card.error}</div>}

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
                const tone: QuotaBarTone = used >= 90 ? "danger" : used >= 75 ? "warn" : "ok";
                const pace = computeQuotaPace(w, showRemaining, nowMs);
                return (
                  <div key={`${sec.group}-${w.name}`} className="usage-quota-win" title={pace?.tooltip}>
                    <div className="usage-quota-win-head">
                      <span className="usage-quota-win-name">{w.name}</span>
                      <span className="usage-quota-win-nums">
                        {w.resetsAt && (
                          <span className="usage-quota-reset">{fmtResetCountdown(w.resetsAt, nowMs)}</span>
                        )}
                        <span className="usage-quota-pct">
                          {w.display ? w.display : `${pctShown}%`}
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

      {card.readAt && (
        <div className="usage-quota-foot">
          <span>更新于 {fmtTimeShort(card.readAt)}</span>
          {card.until && <span>有效至 {card.until.slice(0, 10)}</span>}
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
            <span className="usage-chart-title">{hourly ? "按小时消耗" : "每日消耗"}</span>
            <span className="usage-chart-sub">
              淡色：输入与缓存 · 深色帽：输出{!hourly ? " · 点击柱条下钻当天明细" : ""}
            </span>
          </div>
          <span className="usage-chart-max">峰值 {fmtNum(maxVal)}</span>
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
              <span className="usage-tooltip-k">总 Token</span>
              <span className="usage-tooltip-v">{fmtNum(hovered.totalTokens)}</span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">输入 / 输出</span>
              <span className="usage-tooltip-v">
                {fmtNum(hovered.inputTokens)} / {fmtNum(hovered.outputTokens)}
              </span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">缓存读 / 写</span>
              <span className="usage-tooltip-v">
                {fmtNum(hovered.cacheReadTokens)} / {fmtNum(hovered.cacheWriteTokens)}
              </span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">调用次数</span>
              <span className="usage-tooltip-v">{hovered.calls} 次</span>
            </div>
            <div className="usage-tooltip-row">
              <span className="usage-tooltip-k">估算花费</span>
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
          ariaLabel="按成员筛选"
          value={filterAgent}
          options={[
            { value: "", label: "全部成员" },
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
          ariaLabel="按模型筛选"
          value={filterModel}
          options={[
            { value: "", label: "全部模型" },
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
          ariaLabel="按项目筛选"
          value={filterProject}
          options={[
            { value: "", label: "全部项目" },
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
              ["all", "全部"],
              ["ok", "成功"],
              ["error", "异常"],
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
            <span>仅看 {filterDay}</span>
            <button type="button" onClick={() => onChangeDay("")} title="清除日期筛选">
              <X size={12} />
            </button>
          </span>
        )}

        <div className="usage-spacer" />

        <input
          type="search"
          className="usage-search-input"
          placeholder="搜索话题、模型、成员…"
          value={filterQ}
          onChange={(e) => onChangeQ(e.target.value)}
        />

        <a className="usage-pill-btn" href={csvUrl} download style={{ textDecoration: "none" }}>
          <Download size={12.5} />
          <span>导出 CSV</span>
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
      {ledger && ledger.buckets.length > 0 && (
        <SplitTrendSection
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
            <span className="usage-chart-title">模型速度排行</span>
            <span className="usage-chart-sub">输出 ≥ 20 tokens 的成功回合中位数</span>
          </div>
          <table className="usage-table">
            <thead>
              <tr>
                <th>模型</th>
                <th className="is-num">输出速度</th>
                <th className="is-num">首字延迟 (TTFT)</th>
                <th className="is-num">平均输出</th>
                <th className="is-num">样本</th>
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
                      <span style={{ marginLeft: 6, fontSize: 11, color: "var(--ink-3)" }}>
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
        <div className="usage-pager" style={{ marginBottom: 6 }}>
          <span>
            共 <strong>{fmtExact(totalRows)}</strong> 条调用
            {ledger ? ` · 总 Token ${fmtNum(ledger.totals.totalTokens)} · 估算 ${fmtMoney(ledger.totals.costUsd, currency, usdToCny)}` : ""}
          </span>
          {loading && <span>加载中…</span>}
        </div>

        {rows.length === 0 ? (
          <div className="usage-empty">没有符合筛选条件的调用记录</div>
        ) : (
          <div className="usage-table-wrap">
            <table className="usage-table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>话题</th>
                  <th>成员</th>
                  <th>模型</th>
                  <th className="is-num">输入 / 缓存</th>
                  <th className="is-num">输出</th>
                  <th className="is-num">耗时 / 速度</th>
                  <th className="is-num">花费</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const isOpen = expandedRowId === r.messageId;
                  return (
                    <LedgerTableRow
                      key={r.messageId}
                      row={r}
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
              第 {offset + 1} – {Math.min(totalRows, offset + rows.length)} 条，共 {totalRows} 条
            </span>
            <div style={{ display: "flex", gap: 6 }}>
              <button
                type="button"
                className="usage-pill-btn"
                disabled={offset <= 0}
                onClick={() => onChangeOffset(Math.max(0, offset - limit))}
              >
                上一页
              </button>
              <button
                type="button"
                className="usage-pill-btn"
                disabled={offset + limit >= totalRows}
                onClick={() => onChangeOffset(offset + limit)}
              >
                下一页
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
  isOpen,
  currency,
  usdToCny,
  onToggle,
  onJump,
}: {
  row: UsageLedgerRow;
  isOpen: boolean;
  currency: "USD" | "CNY";
  usdToCny: number;
  onToggle: () => void;
  onJump: () => void;
}) {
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
            title={`跳转到话题「${row.topicTitle}」`}
          >
            {row.topicTitle}
          </button>
        </td>
        <td style={{ whiteSpace: "nowrap" }}>{row.agentName}</td>
        <td style={{ whiteSpace: "nowrap", color: "var(--ink-2)" }}>{row.model || "未记录模型"}</td>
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
            {row.status === "complete" ? "成功" : row.status === "interrupted" ? "中断" : "异常"}
          </span>
        </td>
      </tr>
      {isOpen && (
        <tr>
          <td colSpan={9} className="usage-detail-cell">
            <div className="usage-detail-grid">
              <div>
                <div className="usage-detail-k">输入 / 缓存读 / 缓存写</div>
                <div className="usage-detail-v">
                  {fmtExact(row.inputTokens)} / {fmtExact(row.cacheReadTokens)} / {fmtExact(row.cacheWriteTokens)}
                </div>
              </div>
              <div>
                <div className="usage-detail-k">输出 / 推理 Token</div>
                <div className="usage-detail-v">
                  {fmtExact(row.outputTokens)} / {fmtExact(row.reasoningTokens)}
                </div>
              </div>
              <div>
                <div className="usage-detail-k">首字延迟 / 工具调用</div>
                <div className="usage-detail-v">
                  {fmtDuration(row.ttftMs)} / {row.toolCalls} 次
                </div>
              </div>
              <div>
                <div className="usage-detail-k">项目 / 通道 / 计价来源</div>
                <div className="usage-detail-v">
                  {row.projectName || "无"} · {row.channel === "dm" ? "私聊" : "公屏"} · {row.priceSource}
                </div>
              </div>
              {row.errorText && (
                <div style={{ gridColumn: "1 / -1" }}>
                  <div className="usage-detail-k">错误信息</div>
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

const HEAT_WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const HEAT_AXIS = [
  { row: 1, label: "周日" },
  { row: 3, label: "周二" },
  { row: 5, label: "周四" },
  { row: 7, label: "周六" },
];

function heatDayMeta(date: string): { dayNum: number; weekday: number; month: number; label: string } | null {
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
  return {
    dayNum: Math.floor(utc.getTime() / 86_400_000),
    weekday,
    month,
    label: `${year}年${month}月${day}日 ${HEAT_WEEKDAYS[weekday]}`,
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
  const [tip, setTip] = useState<{ day: UsageHeatmapDay; label: string; el: HTMLElement } | null>(null);
  const tipRef = useRef<HTMLDivElement>(null);

  const layout = useMemo(() => {
    const points = heatmap.days.flatMap((day) => {
      const meta = heatDayMeta(day.date);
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
      months.push({ key, col: Math.floor((meta.dayNum - baseDay) / 7), label: `${meta.month}月` });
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
  }, [heatmap.days]);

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
          <span className="usage-chart-title">用量热力图</span>
          <span className="usage-chart-sub">过去 53 周每日记录 · 点击某天过滤明细</span>
        </div>
        <div className="usage-segs">
          {(
            [
              ["tokens", "Token"],
              ["calls", "调用"],
              ["cost", "花费"],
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
          {HEAT_AXIS.map((item) => (
            <span key={item.label} className="usage-heat-weekday" style={{ gridRow: item.row }}>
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
                    aria-label={`${label}：${fmtNum(day.tokens)} token · ${day.calls} 次调用 · ${fmtMoney(day.costUsd, currency, usdToCny)}`}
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
        <span>{`${heatmap.startDate} 至 ${heatmap.endDate}`}</span>
        <span className="usage-heat-scale">
          <span>少</span>
          <span className="usage-heat-cell" />
          <span className="usage-heat-cell l1" />
          <span className="usage-heat-cell l2" />
          <span className="usage-heat-cell l3" />
          <span className="usage-heat-cell l4" />
          <span>多</span>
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
              {`${fmtNum(tip.day.tokens)} token · ${tip.day.calls} 次调用 · ${fmtMoney(tip.day.costUsd, currency, usdToCny)}`}
            </div>
          </div>,
          document.body,
        )}
    </section>
  );
}

/* ==================== SPLIT TREND CHART ==================== */

function SplitTrendSection({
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
  const buckets = ledger.buckets;
  const topSeries = useMemo(() => ledger.series.slice(0, 7), [ledger.series]);
  const n = Math.max(1, buckets.length);
  const W = 760;
  const H = 152;
  const slot = W / n;
  const barW = Math.max(3, Math.min(28, slot * 0.72));

  const valAt = (s: UsageLedgerResponse["series"][number], idx: number) =>
    metric === "cost" ? s.costs[idx] || 0 : metric === "calls" ? s.counts[idx] || 0 : s.values[idx] || 0;

  const totalAt = (idx: number) => topSeries.reduce((acc, s) => acc + valAt(s, idx), 0);
  const maxY = useMemo(() => {
    if (style === "line") {
      let m = 0;
      for (const s of topSeries) {
        for (let i = 0; i < buckets.length; i++) {
          m = Math.max(m, valAt(s, i));
        }
      }
      return Math.max(1e-9, m);
    }
    let m = 0;
    for (let i = 0; i < buckets.length; i++) {
      m = Math.max(m, totalAt(i));
    }
    return Math.max(1e-9, m);
  }, [topSeries, buckets, style, metric]);

  const seriesColor = (s: UsageLedgerResponse["series"][number], idx: number) =>
    s.color || SERIES_PALETTE[idx % SERIES_PALETTE.length];

  return (
    <section className="usage-card">
      <div className="usage-chart-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div className="usage-segs">
            {(
              [
                ["tokens", "Token"],
                ["cost", "花费"],
                ["calls", "调用"],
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
                ["bars", "柱状"],
                ["line", "折线"],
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
          <span style={{ fontSize: 11.5, color: "var(--ink-3)" }}>拆分维度</span>
          <div className="usage-segs">
            {(
              [
                ["model", "模型"],
                ["agent", "成员"],
                ["project", "项目"],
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

      <div className="usage-trend-body">
        <div>
          <svg className="usage-bars-svg" style={{ height: 156 }} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            {style === "bars"
              ? buckets.map((b, i) => {
                  let accH = 0;
                  const x = i * slot + (slot - barW) / 2;
                  return (
                    <g key={b.key}>
                      {topSeries.map((s, si) => {
                        const v = valAt(s, i);
                        if (v <= 0) return null;
                        const h = (v / maxY) * (H - 8);
                        accH += h;
                        const y = H - accH;
                        return (
                          <rect
                            key={s.key}
                            x={x}
                            y={y}
                            width={barW}
                            height={Math.max(1.5, h)}
                            fill={seriesColor(s, si)}
                            opacity={0.86}
                            rx={1.5}
                          />
                        );
                      })}
                    </g>
                  );
                })
              : topSeries.map((s, si) => {
                  const d = buckets
                    .map((_, i) => {
                      const x = n === 1 ? W / 2 : (i / (n - 1)) * (W - 12) + 6;
                      const y = H - 6 - (valAt(s, i) / maxY) * (H - 14);
                      return `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
                    })
                    .join(" ");
                  return (
                    <path
                      key={s.key}
                      d={d}
                      fill="none"
                      stroke={seriesColor(s, si)}
                      strokeWidth={2}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  );
                })}
          </svg>
          <div className="usage-axis-labels">
            <span>{buckets[0]?.label}</span>
            <span>{buckets[Math.floor(buckets.length / 2)]?.label}</span>
            <span>{buckets[buckets.length - 1]?.label}</span>
          </div>
        </div>

        <div className="usage-trend-legend">
          {topSeries.map((s, si) => (
            <div key={s.key} className="usage-legend-item">
              <div className="usage-legend-left">
                <span className="usage-legend-swatch" style={{ background: seriesColor(s, si) }} />
                <span className="usage-legend-label" title={s.label}>
                  {s.label}
                </span>
              </div>
              <span className="usage-legend-val">
                {metric === "cost"
                  ? fmtMoney(s.costUsd, currency, usdToCny)
                  : metric === "calls"
                    ? `${s.calls} 次`
                    : fmtNum(s.tokens)}
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

/* ==================== TAB 3: TOPICS (SESSIONS INSIGHTS) ==================== */

function TopicsTab({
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
          <div className="usage-kpi-label">活跃话题</div>
          <div className="usage-kpi-sub">本周期内产生调用的话题</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtExact(totals?.calls ?? 0)}</div>
          <div className="usage-kpi-label">成员回合</div>
          <div className="usage-kpi-sub">累计耗时 {fmtDuration(totals?.durationMs ?? 0)}</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtExact(totals?.toolCalls ?? 0)}</div>
          <div className="usage-kpi-label">工具调用</div>
          <div className="usage-kpi-sub">读写文件、命令与检索总计</div>
        </div>
        <div className="usage-kpi-cell">
          <div className="usage-kpi-val">{fmtMoney(totals?.costUsd ?? 0, currency, usdToCny)}</div>
          <div className="usage-kpi-label">估算花费</div>
          <div className="usage-kpi-sub">总计 {fmtNum(totals?.totalTokens ?? 0)} tokens</div>
        </div>
      </section>

      <div className="usage-insight-grid">
        {/* Top Topics */}
        <section className="usage-card">
          <div className="usage-chart-title">最耗话题 Top</div>
          {topTopics.length === 0 ? (
            <div style={{ padding: "24px 0", fontSize: 12, color: "var(--ink-3)" }}>暂无数据</div>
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
            <span className="usage-chart-title">24 小时活跃分布</span>
            <span className="usage-chart-max">峰值 {maxHourCalls} 次/时</span>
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
                    <title>{`${String(hb.hour).padStart(2, "0")}:00 · ${hb.calls} 次调用 · ${fmtNum(hb.tokens)} tokens`}</title>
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
          <div className="usage-chart-title">项目消耗分布</div>
          {topProjects.length === 0 ? (
            <div style={{ padding: "24px 0", fontSize: 12, color: "var(--ink-3)" }}>暂无数据</div>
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
          <div className="usage-chart-title">成员贡献分布</div>
          {(summary?.byAgent ?? []).length === 0 ? (
            <div style={{ padding: "24px 0", fontSize: 12, color: "var(--ink-3)" }}>暂无数据</div>
          ) : (
            <div className="usage-mini-bars">
              {(summary?.byAgent ?? []).slice(0, 6).map((a) => {
                const maxA = Math.max(1, ...(summary?.byAgent ?? []).map((x) => x.totals.totalTokens));
                return (
                  <div key={a.agentId} className="usage-mini-bar-row">
                    <div className="usage-mini-bar-top">
                      <span className="usage-mini-bar-name">{a.name}</span>
                      <span className="usage-mini-bar-val">
                        {a.totals.calls} 次 · {fmtNum(a.totals.totalTokens)}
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
            话题消耗清单
            <span className="usage-sec-count">{topics.length}</span>
          </span>
          <div className="usage-sec-actions">
            <div className="usage-segs">
              {(
                [
                  ["tokens", "按 Token"],
                  ["cost", "按花费"],
                  ["calls", "按回合"],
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
            <input
              type="search"
              className="usage-search-input"
              placeholder="筛选话题或项目…"
              value={query}
              onChange={(e) => onChangeQuery(e.target.value)}
            />
          </div>
        </div>

        {topics.length === 0 && !loading ? (
          <div className="usage-empty">没有匹配的话题消耗记录</div>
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
                        {t.projectName || "未关联项目"}
                        {t.lastActiveAt ? ` · 最近活跃 ${fmtTimeShort(t.lastActiveAt)}` : ""}
                        {t.totals.cacheHitRate > 0 ? ` · 缓存命中 ${Math.round(t.totals.cacheHitRate * 100)}%` : ""}
                        {t.totals.toolCalls > 0 ? ` · ${t.totals.toolCalls} 次工具调用` : ""}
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
                      <span className="usage-row-metric-sub">{t.totals.calls} 回合</span>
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
          <span className="usage-modal-title">自定义模型单价</span>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭">
            <X size={15} />
          </button>
        </div>
        <div className="usage-modal-sub">
          为 <strong>{model.model}</strong> 设置每 100 万 Token 的美元价格（USD / 1M），保存后立即对全部历史记录生效。
        </div>
        <div className="usage-form-grid">
          <div className="usage-field">
            <label htmlFor="up-in">输入 (Input)</label>
            <NumberField
              id="up-in"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder="例如 3.00"
              value={input}
              onChange={setInput}
            />
          </div>
          <div className="usage-field">
            <label htmlFor="up-out">输出 (Output)</label>
            <NumberField
              id="up-out"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder="例如 15.00"
              value={output}
              onChange={setOutput}
            />
          </div>
          <div className="usage-field">
            <label htmlFor="up-cr">缓存读取 (Cache Read)</label>
            <NumberField
              id="up-cr"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder="留空默认输入 × 0.1"
              value={cacheRead}
              onChange={setCacheRead}
            />
          </div>
          <div className="usage-field">
            <label htmlFor="up-cw">缓存写入 (Cache Write)</label>
            <NumberField
              id="up-cw"
              prefix="$"
              step={0.01}
              min={0}
              fullWidth
              placeholder="留空默认输入 × 1.25"
              value={cacheWrite}
              onChange={setCacheWrite}
            />
          </div>
        </div>
        <div className="usage-modal-foot">
          {model.priceSource === "custom" ? (
            <button type="button" className="usage-btn-ghost" onClick={() => onSave(null)}>
              恢复默认标价
            </button>
          ) : (
            <span />
          )}
          <div style={{ display: "flex", gap: 8 }}>
            <button type="button" className="usage-btn-ghost" onClick={onClose}>
              取消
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
              保存单价
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
