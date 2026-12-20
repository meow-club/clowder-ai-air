import {
  Check,
  ChevronDown,
  ChevronUp,
  Columns3,
  Copy,
  Database,
  Eye,
  PanelLeft,
  HardDrive,
  RefreshCw,
  Search,
  Table2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import {
  api,
  type Agent,
  type CommonsCell,
  type CommonsColumn,
  type CommonsOverview,
  type CommonsRow,
  type CommonsRowDetail,
  type CommonsRowsPage,
  type Locale,
  type Project,
} from "../lib/api";
import { formatLocaleTag, tr, useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import {
  classifyDrawerFields,
  formatBytes,
  formatUpdatedTime,
  getStatusTone,
  identifyKeyColumns,
  isLongTextColumn,
  orderColumnsForDisplay,
  parseJsonValue,
  pickDefaultVisibleCols,
  statusToneClass,
  summarizeTruncatedJsonCell,
  tildePath,
} from "./dataViewUtils";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { MemoryView } from "./MemoryView";
import "./DataView.css";

const PAGE_SIZE = 50;
const RAIL_STORAGE_KEY = "clowder.data.railOpen";
const WRAP_STORAGE_KEY = "clowder.data.wrapRows";
const COLS_STORAGE_PREFIX = "clowder.data.cols.";
const DEFAULT_DRAWER_HEIGHT = 268;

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
    const nextIdx = e.key === "Home" ? 0 : e.key === "End" ? len - 1
      : (idx + (e.key === "ArrowRight" ? 1 : -1) + len) % len;
    const next = DATA_SCOPE_TABS[nextIdx];
    onChange(next.id); document.getElementById(`data-tab-${next.id}`)?.focus();
  };
  return (
    <>
      <span className="data-title data-scope-title">{L("数据", "Data")}</span>
      <div className="data-mode-seg data-scope-tabs" role="tablist" aria-label={L("数据页签", "Data tabs")}
        onKeyDown={handleKeyDown}>
        {DATA_SCOPE_TABS.map((item) => <button key={item.id} id={`data-tab-${item.id}`} type="button"
          title={item.id === "memory" ? L("主猫日常的固定主题默认注入上下文，长尾记忆通过 MCP 或 CLI 按需检索，平时不占上下文。", "Daily topics load by default. Long-tail memories use context only when retrieved via MCP or CLI.") : undefined}
          role="tab" aria-selected={tab === item.id} aria-controls={`data-panel-${item.id}`}
          tabIndex={tab === item.id ? 0 : -1} className={tab === item.id ? "is-active" : ""}
          onClick={() => onChange(item.id)}>{item.label}</button>)}
      </div>
    </>);
}

function readStoredBool(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === "true") return true;
    if (raw === "false") return false;
  } catch {
    // ignore storage failures
  }
  return fallback;
}

function readStoredVisibleCols(tableName: string, orderedCols: CommonsColumn[]): Set<string> {
  const validNames = new Set(orderedCols.map((c) => c.name));
  try {
    const raw = window.localStorage.getItem(`${COLS_STORAGE_PREFIX}${tableName}`);
    if (raw) {
      const arr = JSON.parse(raw) as unknown;
      if (Array.isArray(arr)) {
        const filtered = arr.filter((n): n is string => typeof n === "string" && validNames.has(n));
        if (filtered.length > 0) return new Set(filtered);
      }
    }
  } catch {
    // ignore
  }
  return pickDefaultVisibleCols(orderedCols);
}

function writeStoredVisibleCols(tableName: string, cols: Set<string>): void {
  try {
    window.localStorage.setItem(`${COLS_STORAGE_PREFIX}${tableName}`, JSON.stringify([...cols]));
  } catch {
    // ignore
  }
}

function renderStatusPill(colName: string, value: unknown) {
  const tone = getStatusTone(colName, value);
  if (!tone) return null;
  return (
    <span className={`data-status-badge ${statusToneClass(tone)}`}>
      <span className="data-status-dot" />
      <span>{String(value)}</span>
    </span>
  );
}

function renderGridCell(
  col: CommonsColumn,
  cell: CommonsCell | undefined,
  wrapRows: boolean,
  isTitleCol: boolean,
  isCodeCol: boolean,
  locale: Locale,
) {
  if (!cell || (!cell.isBlob && (cell.value === null || cell.value === undefined))) {
    return <span className="data-cell-null">NULL</span>;
  }
  if (cell.isBlob) {
    return <span className="data-cell-blob">BLOB · {formatBytes(cell.blobBytes ?? 0)}</span>;
  }

  const statusPill = renderStatusPill(col.name, cell.value);
  if (statusPill) return statusPill;

  if (typeof cell.value === "number") {
    return <span className="data-cell-num">{String(cell.value)}</span>;
  }

  const str = String(cell.value);
  const parsed = parseJsonValue(str);
  if (parsed) {
    if (parsed.kind === "array") {
      if (parsed.items.length === 0) {
        return <span className="data-cell-null">[]</span>;
      }
      const allShortStrings =
        parsed.items.every((x) => typeof x === "string" && x.length <= 20) &&
        parsed.items.length <= 6;
      if (allShortStrings && /tag/i.test(col.name)) {
        const shown = parsed.items.slice(0, 2);
        const extra = parsed.items.length - shown.length;
        return (
          <span className="data-cell-chips" title={parsed.items.map(String).join(", ")}>
            {shown.map((t, idx) => (
              <span key={`${String(t)}-${idx}`} className="data-chip">
                {String(t)}
              </span>
            ))}
            {extra > 0 && <span className="data-chip-more">+{extra}</span>}
          </span>
        );
      }
      return (
        <span className="data-chip" title={parsed.items.map(String).join(", ")}>
          {tr(`${parsed.items.length} 项`, `${parsed.items.length} items`, locale)}
        </span>
      );
    }

    const keys = Object.keys(parsed.obj);
    if (keys.length === 0) {
      return <span className="data-cell-null">{"{}"}</span>;
    }
    return (
      <span className="data-chip" title={keys.join(", ")}>
        {tr(`${keys.length} 组 · ${keys[0]}`, `${keys.length} keys · ${keys[0]}`, locale)}
      </span>
    );
  }

  if (cell.truncated) {
    const truncSummary = summarizeTruncatedJsonCell(str);
    if (truncSummary) {
      return (
        <span
          className="data-chip"
          title={tr("点击行在底部详情查看完整 JSON", "Click row to inspect full JSON below", locale)}
        >
          {truncSummary.label}
        </span>
      );
    }
  }

  if (isCodeCol) {
    return <span className="data-cell-code">{str}</span>;
  }

  if (wrapRows && isLongTextColumn(col.name, str)) {
    return (
      <div className={`data-cell-clamp${isTitleCol ? " is-primary" : " is-muted"}`}>
        {str}
        {cell.truncated && <span className="data-cell-trunc">…</span>}
      </div>
    );
  }

  return (
    <div className="data-cell-nowrap">
      {str}
      {cell.truncated && <span className="data-cell-trunc">…</span>}
    </div>
  );
}

function renderStructuredObject(obj: Record<string, unknown>, locale: Locale) {
  const entries = Object.entries(obj);
  if (entries.length === 0) {
    return <span className="data-cell-null">{tr("空对象 {}", "Empty object {}", locale)}</span>;
  }
  return (
    <table className="data-metrics-table">
      <tbody>
        {entries.map(([key, val]) => (
          <tr key={key}>
            <th>{key}</th>
            <td>
              {val && typeof val === "object" && !Array.isArray(val) ? (
                <div className="data-metric-pairs">
                  {Object.entries(val as Record<string, unknown>).map(([sk, sv]) => (
                    <span key={sk} className="data-metric-pair">
                      <span className="data-metric-k">{sk}</span>
                      <span className="data-metric-v">
                        {typeof sv === "object" ? JSON.stringify(sv) : String(sv)}
                      </span>
                    </span>
                  ))}
                </div>
              ) : Array.isArray(val) ? (
                <span className="data-cell-json">{val.map(String).join(" · ")}</span>
              ) : (
                <span className="data-cell-num">{String(val)}</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function commonsRowsCacheKey(
  tableName: string,
  q: string,
  sort: string,
  dir: string,
  offset: number,
): string {
  return `${VIEW_CACHE_KEYS.commonsRowsPrefix}${tableName}|${q}|${sort}|${dir}|${offset}`;
}

export function DataView({
  onOpenStorage,
  refreshRevision,
  justUpdated,
  onTableCountChange,
  agents = [],
  projects = [],
  memorySettingsTick, onMemorySettingsConsumed,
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
    <button className="icon-btn" onClick={onOpenStorage} title={L("查看存储空间", "View storage")}
      aria-label={L("查看存储空间", "View storage")}>
      <HardDrive size={15} />
    </button>
  );
  const scopeTabs = <><DataScopeTabs tab={tab} onChange={setTab} />{storageButton}</>;
  if (tab === "memory") return <MemoryView memorySettingsTick={memorySettingsTick} onMemorySettingsConsumed={onMemorySettingsConsumed}
    agents={agents} projects={projects} scopeTabs={scopeTabs}
    onOpenMemberSettings={onOpenMemberSettings} />;
  return (
    <div id="data-panel-commons" role="tabpanel" aria-labelledby="data-tab-commons" className="data-tabpanel">
      <CommonsDataView refreshRevision={refreshRevision} justUpdated={justUpdated}
        onTableCountChange={onTableCountChange} scopeTabs={scopeTabs} />
    </div>);
}

function CommonsDataView({ refreshRevision, justUpdated, onTableCountChange, scopeTabs }:
  Omit<DataViewProps, "onOpenStorage"> & { scopeTabs: ReactNode }) {
  const { L, resolvedLocale } = useI18n();
  const cachedOverview = getCached<CommonsOverview>(VIEW_CACHE_KEYS.commonsOverview) ?? null;
  const initialTable = cachedOverview?.tables[0]?.name ?? "";
  const initialRows = initialTable
    ? getCached<CommonsRowsPage>(commonsRowsCacheKey(initialTable, "", "", "asc", 0)) ?? null
    : null;
  const [overview, setOverview] = useState<CommonsOverview | null>(cachedOverview);
  const [overviewLoading, setOverviewLoading] = useState(!cachedOverview);
  const [overviewErr, setOverviewErr] = useState<string | null>(null);

  const [railOpen, setRailOpen] = useState<boolean>(() => readStoredBool(RAIL_STORAGE_KEY, true));
  const [wrapRows, setWrapRows] = useState<boolean>(() => readStoredBool(WRAP_STORAGE_KEY, true));
  const [tableMenuOpen, setTableMenuOpen] = useState(false);
  const [colsMenuOpen, setColsMenuOpen] = useState(false);
  const [visibleColsByTable, setVisibleColsByTable] = useState<Record<string, Set<string>>>({});

  const [selectedTable, setSelectedTable] = useState<string>(initialTable);
  const [tableFilter, setTableFilter] = useState("");
  const [mode, setMode] = useState<"data" | "schema">("data");

  const [searchInput, setSearchInput] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [sortCol, setSortCol] = useState<string>("");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [offset, setOffset] = useState(0);

  const [rowsPage, setRowsPage] = useState<CommonsRowsPage | null>(initialRows);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsErr, setRowsErr] = useState<string | null>(null);

  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [rowDetail, setRowDetail] = useState<CommonsRowDetail | null>(null);
  const [rowDetailLoading, setRowDetailLoading] = useState(false);
  const [drawerHeight, setDrawerHeight] = useState<number>(DEFAULT_DRAWER_HEIGHT);

  const [rawFields, setRawFields] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [manualSpinning, setManualSpinning] = useState(false);
  const [localUpdatedLabel, setLocalUpdatedLabel] = useState<string | null>(null);

  const copyTimerRef = useRef<number | null>(null);
  const labelTimerRef = useRef<number | null>(null);
  const overviewReqSeqRef = useRef(0);
  const rowsReqSeqRef = useRef(0);
  const detailReqSeqRef = useRef(0);
  const colsAnchorRef = useRef<HTMLDivElement>(null);
  const tableMenuAnchorRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{ startY: number; startH: number } | null>(null);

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

  // Debounce row search query
  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setOffset(0);
    }, 220);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    };
  }, []);

  // Close popovers on outside click
  useEffect(() => {
    if (!colsMenuOpen && !tableMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (colsMenuOpen && colsAnchorRef.current && !colsAnchorRef.current.contains(target)) {
        setColsMenuOpen(false);
      }
      if (tableMenuOpen && tableMenuAnchorRef.current && !tableMenuAnchorRef.current.contains(target)) {
        setTableMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    return () => window.removeEventListener("mousedown", onPointerDown);
  }, [colsMenuOpen, tableMenuOpen]);

  // Drawer resize drag handlers
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const st = dragStateRef.current;
      if (!st) return;
      const next = Math.max(168, Math.min(480, st.startH + (st.startY - e.clientY)));
      setDrawerHeight(next);
    };
    const onUp = () => {
      dragStateRef.current = null;
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  const flashLabel = useCallback((text: string) => {
    setLocalUpdatedLabel(text);
    if (labelTimerRef.current !== null) window.clearTimeout(labelTimerRef.current);
    labelTimerRef.current = window.setTimeout(() => {
      setLocalUpdatedLabel(null);
    }, 2400);
  }, []);

  const loadOverview = useCallback(
    async (silent = false, force = false) => {
      const seq = ++overviewReqSeqRef.current;
      const hasHit = Boolean(getCached<CommonsOverview>(VIEW_CACHE_KEYS.commonsOverview));
      if (!silent && !hasHit) setOverviewLoading(true);
      try {
        const res = await fetchCached(
          VIEW_CACHE_KEYS.commonsOverview,
          () => api.getCommonsOverview(),
          { force },
        );
        if (seq !== overviewReqSeqRef.current) return;
        setOverview(res);
        setOverviewErr(null);
        onTableCountChange?.(res.tables.length);
        if (res.tables.length === 0) {
          setSelectedTable("");
          setRowsPage(null);
          setSelectedRowKey(null);
          setRowDetail(null);
          setRowsErr(null);
        } else {
          setSelectedTable((curr) => {
            if (curr && res.tables.some((t) => t.name === curr)) return curr;
            return res.tables[0]?.name ?? "";
          });
        }
      } catch (e) {
        if (seq !== overviewReqSeqRef.current) return;
        setOverviewErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!silent && seq === overviewReqSeqRef.current) setOverviewLoading(false);
      }
    },
    [onTableCountChange],
  );

  const loadRows = useCallback(
    async (tableName: string, silent = false) => {
      if (!tableName) {
        setRowsPage(null);
        return;
      }
      const seq = ++rowsReqSeqRef.current;
      const cacheKey = commonsRowsCacheKey(
        tableName,
        debouncedQuery,
        sortCol,
        sortCol ? sortDir : "asc",
        offset,
      );
      const hit = getCached<CommonsRowsPage>(cacheKey);
      if (hit) {
        setRowsPage(hit);
        setRowsErr(null);
      } else if (!silent) {
        setRowsLoading(true);
      }
      try {
        const page = await api.getCommonsTableRows(tableName, {
          q: debouncedQuery || undefined,
          sort: sortCol || undefined,
          dir: sortCol ? sortDir : undefined,
          limit: PAGE_SIZE,
          offset,
        });
        setCached(cacheKey, page, {
          bucketPrefix: VIEW_CACHE_KEYS.commonsRowsPrefix,
          maxBucketEntries: 24,
        });
        if (seq !== rowsReqSeqRef.current) return;
        setRowsPage(page);
        setRowsErr(null);
      } catch (e) {
        if (seq !== rowsReqSeqRef.current) return;
        setRowsErr(e instanceof Error ? e.message : String(e));
      } finally {
        if (!silent && seq === rowsReqSeqRef.current) setRowsLoading(false);
      }
    },
    [debouncedQuery, sortCol, sortDir, offset],
  );

  useEffect(() => {
    void loadOverview(false);
  }, [loadOverview]);

  useEffect(() => {
    if (!selectedTable || mode !== "data") return;
    void loadRows(selectedTable, false);
  }, [selectedTable, mode, loadRows]);

  const prevRevRef = useRef(refreshRevision);
  useEffect(() => {
    if (refreshRevision === prevRevRef.current) return;
    prevRevRef.current = refreshRevision;
    void loadOverview(true, true);
    if (selectedTable && mode === "data") {
      void loadRows(selectedTable, true);
    }
    flashLabel(L("刚更新", "Updated"));
  }, [refreshRevision, loadOverview, loadRows, selectedTable, mode, flashLabel, L]);

  const activeTableSummary = useMemo(
    () => overview?.tables.find((t) => t.name === selectedTable) ?? null,
    [overview, selectedTable],
  );

  const rawColumns: CommonsColumn[] = useMemo(
    () => rowsPage?.columns ?? activeTableSummary?.columns ?? [],
    [rowsPage, activeTableSummary],
  );

  const orderedColumns: CommonsColumn[] = useMemo(
    () => orderColumnsForDisplay(rawColumns),
    [rawColumns],
  );

  const keyCols = useMemo(() => identifyKeyColumns(rawColumns), [rawColumns]);

  const colIndexByName = useMemo(() => {
    const map = new Map<string, number>();
    rawColumns.forEach((c, idx) => map.set(c.name, idx));
    return map;
  }, [rawColumns]);

  const visibleColSet = useMemo(() => {
    if (!selectedTable || orderedColumns.length === 0) return new Set<string>();
    const existing = visibleColsByTable[selectedTable];
    if (existing) {
      const valid = new Set([...existing].filter((name) => colIndexByName.has(name)));
      if (valid.size > 0) return valid;
    }
    return readStoredVisibleCols(selectedTable, orderedColumns);
  }, [selectedTable, orderedColumns, visibleColsByTable, colIndexByName]);

  const displayedColumns = useMemo(() => {
    const list = orderedColumns.filter((c) => visibleColSet.has(c.name));
    return list.length > 0 ? list : orderedColumns.slice(0, 1);
  }, [orderedColumns, visibleColSet]);

  const selectedRowIndex = useMemo(() => {
    if (!selectedRowKey || !rowsPage) return -1;
    return rowsPage.rows.findIndex((r) => r.rowKey === selectedRowKey);
  }, [selectedRowKey, rowsPage]);

  const selectedRowFromPage: CommonsRow | null = useMemo(() => {
    if (selectedRowIndex < 0 || !rowsPage) return null;
    return rowsPage.rows[selectedRowIndex] ?? null;
  }, [selectedRowIndex, rowsPage]);

  // Fetch untruncated full row when drawer opens on a rowid table
  useEffect(() => {
    if (!selectedRowKey || !selectedTable || !rowsPage?.hasRowId || mode !== "data") {
      setRowDetail(null);
      setRowDetailLoading(false);
      return;
    }
    if (!/^-?\d+$/.test(selectedRowKey)) {
      setRowDetail(null);
      return;
    }
    const seq = ++detailReqSeqRef.current;
    setRowDetailLoading(true);
    api
      .getCommonsTableRow(selectedTable, selectedRowKey)
      .then((detail) => {
        if (seq !== detailReqSeqRef.current) return;
        setRowDetail(detail);
      })
      .catch(() => {
        if (seq !== detailReqSeqRef.current) return;
        setRowDetail(null);
      })
      .finally(() => {
        if (seq === detailReqSeqRef.current) setRowDetailLoading(false);
      });
  }, [selectedRowKey, selectedTable, rowsPage?.hasRowId, mode, refreshRevision]);

  // Keyboard shortcuts: Esc closes menus first then drawer; ArrowUp/ArrowDown steps rows in drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (colsMenuOpen) {
          setColsMenuOpen(false);
          return;
        }
        if (tableMenuOpen) {
          setTableMenuOpen(false);
          return;
        }
        if (selectedRowKey) {
          setSelectedRowKey(null);
          setRowDetail(null);
        }
        return;
      }

      if (!selectedRowKey || !rowsPage || mode !== "data") return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const nextRow = rowsPage.rows[selectedRowIndex + delta];
        if (nextRow) {
          e.preventDefault();
          setSelectedRowKey(nextRow.rowKey);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [colsMenuOpen, tableMenuOpen, selectedRowKey, rowsPage, selectedRowIndex, mode]);

  const handleSelectTable = (name: string) => {
    setTableMenuOpen(false);
    setColsMenuOpen(false);
    if (name === selectedTable) return;
    setSelectedTable(name);
    setSearchInput("");
    setDebouncedQuery("");
    setSortCol("");
    setSortDir("asc");
    setOffset(0);
    setSelectedRowKey(null);
    setRowDetail(null);
    setRowsErr(null);
  };

  const handleToggleColumn = (colName: string) => {
    if (!selectedTable) return;
    const next = new Set(visibleColSet);
    if (next.has(colName)) {
      if (next.size <= 1) return;
      next.delete(colName);
    } else {
      next.add(colName);
    }
    writeStoredVisibleCols(selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [selectedTable]: next }));
  };

  const handleSelectAllCols = () => {
    if (!selectedTable) return;
    const next = new Set(orderedColumns.map((c) => c.name));
    writeStoredVisibleCols(selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [selectedTable]: next }));
  };

  const handleResetDefaultCols = () => {
    if (!selectedTable) return;
    const next = pickDefaultVisibleCols(orderedColumns);
    writeStoredVisibleCols(selectedTable, next);
    setVisibleColsByTable((prev) => ({ ...prev, [selectedTable]: next }));
  };

  const handleSort = (colName: string) => {
    if (sortCol === colName) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(colName);
      setSortDir("asc");
    }
    setOffset(0);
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
      await loadOverview(true, true);
      if (selectedTable && mode === "data") {
        await loadRows(selectedTable, true);
      }
      flashLabel(L("已同步最新", "Up to date"));
    } finally {
      window.setTimeout(() => setManualSpinning(false), 320);
    }
  };

  const { filteredTables, filteredViews } = useMemo(() => {
    const list = overview?.tables ?? [];
    const q = tableFilter.trim().toLowerCase();
    const matched = q ? list.filter((t) => t.name.toLowerCase().includes(q)) : list;
    return {
      filteredTables: matched.filter((t) => t.type === "table"),
      filteredViews: matched.filter((t) => t.type === "view"),
    };
  }, [overview, tableFilter]);

  const livePillText =
    localUpdatedLabel ?? (justUpdated ? L("刚更新", "Updated") : L("自动同步中", "Live sync"));
  const livePillActive = Boolean(localUpdatedLabel || justUpdated);

  if (overviewLoading && !overview) {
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

  if (overviewErr && !overview) {
    return (
      <div className="data-island">
        <div className="data-topbar">
          <div className="data-topbar-left">
            {scopeTabs}
          </div>
          <div className="data-topbar-right">
            <button
              type="button"
              className="icon-btn"
              title={L("重试", "Retry")}
              onClick={() => void loadOverview(false)}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
        <div className="data-error-banner">
          {L(`读取共享库失败：${overviewErr}`, `Failed to load Shared DB: ${overviewErr}`)}
        </div>
      </div>
    );
  }

  if (!overview || !overview.exists || overview.tables.length === 0) {
    const displayPath = tildePath(overview?.path) || "~/.clowder-l/clowder.db.commons/workspace.db";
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
              className={`icon-btn data-refresh-btn${manualSpinning ? " is-spinning" : ""}`}
              title={L("立即刷新", "Refresh now")}
              aria-label={L("立即刷新", "Refresh now")}
              onClick={() => void handleManualRefresh()}
            >
              <RefreshCw size={14} />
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
            onClick={() => handleCopy("db-path", overview?.path || displayPath)}
          >
            <span>{displayPath}</span>
            <Copy size={12} />
            {copiedKey === "db-path" && (
              <span style={{ color: "var(--green)" }}>{L("已复制", "Copied")}</span>
            )}
          </button>
        </div>
      </div>
    );
  }

  const drawerOpen = mode === "data" && Boolean(selectedRowKey && (rowDetail || selectedRowFromPage));
  const drawerCols: CommonsColumn[] =
    rowDetail?.columns ?? rowsPage?.columns ?? activeTableSummary?.columns ?? [];
  const drawerCells: CommonsCell[] = rowDetail?.cells ?? selectedRowFromPage?.cells ?? [];

  const getCellByColName = (name?: string): CommonsCell | undefined => {
    if (!name) return undefined;
    const idx = drawerCols.findIndex((c) => c.name === name);
    return idx >= 0 ? drawerCells[idx] : undefined;
  };

  const drawerCodeCell = getCellByColName(keyCols.codeCol);
  const drawerCodeLabel =
    drawerCodeCell?.value !== null && drawerCodeCell?.value !== undefined
      ? keyCols.codeCol === "id"
        ? `#${String(drawerCodeCell.value)}`
        : String(drawerCodeCell.value)
      : selectedRowKey
        ? `#${selectedRowKey}`
        : "";
  const drawerStatusCell = getCellByColName(keyCols.statusCol);
  const drawerTitleCell = getCellByColName(keyCols.titleCol);
  const drawerTitleText =
    drawerTitleCell?.value !== null && drawerTitleCell?.value !== undefined
      ? String(drawerTitleCell.value)
      : "";

  const { scalarFields, richFields } = classifyDrawerFields(drawerCols, drawerCells);

  const totalRows = rowsPage?.totalRows ?? 0;
  const currentPage = Math.floor(offset / PAGE_SIZE) + 1;
  const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  const rangeStart = totalRows === 0 ? 0 : offset + 1;
  const rangeEnd = Math.min(offset + (rowsPage?.rows.length ?? 0), totalRows);

  return (
    <div className="data-island">
      <div className="data-layout">
        {/* Collapsible Left Rail: Tables & Views */}
        {railOpen && (
          <aside className="data-rail" aria-label={L("数据表列表", "Tables list")}>
            <div className="data-rail-head">
              <span className="data-title">{L("数据表", "Tables")}</span>
              <span className="data-meta">
                {L(`${overview.tables.length} 项`, `${overview.tables.length}`)}
              </span>
            </div>

            <div className="data-rail-search">
              <div className="data-search-box">
                <Search size={13} />
                <input
                  value={tableFilter}
                  onChange={(e) => setTableFilter(e.target.value)}
                  placeholder={L("筛选表名...", "Filter tables…")}
                  aria-label={L("筛选表名", "Filter tables")}
                />
                {tableFilter && (
                  <button
                    type="button"
                    className="data-search-clear"
                    title={L("清空", "Clear")}
                    onClick={() => setTableFilter("")}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            </div>

            <div className="data-rail-list">
              {filteredTables.length > 0 && (
                <>
                  <div className="data-group-label">
                    <span>{L("表", "Tables")}</span>
                    <span>{filteredTables.length}</span>
                  </div>
                  {filteredTables.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      className={`data-table-item${t.name === selectedTable ? " is-selected" : ""}`}
                      onClick={() => handleSelectTable(t.name)}
                      title={
                        t.error
                          ? L(`${t.name}（读取异常：${t.error}）`, `${t.name} (Read error: ${t.error})`)
                          : L(`${t.name}（${t.rowCount} 行）`, `${t.name} (${t.rowCount} rows)`)
                      }
                    >
                      <Table2 size={14} strokeWidth={1.8} />
                      <span className="data-table-name">{t.name}</span>
                      <span className={`data-table-count${t.rowCount < 0 ? " is-err" : ""}`}>
                        {t.rowCount < 0 ? "!" : t.rowCount}
                      </span>
                    </button>
                  ))}
                </>
              )}

              {filteredViews.length > 0 && (
                <>
                  <div className="data-group-label">
                    <span>{L("视图", "Views")}</span>
                    <span>{filteredViews.length}</span>
                  </div>
                  {filteredViews.map((t) => (
                    <button
                      key={t.name}
                      type="button"
                      className={`data-table-item${t.name === selectedTable ? " is-selected" : ""}`}
                      onClick={() => handleSelectTable(t.name)}
                      title={
                        t.error
                          ? L(`${t.name}（视图异常：${t.error}）`, `${t.name} (View error: ${t.error})`)
                          : L(`${t.name}（${t.rowCount} 行）`, `${t.name} (${t.rowCount} rows)`)
                      }
                    >
                      <Eye size={14} strokeWidth={1.8} />
                      <span className="data-table-name">{t.name}</span>
                      <span className={`data-table-count${t.rowCount < 0 ? " is-err" : ""}`}>
                        {t.rowCount < 0 ? "!" : t.rowCount}
                      </span>
                    </button>
                  ))}
                </>
              )}

              {filteredTables.length === 0 && filteredViews.length === 0 && (
                <div className="data-rail-empty">{L("无匹配的数据表", "No matching tables")}</div>
              )}
            </div>

            <div className="data-rail-foot" title={overview.path}>
              <span>workspace.db · {formatBytes(overview.sizeBytes)}</span>
              {overview.updatedAt && (
                <span>
                  {L(
                    `最近写入 · ${formatUpdatedTime(overview.updatedAt)}`,
                    `Updated · ${formatUpdatedTime(overview.updatedAt)}`,
                  )}
                </span>
              )}
            </div>
          </aside>
        )}

        {/* Main Area: Toolbar + Enhanced Grid + Bottom Drawer */}
        <section className="data-main" aria-label={L("数据内容", "Table content")}>
          <div className="data-topbar">
            <div className="data-topbar-left">
              {scopeTabs}
              <button
                type="button"
                className={`icon-btn${railOpen ? " is-on" : ""}`}
                title={railOpen ? L("收起数据表目录", "Hide tables sidebar") : L("展开数据表目录", "Show tables sidebar")}
                aria-label={railOpen ? L("收起数据表目录", "Hide tables sidebar") : L("展开数据表目录", "Show tables sidebar")}
                onClick={() => setRailOpen((v) => !v)}
              >
                <PanelLeft size={15} />
              </button>

              {railOpen ? (
                <span className="data-title-code" title={selectedTable}>
                  {selectedTable}
                </span>
              ) : (
                <div className="data-popover-anchor" ref={tableMenuAnchorRef}>
                  <button
                    type="button"
                    className="data-table-picker-btn"
                    onClick={() => setTableMenuOpen((v) => !v)}
                    title={L("切换数据表", "Switch table")}
                  >
                    <span className="data-title-code">{selectedTable}</span>
                    <ChevronDown size={13} />
                  </button>
                  {tableMenuOpen && (
                    <div className="data-popover-panel data-table-popover">
                      {overview.tables.map((t) => (
                        <button
                          key={t.name}
                          type="button"
                          className={`data-col-check-row${t.name === selectedTable ? " is-active" : ""}`}
                          onClick={() => handleSelectTable(t.name)}
                        >
                          <span className="data-table-name">{t.name}</span>
                          <span className="data-table-count">{t.rowCount < 0 ? "!" : t.rowCount}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeTableSummary && (
                <span className="data-meta">
                  {activeTableSummary.rowCount >= 0
                    ? L(`${activeTableSummary.rowCount} 行`, `${activeTableSummary.rowCount} rows`)
                    : L("异常", "Error")}
                </span>
              )}

              <div className="data-mode-seg" role="tablist" aria-label={L("视图模式", "View mode")}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "data"}
                  className={mode === "data" ? "is-active" : ""}
                  onClick={() => setMode("data")}
                >
                  {L("数据", "Data")}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "schema"}
                  className={mode === "schema" ? "is-active" : ""}
                  onClick={() => setMode("schema")}
                >
                  {L("结构", "Schema")}
                </button>
              </div>
            </div>

            <div className="data-topbar-right">
              {mode === "data" && (
                <>
                  <div className="data-search-box">
                    <Search size={13} />
                    <input
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                      placeholder={L("搜本表内容...", "Search rows…")}
                      aria-label={L("搜本表内容", "Search rows")}
                    />
                    {searchInput && (
                      <button
                        type="button"
                        className="data-search-clear"
                        title={L("清空搜索", "Clear search")}
                        onClick={() => {
                          setSearchInput("");
                          setDebouncedQuery("");
                          setOffset(0);
                        }}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>

                  <div className="data-mode-seg" role="group" aria-label={L("行高显示", "Row density")}>
                    <button
                      type="button"
                      className={!wrapRows ? "is-active" : ""}
                      onClick={() => setWrapRows(false)}
                      title={L("单行紧凑显示", "Single-line compact view")}
                    >
                      {L("紧凑", "Compact")}
                    </button>
                    <button
                      type="button"
                      className={wrapRows ? "is-active" : ""}
                      onClick={() => setWrapRows(true)}
                      title={L("长文本双行折行显示", "Wrap long text across two lines")}
                    >
                      {L("双行折行", "Wrap")}
                    </button>
                  </div>

                  <div className="data-popover-anchor" ref={colsAnchorRef}>
                    <button
                      type="button"
                      className={`data-cols-btn${colsMenuOpen ? " is-on" : ""}`}
                      onClick={() => setColsMenuOpen((v) => !v)}
                      title={L("勾选要显示的列", "Choose visible columns")}
                    >
                      <Columns3 size={13} />
                      <span>
                        {L(
                          `列 ${displayedColumns.length}/${orderedColumns.length}`,
                          `Cols ${displayedColumns.length}/${orderedColumns.length}`,
                        )}
                      </span>
                    </button>

                    {colsMenuOpen && (
                      <div className="data-popover-panel" role="dialog" aria-label={L("列显示设置", "Column visibility")}>
                        <div className="data-popover-head">
                          <span>{L("显隐字段", "Columns")}</span>
                          <div className="data-popover-actions">
                            <button type="button" className="data-mini-btn" onClick={handleResetDefaultCols}>
                              {L("默认", "Default")}
                            </button>
                            <button type="button" className="data-mini-btn" onClick={handleSelectAllCols}>
                              {L("全选", "All")}
                            </button>
                          </div>
                        </div>
                        <div className="data-popover-list">
                          {orderedColumns.map((col) => {
                            const checked = visibleColSet.has(col.name);
                            return (
                              <button
                                key={col.name}
                                type="button"
                                className="data-col-check-row"
                                onClick={() => handleToggleColumn(col.name)}
                              >
                                <span className="data-col-check-label">
                                  <span className="data-col-check-name">{col.name}</span>
                                  {col.type && <span className="data-th-type">{col.type}</span>}
                                </span>
                                <span className={`data-check-box${checked ? " is-checked" : ""}`}>
                                  {checked && <Check size={10} strokeWidth={2.6} />}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}

              <span
                className={`data-live-pill${livePillActive ? " is-updated" : ""}`}
                title={L("监听 workspace.db 变更自动刷新", "Watches workspace.db for live updates")}
              >
                <span className="data-live-dot" />
                <span>{livePillText}</span>
              </span>

              <button
                type="button"
                className={`icon-btn data-refresh-btn${manualSpinning ? " is-spinning" : ""}`}
                title={L("立即刷新", "Refresh now")}
                aria-label={L("立即刷新", "Refresh now")}
                onClick={() => void handleManualRefresh()}
              >
                <RefreshCw size={14} />
              </button>
            </div>
          </div>

          {mode === "schema" && activeTableSummary ? (
            <div className="data-schema-wrap">
              <div className="data-schema-head">
                <h4 className="data-schema-title">
                  {L(
                    `字段清单（${activeTableSummary.columns.length} 列）`,
                    `Columns (${activeTableSummary.columns.length})`,
                  )}
                </h4>
              </div>
              <table className="data-schema-cols">
                <thead>
                  <tr>
                    <th>{L("列名", "Column")}</th>
                    <th>{L("类型", "Type")}</th>
                    <th>{L("主键", "Primary Key")}</th>
                    <th>{L("约束", "Nullable")}</th>
                    <th>{L("默认值", "Default")}</th>
                  </tr>
                </thead>
                <tbody>
                  {activeTableSummary.columns.map((c) => (
                    <tr key={c.name}>
                      <td>
                        <span className="data-cell-num">{c.name}</span>
                      </td>
                      <td>
                        <span className="data-type-tag">{c.type || "ANY"}</span>
                      </td>
                      <td>
                        {c.pk ? (
                          <span className="data-pk-tag">PK</span>
                        ) : (
                          <span className="data-cell-null">—</span>
                        )}
                      </td>
                      <td>
                        {c.notNull ? (
                          "NOT NULL"
                        ) : (
                          <span className="data-cell-null">{L("可空", "Nullable")}</span>
                        )}
                      </td>
                      <td>
                        {c.defaultValue ? (
                          <span className="data-cell-json">{c.defaultValue}</span>
                        ) : (
                          <span className="data-cell-null">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="data-schema-head">
                <h4 className="data-schema-title">{L("建表定义（sqlite_schema）", "DDL (sqlite_schema)")}</h4>
                {activeTableSummary.ddl && (
                  <button
                    type="button"
                    className="data-mini-btn"
                    onClick={() => handleCopy(`ddl::${activeTableSummary.name}`, activeTableSummary.ddl)}
                  >
                    {copiedKey === `ddl::${activeTableSummary.name}`
                      ? L("已复制", "Copied")
                      : L("复制 SQL", "Copy SQL")}
                  </button>
                )}
              </div>
              <pre className="data-ddl-block">
                {activeTableSummary.ddl || L("-- 无 DDL 定义", "-- No DDL available")}
              </pre>
            </div>
          ) : rowsErr ? (
            <div className="data-error-banner">
              {L(`读取表「${selectedTable}」失败：${rowsErr}`, `Failed to load table “${selectedTable}”: ${rowsErr}`)}
            </div>
          ) : (
            <>
              <div className="data-table-scroll">
                <table className="data-grid">
                  <thead>
                    <tr>
                      {displayedColumns.map((col, idx) => {
                        const isSorted = sortCol === col.name;
                        return (
                          <th
                            key={col.name}
                            className={idx === 0 ? "data-sticky-col" : undefined}
                            onClick={() => handleSort(col.name)}
                          >
                            <span className="data-th-inner">
                              <span>{col.name}</span>
                              {col.type && <span className="data-th-type">{col.type}</span>}
                              {isSorted &&
                                (sortDir === "asc" ? (
                                  <ChevronUp size={12} />
                                ) : (
                                  <ChevronDown size={12} />
                                ))}
                            </span>
                          </th>
                        );
                      })}
                    </tr>
                  </thead>
                  <tbody>
                    {rowsLoading && !rowsPage ? (
                      <tr>
                        <td
                          colSpan={Math.max(1, displayedColumns.length)}
                          className="data-table-empty-cell"
                        >
                          {L("正在加载…", "Loading…")}
                        </td>
                      </tr>
                    ) : !rowsPage || rowsPage.rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={Math.max(1, displayedColumns.length)}
                          className="data-table-empty-cell"
                        >
                          {debouncedQuery
                            ? L(`没有匹配「${debouncedQuery}」的记录`, `No rows matching “${debouncedQuery}”`)
                            : L("当前表暂无记录", "No rows in this table")}
                        </td>
                      </tr>
                    ) : (
                      rowsPage.rows.map((row) => {
                        const isSelected = selectedRowKey === row.rowKey;
                        return (
                          <tr
                            key={row.rowKey}
                            className={`data-row${isSelected ? " is-selected" : ""}`}
                            onClick={() => {
                              if (isSelected) {
                                setSelectedRowKey(null);
                                setRowDetail(null);
                              } else {
                                setSelectedRowKey(row.rowKey);
                              }
                            }}
                          >
                            {displayedColumns.map((col, idx) => {
                              const rawIdx = colIndexByName.get(col.name) ?? -1;
                              const cell = rawIdx >= 0 ? row.cells[rawIdx] : undefined;
                              return (
                                <td
                                  key={col.name}
                                  className={idx === 0 ? "data-sticky-col" : undefined}
                                >
                                  {renderGridCell(
                                    col,
                                    cell,
                                    wrapRows,
                                    col.name === keyCols.titleCol,
                                    col.name === keyCols.codeCol,
                                    resolvedLocale,
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Bottom Record Detail Drawer */}
              {drawerOpen && (
                <section
                  className="data-drawer"
                  style={{ height: `${drawerHeight}px` }}
                  aria-label={L("记录详情", "Row details")}
                >
                  <div
                    className="data-drawer-resizer"
                    title={L("上下拖拽调整详情高度", "Drag to resize detail drawer")}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      dragStateRef.current = { startY: e.clientY, startH: drawerHeight };
                    }}
                  />
                  <div className="data-drawer-head">
                    <div className="data-drawer-head-left">
                      <span className="data-drawer-code">{drawerCodeLabel}</span>
                      {keyCols.statusCol &&
                        drawerStatusCell &&
                        renderStatusPill(keyCols.statusCol, drawerStatusCell.value)}
                      {drawerTitleText && (
                        <span className="data-drawer-subtitle" title={drawerTitleText}>
                          {drawerTitleText}
                        </span>
                      )}
                    </div>

                    <div className="data-drawer-head-right">
                      <button
                        type="button"
                        className="data-mini-btn"
                        disabled={selectedRowIndex <= 0}
                        title={L("上一条（↑）", "Previous row (↑)")}
                        onClick={() => {
                          const prev = rowsPage?.rows[selectedRowIndex - 1];
                          if (prev) setSelectedRowKey(prev.rowKey);
                        }}
                      >
                        <ChevronUp size={12} />
                        <span>{L("上一条", "Prev")}</span>
                      </button>
                      <button
                        type="button"
                        className="data-mini-btn"
                        disabled={!rowsPage || selectedRowIndex >= rowsPage.rows.length - 1}
                        title={L("下一条（↓）", "Next row (↓)")}
                        onClick={() => {
                          const next = rowsPage?.rows[selectedRowIndex + 1];
                          if (next) setSelectedRowKey(next.rowKey);
                        }}
                      >
                        <ChevronDown size={12} />
                        <span>{L("下一条", "Next")}</span>
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        title={L("关闭详情（Esc）", "Close details (Esc)")}
                        aria-label={L("关闭详情", "Close details")}
                        onClick={() => {
                          setSelectedRowKey(null);
                          setRowDetail(null);
                        }}
                      >
                        <X size={15} />
                      </button>
                    </div>
                  </div>

                  <div className="data-drawer-body">
                    {rowDetailLoading && !rowDetail && (
                      <div className="data-field-note">{L("正在读取完整字段…", "Loading full row…")}</div>
                    )}

                    {scalarFields.length > 0 && (
                      <div className="data-meta-strip">
                        {scalarFields.map(({ col, cell }) => {
                          const isNull =
                            !cell || (!cell.isBlob && (cell.value === null || cell.value === undefined));
                          const statusEl = !isNull ? renderStatusPill(col.name, cell?.value) : null;
                          return (
                            <div key={col.name} className="data-meta-kv">
                              <span className="data-meta-k">{col.name}</span>
                              {isNull ? (
                                <span className="data-cell-null">NULL</span>
                              ) : statusEl ? (
                                statusEl
                              ) : (
                                <span className="data-meta-v">{String(cell?.value)}</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {richFields.length > 0 && (
                      <div className="data-drawer-grid">
                        {richFields.map(({ col, cell, parsedJson, isMd }) => {
                          const fieldKey = `${selectedTable}::${selectedRowKey}::${col.name}`;
                          if (cell?.isBlob) {
                            return (
                              <div key={col.name} className="data-detail-card">
                                <div className="data-field-head">
                                  <span className="data-field-name">{col.name}</span>
                                </div>
                                <div className="data-field-val">
                                  <span className="data-cell-blob">
                                    {L(
                                      `二进制 BLOB · ${formatBytes(cell.blobBytes ?? 0)}（只读省略内容）`,
                                      `Binary BLOB · ${formatBytes(cell.blobBytes ?? 0)} (content omitted)`,
                                    )}
                                  </span>
                                </div>
                              </div>
                            );
                          }

                          const rawStr = String(cell?.value ?? "");
                          const showRaw = Boolean(rawFields[fieldKey]);
                          const copyVal = parsedJson ? parsedJson.pretty : rawStr;

                          return (
                            <div key={col.name} className="data-detail-card">
                              <div className="data-field-head">
                                <span className="data-field-name">{col.name}</span>
                                <div className="data-field-actions">
                                  {(parsedJson || isMd) && (
                                    <button
                                      type="button"
                                      className={`data-mini-btn${showRaw ? " is-on" : ""}`}
                                      onClick={() =>
                                        setRawFields((prev) => ({
                                          ...prev,
                                          [fieldKey]: !prev[fieldKey],
                                        }))
                                      }
                                    >
                                      {showRaw
                                        ? isMd
                                          ? L("渲染", "Rendered")
                                          : L("可视化", "Formatted")
                                        : L("原文", "Raw")}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="data-mini-btn"
                                    onClick={() => handleCopy(fieldKey, copyVal)}
                                  >
                                    {copiedKey === fieldKey ? L("已复制", "Copied") : L("复制", "Copy")}
                                  </button>
                                </div>
                              </div>

                              {parsedJson && !showRaw ? (
                                parsedJson.kind === "array" ? (
                                  parsedJson.items.length === 0 ? (
                                    <span className="data-cell-null">[]</span>
                                  ) : (
                                    <div className="data-chips-wrap">
                                      {parsedJson.items.map((item, idx) => (
                                        <span key={idx} className="data-chip">
                                          {typeof item === "object" ? JSON.stringify(item) : String(item)}
                                        </span>
                                      ))}
                                    </div>
                                  )
                                ) : (
                                  renderStructuredObject(parsedJson.obj, resolvedLocale)
                                )
                              ) : parsedJson && showRaw ? (
                                <pre className="data-field-pre">{parsedJson.pretty}</pre>
                              ) : isMd && !showRaw ? (
                                <div className="data-field-md">
                                  <MarkdownContent content={rawStr} compact />
                                </div>
                              ) : isMd && showRaw ? (
                                <pre className="data-field-pre">{rawStr}</pre>
                              ) : (
                                <div className="data-field-val">{rawStr}</div>
                              )}

                              {cell?.truncated && (
                                <div className="data-field-note">
                                  {L(
                                    `内容超长，已截断展示（原文约 ${cell.charCount?.toLocaleString(formatLocaleTag(resolvedLocale))} 字符）`,
                                    `Truncated preview (~${cell.charCount?.toLocaleString(formatLocaleTag(resolvedLocale))} chars total)`,
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </section>
              )}

              <div className="data-footer">
                <span>
                  {totalRows === 0
                    ? L("共 0 行", "0 rows")
                    : L(`显示 ${rangeStart}–${rangeEnd} / 共 ${totalRows} 行`, `Showing ${rangeStart}–${rangeEnd} of ${totalRows} rows`)}
                  {debouncedQuery && rowsPage
                    ? L(`（全表 ${rowsPage.tableRows} 行）`, ` (${rowsPage.tableRows} total)`)
                    : ""}
                  {L(" · 首列冻结 · 点击行展开底部详情", " · First column pinned · Click row for details")}
                </span>
                <div className="data-pager">
                  <button
                    type="button"
                    className="data-pager-btn"
                    disabled={offset <= 0}
                    onClick={() => setOffset((o) => Math.max(0, o - PAGE_SIZE))}
                  >
                    {L("上一页", "Previous")}
                  </button>
                  <span>
                    {currentPage} / {totalPages}
                  </span>
                  <button
                    type="button"
                    className="data-pager-btn"
                    disabled={offset + PAGE_SIZE >= totalRows}
                    onClick={() => setOffset((o) => o + PAGE_SIZE)}
                  >
                    {L("下一页", "Next")}
                  </button>
                </div>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
