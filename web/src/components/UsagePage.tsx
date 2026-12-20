import { useEffect, useMemo, useState } from "react";
import { usageRequestsCsvUrl, type Agent, type UsageModelGroup } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { focusQuotaCard, toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import { RefreshSpinner } from "./WorkingIndicator";
import { ModelPriceModal } from "./usage/ModelPriceModal";
import { OverviewTab } from "./usage/OverviewTab";
import { RequestsTab } from "./usage/RequestsTab";
import { TopicsTab } from "./usage/TopicsTab";
import { fmtMoney, type UsagePageProps, type UsageTab } from "./usage/usageFormat";
import { useUsageData } from "./usage/useUsageData";
import { useUsageFilters } from "./usage/useUsageFilters";
import "./UsagePage.css";
import "./UsageQuotas.css";
import "./UsagePriceModal.css";

export function UsagePage({
  quotaTarget,
  onQuotaLocated,
  agents: knownAgents = [],
  onJumpToTopic,
  onOpenAccountSettings,
}: UsagePageProps) {
  const { L } = useI18n();
  const agentById = useMemo(() => {
    const m = new Map<string, Agent>();
    for (const a of knownAgents) m.set(a.id, a);
    return m;
  }, [knownAgents]);

  const [tab, setTab] = useState<UsageTab>("overview");
  const [maskAccounts, setMaskAccounts] = useState<boolean>(false);
  const [editingModel, setEditingModel] = useState<UsageModelGroup | null>(null);
  const quotaShowRemaining = useQuotaDisplay();

  const filterState = useUsageFilters();
  const data = useUsageData({
    tab,
    tz: filterState.tz,
    rangeParams: filterState.rangeParams,
    filters: filterState.filters,
    splitBy: filterState.splitBy,
    ledgerOffset: filterState.ledgerOffset,
  });

  useEffect(() => {
    if (!quotaTarget) return;
    if (tab !== "overview") setTab("overview");
    else if (focusQuotaCard("quota-" + quotaTarget)) onQuotaLocated?.();
  }, [tab, quotaTarget, data.quotas, onQuotaLocated]);

  const currency = data.settings.currency;
  const usdToCny = data.settings.usdToCny || 7.25;

  const handleDrillDay = (dateKey: string) => {
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
      filterState.updateFilter("day", dateKey);
      setTab("requests");
    }
  };

  const activeTotals = tab === "requests" && data.ledger ? data.ledger.totals : data.summary?.totals;
  const heroCost = activeTotals ? fmtMoney(activeTotals.costUsd, currency, usdToCny) : "—";

  return (
    <div className="usage-page">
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
              className={`usage-seg${filterState.period === id ? " is-active" : ""}`}
              onClick={() => filterState.selectPeriod(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {filterState.period === "custom" && (
          <div className="usage-range-custom">
            <input
              type="date"
              className="usage-date-input"
              value={filterState.customFrom}
              onChange={(e) => filterState.setCustomFrom(e.target.value)}
              aria-label={L("开始日期", "Start date")}
            />
            <span>→</span>
            <input
              type="date"
              className="usage-date-input"
              value={filterState.customTo}
              onChange={(e) => filterState.setCustomTo(e.target.value)}
              aria-label={L("结束日期", "End date")}
            />
          </div>
        )}

        <div className="usage-spacer" />

        <div className="usage-topbar-right">
          <button
            type="button"
            className="usage-pill-btn"
            onClick={() => void data.toggleCurrency()}
            title={L("切换显示币种（USD / CNY）", "Switch currency (USD / CNY)")}
          >
            {currency === "USD" ? "$ USD" : "¥ CNY"}
          </button>

          <button
            type="button"
            className="usage-pill-btn"
            onClick={data.refreshAll}
            disabled={data.summaryLoading || data.refreshingAllQuotas}
            title={L("刷新用量与本机额度", "Refresh usage and local quotas")}
          >
            <RefreshSpinner active={data.summaryLoading || data.refreshingAllQuotas} size={12.5} />
            <span>{L("刷新", "Refresh")}</span>
          </button>

          <div
            className="usage-cost-hero"
            title={L("按官方标价及自定义单价估算", "Estimated from list and custom token prices")}
          >
            <span className="usage-cost-val">≈ {heroCost}</span>
            <span className="usage-cost-note">{L("标价", "Est.")}</span>
          </div>
        </div>
      </header>

      <div className="usage-scroll">
        <div className="usage-container">
          {tab === "overview" && (
            <OverviewTab
              onOpenAccountSettings={onOpenAccountSettings}
              agentById={agentById}
              summary={data.summary}
              loading={data.summaryLoading}
              quotas={data.quotas}
              quotasLoading={data.quotasInitialLoading}
              refreshingAllQuotas={data.refreshingAllQuotas}
              refreshingProviders={data.refreshingProviders}
              nowMs={data.nowMs}
              quotaShowRemaining={quotaShowRemaining}
              onToggleQuotaMode={toggleQuotaDisplay}
              maskAccounts={maskAccounts}
              onToggleMask={() => setMaskAccounts((v) => !v)}
              onRefreshQuota={(prov, accId) => void data.loadQuotas(true, prov, accId)}
              currency={currency}
              usdToCny={usdToCny}
              sortBy={filterState.sortBy}
              onChangeSort={filterState.setSortBy}
              collapsed={filterState.collapsed}
              onToggleCollapse={filterState.toggleCollapse}
              onEditModelPrice={setEditingModel}
              onDrillDay={handleDrillDay}
              onDrillAgent={(agentId) => {
                filterState.updateFilter("agent", agentId);
                setTab("requests");
              }}
              onDrillModel={(model) => {
                filterState.updateFilter("model", model);
                setTab("requests");
              }}
              onDrillProject={(projectId) => {
                filterState.updateFilter("project", projectId);
                setTab("requests");
              }}
            />
          )}

          {tab === "requests" && (
            <RequestsTab
              ledgerError={data.ledgerError}
              onRetry={data.loadLedger}
              agentById={agentById}
              ledger={data.ledger}
              loading={data.ledgerLoading}
              heatmap={data.heatmap}
              heatMetric={filterState.heatMetric}
              onChangeHeatMetric={filterState.setHeatMetric}
              trendMetric={filterState.trendMetric}
              onChangeTrendMetric={filterState.setTrendMetric}
              trendStyle={filterState.trendStyle}
              onChangeTrendStyle={filterState.setTrendStyle}
              splitBy={filterState.splitBy}
              onChangeSplitBy={filterState.setSplitBy}
              filterAgent={filterState.filters.agent}
              onChangeAgent={(v) => filterState.updateFilter("agent", v)}
              filterModel={filterState.filters.model}
              onChangeModel={(v) => filterState.updateFilter("model", v)}
              filterProject={filterState.filters.project}
              onChangeProject={(v) => filterState.updateFilter("project", v)}
              filterStatus={filterState.filters.status}
              onChangeStatus={(v) => filterState.updateFilter("status", v)}
              filterDay={filterState.filters.day}
              onChangeDay={(v) => filterState.updateFilter("day", v)}
              filterQ={filterState.filters.q}
              onChangeQ={(v) => filterState.updateFilter("q", v)}
              offset={filterState.ledgerOffset}
              onChangeOffset={filterState.setLedgerOffset}
              expandedRowId={filterState.expandedRowId}
              onToggleExpand={filterState.toggleExpandRow}
              csvUrl={usageRequestsCsvUrl({
                ...filterState.rangeParams,
                agentId: filterState.filters.agent || undefined,
                model: filterState.filters.model || undefined,
                projectId: filterState.filters.project || undefined,
                status: filterState.filters.status !== "all" ? filterState.filters.status : undefined,
                day: filterState.filters.day || undefined,
                q: filterState.filters.q.trim() || undefined,
              })}
              currency={currency}
              usdToCny={usdToCny}
              onJumpToTopic={onJumpToTopic}
            />
          )}

          {tab === "topics" && (
            <TopicsTab
              agentById={agentById}
              summary={data.summary}
              loading={data.summaryLoading}
              currency={currency}
              usdToCny={usdToCny}
              query={filterState.topicQ}
              onChangeQuery={filterState.setTopicQ}
              sortKey={filterState.topicSort}
              onChangeSort={filterState.setTopicSort}
              onJumpToTopic={onJumpToTopic}
            />
          )}
        </div>
      </div>

      {editingModel && (
        <ModelPriceModal
          model={editingModel}
          onClose={() => setEditingModel(null)}
          onSave={(price) => {
            setEditingModel(null);
            void data.saveModelPrice(editingModel.model, price);
          }}
        />
      )}
    </div>
  );
}
