import { Check, Copy, Maximize2, Table2 } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useI18n } from "../../lib/i18n";
import { LightboxShell } from "./MediaLightbox";
import {
  extractTableFromElement,
  serializeTableMarkdown,
  serializeTableTsv,
} from "./tableSerialize";

interface TableBlockProps {
  children: ReactNode;
}

export const TableBlock = memo(function TableBlock({ children }: TableBlockProps) {
  const { L } = useI18n();
  const wrapRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const copyTimerRef = useRef<number | null>(null);

  const [scrollState, setScrollState] = useState<{ left: boolean; right: boolean }>({
    left: false,
    right: false,
  });
  const [copiedKind, setCopiedKind] = useState<"md" | "tsv" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [dims, setDims] = useState<{ cols: number; rows: number }>({ cols: 0, rows: 0 });

  const updateScrollState = useCallback(() => {
    const el = wrapRef.current;
    if (!el) return;
    const left = el.scrollLeft > 2;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
    setScrollState((prev) =>
      prev.left === left && prev.right === right ? prev : { left, right },
    );
  }, []);

  useEffect(() => {
    const wrap = wrapRef.current;
    const tbl = tableRef.current;
    if (!wrap) return;
    updateScrollState();
    const ro = new ResizeObserver(updateScrollState);
    ro.observe(wrap);
    if (tbl) ro.observe(tbl);
    return () => ro.disconnect();
  }, [updateScrollState, children]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback((kind: "md" | "tsv") => {
    const tbl = tableRef.current;
    if (!tbl) return;
    const extracted = extractTableFromElement(tbl);
    const text =
      kind === "tsv"
        ? serializeTableTsv(extracted)
        : serializeTableMarkdown(extracted);
    if (!text) return;
    void navigator.clipboard?.writeText(text);
    setCopiedKind(kind);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedKind(null);
      copyTimerRef.current = null;
    }, 1200);
  }, []);

  const handleOpenExpanded = useCallback(() => {
    const tbl = tableRef.current;
    if (tbl) {
      const extracted = extractTableFromElement(tbl);
      const colCount = Math.max(
        extracted.headers.length,
        ...extracted.rows.map((r) => r.length),
      );
      setDims({ cols: colCount, rows: extracted.rows.length });
    }
    setExpanded(true);
  }, []);

  const outerCls = [
    "md-table-outer",
    scrollState.left ? "is-scroll-left" : "",
    scrollState.right ? "is-scroll-right" : "",
    copiedKind ? "is-copied-visible" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className={outerCls}>
      <div className="md-table-actions" role="toolbar" aria-label={L("表格操作", "Table actions")}>
        <button
          type="button"
          className={`md-head-btn${copiedKind === "md" ? " is-copied" : ""}`}
          onClick={() => handleCopy("md")}
          title={L("复制为 Markdown", "Copy as Markdown")}
        >
          {copiedKind === "md" ? <Check size={12} /> : <Copy size={12} />}
          <span>{copiedKind === "md" ? L("已复制", "Copied") : L("复制", "Copy")}</span>
        </button>
        <button
          type="button"
          className="md-head-btn"
          onClick={handleOpenExpanded}
          title={L("展开看全表", "Expand full table")}
        >
          <Maximize2 size={12} />
        </button>
      </div>

      <div ref={wrapRef} className="md-table-wrap" onScroll={updateScrollState}>
        <table ref={tableRef}>{children}</table>
      </div>

      {expanded && (
        <LightboxShell
          size="table"
          onClose={() => setExpanded(false)}
          title={
            <div className="md-file-modal-title">
              <Table2 size={14} className="md-table-modal-ico" />
              <span className="md-lightbox-title">{L("表格预览", "Table Preview")}</span>
              {dims.cols > 0 && (
                <span className="md-file-modal-meta">
                  {L(
                    `${dims.cols} 列 · ${dims.rows} 行`,
                    `${dims.cols} ${dims.cols === 1 ? "col" : "cols"} · ${dims.rows} ${dims.rows === 1 ? "row" : "rows"}`,
                  )}
                </span>
              )}
            </div>
          }
          controls={
            <>
              <button
                type="button"
                className={`md-head-btn${copiedKind === "md" ? " is-copied" : ""}`}
                onClick={() => handleCopy("md")}
                title={L("复制为 Markdown", "Copy as Markdown")}
              >
                {copiedKind === "md" ? <Check size={12} /> : <Copy size={12} />}
                <span>
                  {copiedKind === "md" ? L("已复制", "Copied") : L("复制 Markdown", "Copy Markdown")}
                </span>
              </button>
              <button
                type="button"
                className={`md-head-btn${copiedKind === "tsv" ? " is-copied" : ""}`}
                onClick={() => handleCopy("tsv")}
                title={L(
                  "复制为制表符分隔文本（可直接粘贴至 Excel / Numbers）",
                  "Copy as tab-separated values (paste into Excel / Numbers)",
                )}
              >
                {copiedKind === "tsv" ? <Check size={12} /> : <Copy size={12} />}
                <span>
                  {copiedKind === "tsv" ? L("已复制", "Copied") : L("复制 TSV", "Copy TSV")}
                </span>
              </button>
            </>
          }
        >
          <div className="md-table-modal-stage md-root">
            <table>{children}</table>
          </div>
        </LightboxShell>
      )}
    </div>
  );
});
