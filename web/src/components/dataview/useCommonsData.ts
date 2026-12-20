import { useCallback, useEffect, useRef, useState } from "react";
import { api, type CommonsOverview, type CommonsRowDetail, type CommonsRowsPage } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { commonsRowsCacheKey, PAGE_SIZE } from "./dataCellRenderers";

export interface UseCommonsDataArgs {
  mode: "data" | "schema";
  refreshRevision: number;
  onTableCountChange?: (count: number) => void;
  onFlashLabel: (text: string) => void;
}

export function useCommonsData({
  mode,
  refreshRevision,
  onTableCountChange,
  onFlashLabel,
}: UseCommonsDataArgs) {
  const { L } = useI18n();
  const cachedOverview = getCached<CommonsOverview>(VIEW_CACHE_KEYS.commonsOverview) ?? null;
  const initialTable = cachedOverview?.tables[0]?.name ?? "";
  const initialRows = initialTable
    ? getCached<CommonsRowsPage>(commonsRowsCacheKey(initialTable, "", "", "asc", 0)) ?? null
    : null;

  const [overview, setOverview] = useState<CommonsOverview | null>(cachedOverview);
  const [overviewLoading, setOverviewLoading] = useState(!cachedOverview);
  const [overviewErr, setOverviewErr] = useState<string | null>(null);

  const [selectedTable, setSelectedTable] = useState<string>(initialTable);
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

  const overviewReqSeqRef = useRef(0);
  const rowsReqSeqRef = useRef(0);
  const detailReqSeqRef = useRef(0);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebouncedQuery(searchInput.trim());
      setOffset(0);
    }, 220);
    return () => window.clearTimeout(id);
  }, [searchInput]);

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
    onFlashLabel(L("刚更新", "Updated"));
  }, [refreshRevision, loadOverview, loadRows, selectedTable, mode, onFlashLabel, L]);

  useEffect(() => {
    if (!selectedRowKey || !selectedTable || !rowsPage?.hasRowId || mode !== "data") {
      detailReqSeqRef.current++;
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

  const selectTable = useCallback(
    (name: string) => {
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
    },
    [selectedTable],
  );

  const toggleSort = useCallback(
    (colName: string) => {
      if (sortCol === colName) {
        setSortDir((d) => (d === "asc" ? "desc" : "asc"));
      } else {
        setSortCol(colName);
        setSortDir("asc");
      }
      setOffset(0);
    },
    [sortCol],
  );

  const selectRow = useCallback((rowKey: string | null) => {
    setSelectedRowKey(rowKey);
    if (rowKey === null) setRowDetail(null);
  }, []);

  return {
    overview,
    overviewLoading,
    overviewErr,
    selectedTable,
    searchInput,
    setSearchInput,
    debouncedQuery,
    setDebouncedQuery,
    sortCol,
    sortDir,
    offset,
    setOffset,
    rowsPage,
    rowsLoading,
    rowsErr,
    selectedRowKey,
    rowDetail,
    rowDetailLoading,
    loadOverview,
    loadRows,
    selectTable,
    toggleSort,
    selectRow,
  };
}
