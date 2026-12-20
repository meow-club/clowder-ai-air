import { Copy, Database, HardDrive, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import type { Agent, CommonsColumn, CommonsRow, Project } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { MemoryView } from "./MemoryView";
import { RefreshSpinner } from "./WorkingIndicator";
import { DataRowDrawer } from "./dataview/DataRowDrawer";
import { DataRowsGrid } from "./dataview/DataRowsGrid";
import { DataSchemaPanel } from "./dataview/DataSchemaPanel";
import { DataTablesRail } from "./dataview/DataTablesRail";
import { DataToolbar } from "./dataview/DataToolbar";
import {
  RAIL_STORAGE_KEY,
  readStoredBool,
  readStoredVisibleCols,
  WRAP_STORAGE_KEY,
  writeStoredVisibleCols,
} from "./dataview/dataCellRenderers";
import { useCommonsData } from "./dataview/useCommonsData";
import { identifyKeyColumns, orderColumnsForDisplay, pickDefaultVisibleCols, tildePath } from "./dataViewUtils";
import "./DataView.css";

interface DataViewProps {
  onOpenStorage: () => void;
  refreshRevision: number;
  justUpdated: boolean;
  onTableCountChange?: (count: number) => void;
  agents?: Agent[];
  projects?: Project[];
  memorySettingsTick?: number;
  onMemorySettingsConsumed?: () => void;
  memoryFocusTick?: number;
  onMemoryFocusConsumed?: () => void;
  onOpenMemberSettings?: () => void;
}

type DataScope = "commons" | "memory";

function DataScopeTabs({ tab, onChange }: { tab: DataScope; onChange: (tab: DataScope) => void }) {
  const { L } = useI18n();
  const DATA_SCOPE_TABS: { id: DataScope; label: string }[] = [
    { id: "commons", label: L("共享库", "Shared DB") },
    { id: "memory", label: L("长尾记忆", "Long-tail memory") },
  ];
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    const idx = DATA_SCOPE_TABS.findIndex((item) => item.id === tab);
    const len = DATA_SCOPE_TABS.length;
    const nextIdx =
      e.key === "Home" ? 0 : e.key === "End" ? len - 1 : (idx + (e.key === "ArrowRight" ? 1 : -1) + len) % len;
    const next = DATA_SCOPE_TABS[nextIdx];
    onChange(next.id);
    document.getElementById(`data-tab-${next.id}`)?.focus();
  };
  return (
    <>
      <span className="data-title data-scope-title">{L("数据", "Data")}</span>
      <div
        className="seg seg-sm data-scope-tabs"
        role="tablist"
        aria-label={L("数据页签", "Data tabs")}
        onKeyDown={handleKeyDown}
      >
        {DATA_SCOPE_TABS.map((item) => (
          <button
            key={item.id}
            id={`data-tab-${item.id}`}
            type="button"
            title={
              item.id === "memory"
                ? L(
                    "主猫日常的固定主题默认注入上下文，长尾记忆通过 MCP 或 CLI 按需检索，平时不占上下文。",
                    "Daily topics load by default. Long-tail memories use context only when retrieved via MCP or CLI.",
                  )
                : undefined
            }
            role="tab"
            aria-selected={tab === item.id}
            aria-controls={`data-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            className={`seg-btn${tab === item.id ? " is-active" : ""}`}
            onClick={() => onChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
    </>
  );
}

export function DataView({
  onOpenStorage,
  refreshRevision,
  justUpdated,
  onTableCountChange,
  agents = [],
  projects = [],
  memorySettingsTick,
  onMemorySettingsConsumed,
  memoryFocusTick = 0,
  onMemoryFocusConsumed,
  onOpenMemberSettings,
}: DataViewProps) {
  const [tab, setTab] = useState<DataScope>(() => (memoryFocusTick > 0 ? "memory" : "commons"));
  useEffect(() => {
    if (memoryFocusTick > 0) {
      setTab("memory");
      onMemoryFocusConsumed?.();
    }
  }, [memoryFocusTick, onMemoryFocusConsumed]);
  const { L } = useI18n();
  const storageButton = (
    <button
      className="icon-btn"
      onClick={onOpenStorage}
      title={L("查看存储空间", "View storage")}
      aria-label={L("查看存储空间", "View storage")}
    >
      <HardDrive size={15} />
    </button>
  );
  const scopeTabs = (
    <>
      <DataScopeTabs tab={tab} onChange={setTab} />
      {storageButton}
    </>
  );
  if (tab === "memory") {
    return (
      <MemoryView
        memorySettingsTick={memorySettingsTick}
        onMemorySettingsConsumed={onMemorySettingsConsumed}
        agents={agents}
        projects={projects}
        scopeTabs={scopeTabs}
        onOpenMemberSettings={onOpenMemberSettings}
      />
    );
  }
  return (
    <div id="data-panel-commons" role="tabpanel" aria-labelledby="data-tab-commons" className="data-tabpanel">
      <CommonsDataView
        refreshRevision={refreshRevision}
        justUpdated={justUpdated}
        onTableCountChange={onTableCountChange}
        scopeTabs={scopeTabs}
      />
    </div>
  );
}

function CommonsDataView({
  refreshRevision,
  justUpdated,
  onTableCountChange,
  scopeTabs,
}: Omit<DataViewProps, "onOpenStorage"> & { scopeTabs: ReactNode }) {
  const { L } = useI18n();
  const [railOpen, setRailOpen] = useState<boolean>(() => readStoredBool(RAIL_STORAGE_KEY, true));
  const [wrapRows, setWrapRows] = useState<boolean>(() => readStoredBool(WRAP_STORAGE_KEY, true));
  const [visibleColsByTable, setVisibleColsByTable] = useState<Record<string, Set<string>>>({});
  const [mode, setMode] = useState<"data" | "schema">("data");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [manualSpinning, setManualSpinning] = useState(false);
  const [localUpdatedLabel, setLocalUpdatedLabel] = useState<string | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const labelTimerRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      window.localStorage.setItem(RAIL_STORAGE_KEY, String(railOpen));
    } catch {
      // ignore
    }
  }, [railOpen]);

  useEffect(() => {
    try {
      window.localStorage.setItem(WRAP_STORAGE_KEY, String(wrapRows));
    } catch {
      // ignore
    }
  }, [wrapRows]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    };
  }, []);

  const flashLabel = useCallback((text: string) => {
    setLocalUpdatedLabel(text);
    if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    labelTimerRef.current = window.setTimeout(() => {
      setLocalUpdatedLabel(null);
    }, 2400);
  }, []);

  const data = useCommonsData({
    mode,
    refreshRevision,
    onTableCountChange,
    onFlashLabel: flashLabel,
  });

  const activeTableSummary = useMemo(
    () => data.overview?.tables.find((t) => t.name === data.selectedTable) ?? null,
    [data.overview, data.selectedTable],
  );

  const rawColumns: CommonsColumn[] = useMemo(
    () => data.rowsPage?.columns ?? activeTableSummary?.columns ?? [],
    [data.rowsPage, activeTableSummary],
  );

  const orderedColumns: CommonsColumn[] = useMemo(() => orderColumnsForDisplay(rawColumns), [rawColumns]);
  const keyCols = useMemo(() => identifyKeyColumns(rawColumns), [rawColumns]);

  const colIndexByName = useMemo(() => {
    const map = new Map<string, number>();
    rawColumns.forEach((c, idx) => map.set(c.name, idx));
    return map;
  }, [rawColumns]);

  const visibleColSet = useMemo(() => {
    if (!data.selectedTable || orderedColumns.length === 0) return new Set<string>();
    const existing = visibleColsByTable[data.selectedTable];
    if (existing) {
      const valid = new Set([...existing].filter((name) => colIndexByName.has(name)));
      if (valid.size > 0) return valid;
    }
    return readStoredVisibleCols(data.selectedTable, orderedColumns);
  }, [data.selectedTable, orderedColumns, visibleColsByTable, colIndexByName]);

  const displayedColumns = useMemo(() => {
    const list = orderedColumns.filter((c) => visibleColSet.has(c.name));
    return list.length > 0 ? list : orderedColumns.slice(0, 1);
  }, [orderedColumns, visibleColSet]);

  const selectedRowIndex = useMemo(() => {
    if (!data.selectedRowKey || !data.rowsPage) return -1;
    return data.rowsPage.rows.findIndex((r) => r.rowKey === data.selectedRowKey);
  }, [data.selectedRowKey, data.rowsPage]);

  const selectedRowFromPage: CommonsRow | null = useMemo(() => {
    if (selectedRowIndex < 0 || !data.rowsPage) return null;
    return data.rowsPage.rows[selectedRowIndex] ?? null;
  }, [selectedRowIndex, data.rowsPage]);

  const handleToggleColumn = (colName: string) => {
    if (!data.selectedTable) return;
    const next = new Set(visibleColSet);
    if (next.has(colName)) {
      if (next.size <= 1) return;
      next.delete(colName);
    } else {
      next.add(colName);
    }
    writeStoredVisibleCols(data.selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [data.selectedTable]: next }));
  };

  const handleSelectAllCols = () => {
    if (!data.selectedTable) return;
    const next = new Set(orderedColumns.map((c) => c.name));
    writeStoredVisibleCols(data.selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [data.selectedTable]: next }));
  };

  const handleResetDefaultCols = () => {
    if (!data.selectedTable) return;
    const next = pickDefaultVisibleCols(orderedColumns);
    writeStoredVisibleCols(data.selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [data.selectedTable]: next }));
  };

  const handleCopy = (key: string, text: string) => {
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedKey(key);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1200);
  };

  const handleManualRefresh = async () => {
    setManualSpinning(true);
    try {
      await data.loadOverview(true, true);
      if (data.selectedTable && mode === "data") {
        await data.loadRows(data.selectedTable, true);
      }
      flashLabel(L("已同步最新", "Up to date"));
    } finally {
      window.setTimeout(() => setManualSpinning(false), 320);
    }
  };

  const livePillText =
    localUpdatedLabel ?? (justUpdated ? L("刚更新", "Updated") : L("自动同步中", "Live sync"));
  const livePillActive = Boolean(localUpdatedLabel || justUpdated);

  if (data.overviewLoading && !data.overview) {
    return (
      <div className="data-island">
        <div className="data-topbar">
          <div className="data-topbar-left">
            {scopeTabs}
            <span className="data-meta">{L("正在读取共享 SQLite…", "Loading shared SQLite…")}</span>
          </div>
        </div>
      </div>
    );
  }

  if (data.overviewErr && !data.overview) {
    return (
      <div className="data-island">
        <div className="data-topbar">
          <div className="data-topbar-left">{scopeTabs}</div>
          <div className="data-topbar-right">
            <button
              type="button"
              className="icon-btn"
              title={L("重试", "Retry")}
              onClick={() => void data.loadOverview(false)}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
        <div className="data-error-banner">
          {L(`读取共享库失败：${data.overviewErr}`, `Failed to load Shared DB: ${data.overviewErr}`)}
        </div>
      </div>
    );
  }

  if (!data.overview || !data.overview.exists || data.overview.tables.length === 0) {
    const displayPath = tildePath(data.overview?.path) || "~/.clowder-l/clowder.db.commons/workspace.db";
    return (
      <div className="data-island">
        <div className="data-topbar">
          <div className="data-topbar-left">
            {scopeTabs}
            <span className="data-meta">{L("共享 SQLite · 只读", "Shared SQLite · Read-only")}</span>
          </div>
          <div className="data-topbar-right">
            <span
              className={`data-live-pill${livePillActive ? " is-updated" : ""}`}
              title={L("自动监听共享库文件变化", "Automatically watches Shared DB file changes")}
            >
              <span className="data-live-dot" />
              <span>{livePillText}</span>
            </span>
            <button
              type="button"
              className="icon-btn data-refresh-btn"
              title={L("立即刷新", "Refresh now")}
              aria-label={L("立即刷新", "Refresh now")}
              onClick={() => void handleManualRefresh()}
            >
              <RefreshSpinner active={manualSpinning} size={14} />
            </button>
          </div>
        </div>
        <div className="data-empty-state">
          <div className="data-empty-icon">
            <Database size={20} strokeWidth={1.8} />
          </div>
          <h3 className="data-empty-title">{L("猫猫们还没有写入共享数据", "No shared data yet")}</h3>
          <p className="data-empty-desc">
            {L(
              "这是所有项目与成员共用的空白 SQLite 空间。只要有成员通过 ",
              "A shared SQLite workspace for all projects and members. Tables and rows created via ",
            )}
            <code>clowder db</code>
            {L(" 建表或写入记录，这里会自动同步出现。", " will appear here automatically.")}
          </p>
          <button
            type="button"
            className="data-empty-path"
            title={L("点击复制数据库文件路径", "Click to copy database file path")}
            onClick={() => handleCopy("db-path", data.overview?.path || displayPath)}
          >
            <span>{displayPath}</span>
            <Copy size={12} />
            {copiedKey === "db-path" && <span style={{ color: "var(--green)" }}>{L("已复制", "Copied")}</span>}
          </button>
        </div>
      </div>
    );
  }

  const drawerOpen = mode === "data" && Boolean(data.selectedRowKey && (data.rowDetail || selectedRowFromPage));

  return (
    <div className="data-island">
      <div className="data-layout">
        {railOpen && (
          <DataTablesRail
            overview={data.overview}
            selectedTable={data.selectedTable}
            onSelectTable={data.selectTable}
          />
        )}

        <section className="data-main" aria-label={L("数据内容", "Table content")}>
          <DataToolbar
            scopeTabs={scopeTabs}
            overview={data.overview}
            selectedTable={data.selectedTable}
            activeTableSummary={activeTableSummary}
            railOpen={railOpen}
            mode={mode}
            searchInput={data.searchInput}
            wrapRows={wrapRows}
            orderedColumns={orderedColumns}
            displayedColumns={displayedColumns}
            visibleColSet={visibleColSet}
            livePillText={livePillText}
            livePillActive={livePillActive}
            manualSpinning={manualSpinning}
            onToggleRail={() => setRailOpen((v) => !v)}
            onSelectTable={data.selectTable}
            onChangeMode={setMode}
            onChangeSearch={data.setSearchInput}
            onClearSearch={() => {
              data.setDebouncedQuery("");
              data.setOffset(0);
            }}
            onChangeWrapRows={setWrapRows}
            onToggleColumn={handleToggleColumn}
            onResetDefaultCols={handleResetDefaultCols}
            onSelectAllCols={handleSelectAllCols}
            onManualRefresh={() => void handleManualRefresh()}
          />

          {mode === "schema" && activeTableSummary ? (
            <DataSchemaPanel tableSummary={activeTableSummary} copiedKey={copiedKey} onCopy={handleCopy} />
          ) : data.rowsErr ? (
            <div className="data-error-banner">
              {L(
                `读取表「${data.selectedTable}」失败：${data.rowsErr}`,
                `Failed to load table “${data.selectedTable}”: ${data.rowsErr}`,
              )}
            </div>
          ) : (
            <>
              <DataRowsGrid
                displayedColumns={displayedColumns}
                colIndexByName={colIndexByName}
                keyCols={keyCols}
                rowsPage={data.rowsPage}
                rowsLoading={data.rowsLoading}
                debouncedQuery={data.debouncedQuery}
                sortCol={data.sortCol}
                sortDir={data.sortDir}
                wrapRows={wrapRows}
                selectedRowKey={data.selectedRowKey}
                offset={data.offset}
                onSort={data.toggleSort}
                onSelectRow={data.selectRow}
                onChangeOffset={data.setOffset}
              />

              {drawerOpen && data.selectedRowKey && (
                <DataRowDrawer
                  selectedTable={data.selectedTable}
                  selectedRowKey={data.selectedRowKey}
                  selectedRowIndex={selectedRowIndex}
                  selectedRowFromPage={selectedRowFromPage}
                  rowsPage={data.rowsPage}
                  fallbackColumns={activeTableSummary?.columns ?? []}
                  rowDetail={data.rowDetail}
                  rowDetailLoading={data.rowDetailLoading}
                  keyCols={keyCols}
                  copiedKey={copiedKey}
                  onSelectRowKey={(key) => data.selectRow(key)}
                  onClose={() => data.selectRow(null)}
                  onCopy={handleCopy}
                />
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
