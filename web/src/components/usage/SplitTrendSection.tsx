import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Agent, UsageLedgerResponse } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  bucketTime,
  bucketTotal,
  labelIndices,
  trendSeries,
  trendTicks,
  type TrendMetric,
} from "../../lib/usageTrend";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import {
  SERIES_PALETTE,
  fmtExact,
  fmtMoney,
  fmtNum,
  type SplitBy,
  type TrendStyle,
} from "./usageFormat";

export interface SplitTrendSectionProps {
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
}

export function SplitTrendSection({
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
}: SplitTrendSectionProps) {
  const { L } = useI18n();
  const buckets = ledger.buckets;
  const series = useMemo(
    () =>
      trendSeries(ledger.series, metric).map((s, i) => ({
        ...s,
        color: s.color || SERIES_PALETTE[i % SERIES_PALETTE.length],
      })),
    [ledger.series, metric],
  );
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

  const ticks = useMemo(
    () =>
      trendTicks(
        buckets.map((b) => bucketTotal(b, metric)),
        style === "line" ? series.map((s) => s.points) : [],
        metric !== "cost",
      ),
    [buckets, metric, series, style],
  );
  const format = (v: number) =>
    metric === "cost"
      ? fmtMoney(v, currency, usdToCny)
      : metric === "tokens"
        ? fmtNum(v)
        : fmtExact(v);
  const axis = (v: number) => (metric === "cost" ? format(v) : fmtNum(v));
  const left = Math.max(42, ...ticks.map((t) => axis(t).length * 7 + 10));
  const width = Math.max(1, size.width - left - 6);
  const bottom = Math.max(10, size.height - 22);
  const slot = width / buckets.length;
  const bar = Math.min(28, slot * 0.72);
  const x = (i: number) => left + slot * (i + 0.5);
  const y = (v: number) => bottom - ((bottom - 10) * v) / ticks[4];
  const opacity = (key: string) => (hoveredSeriesKey && hoveredSeriesKey !== key ? 0.2 : 1);
  const tipWidth = Math.min(252, size.width);
  const anchor = active === null ? 0 : x(active);
  const tipLeft =
    anchor + 12 + tipWidth <= size.width ? anchor + 12 : Math.max(0, anchor - tipWidth - 12);

  const row = (s: (typeof series)[number], value: number) => {
    const label = s.isOther ? L("其他（" + s.label + " 项）", "Other (" + s.label + ")") : s.label;
    return (
      <>
        <div className="usage-legend-left">
          <span className="usage-legend-swatch" style={{ background: s.color }} />
          {ledger.splitBy === "agent" && !s.isOther && (
            <AgentAvatar
              size={AVATAR_SIZE.compact}
              agent={
                agentById.get(s.key) ?? {
                  name: label,
                  displayName: label,
                  adapter: "",
                  color: s.color,
                  avatar: "",
                }
              }
            />
          )}
          <span className="usage-legend-label" title={label}>
            {label}
          </span>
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
          <span style={{ fontSize: "0.82143rem", color: "var(--ink-3)" }}>
            {L("拆分维度", "Group by")}
          </span>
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
          <svg
            width="100%"
            height="100%"
            viewBox={`0 0 ${size.width} ${size.height}`}
            onPointerLeave={() => {
              if (!pinned) setActive(null);
            }}
          >
            {ticks.map((t) => (
              <g key={t}>
                <text x={left - 7} y={y(t) + 4} textAnchor="end">
                  {axis(t)}
                </text>
                <line
                  x1={left}
                  x2={left + width}
                  y1={y(t)}
                  y2={y(t)}
                  stroke={t ? "var(--hairline)" : "var(--hairline-strong)"}
                  strokeDasharray={t ? "3 4" : undefined}
                />
              </g>
            ))}
            {labelIndices(buckets.length, width).map((i) => (
              <text key={i} x={Math.min(size.width - 20, x(i))} y={bottom + 17} textAnchor="middle">
                {buckets[i].label}
              </text>
            ))}
            {active !== null &&
              (style === "bars" ? (
                <rect x={x(active) - slot / 2} width={slot} height={bottom} fill="var(--hover)" />
              ) : (
                <line
                  x1={anchor}
                  x2={anchor}
                  y2={bottom}
                  stroke="var(--ink-3)"
                  strokeDasharray="3 3"
                />
              ))}
            {style === "bars"
              ? buckets.map((b, i) => {
                  let sum = 0;
                  return (
                    <g key={b.key} opacity={active === null || active === i ? 1 : 0.72}>
                      {series.map((s) => {
                        const base = y(sum);
                        sum += s.points[i];
                        return (
                          <rect
                            key={s.key}
                            x={x(i) - bar / 2}
                            y={y(sum)}
                            width={bar}
                            height={base - y(sum)}
                            rx={1.5}
                            fill={s.color}
                            opacity={opacity(s.key)}
                          />
                        );
                      })}
                    </g>
                  );
                })
              : series.map((s) => (
                  <g key={s.key} opacity={opacity(s.key)}>
                    <polyline
                      points={s.points.map((v, i) => x(i) + "," + y(v)).join(" ")}
                      fill="none"
                      stroke={s.color}
                      strokeWidth={2}
                      strokeLinejoin="round"
                    />
                    {(active !== null || buckets.length === 1) && (
                      <circle
                        cx={x(active ?? 0)}
                        cy={y(s.points[active ?? 0])}
                        r={4}
                        fill={s.color}
                        stroke="var(--paper)"
                        strokeWidth={1.5}
                      />
                    )}
                  </g>
                ))}
            {buckets.map((b, i) => (
              <rect
                key={b.key}
                x={left + slot * i}
                width={slot}
                height={bottom}
                fill="transparent"
                onPointerEnter={() => {
                  if (!pinned) setActive(i);
                }}
                onClick={() => {
                  if (!window.matchMedia("(max-width: 900px), (pointer: coarse)").matches) return;
                  const close = pinned && active === i;
                  setPinned(!close);
                  setActive(close ? null : i);
                }}
              />
            ))}
          </svg>
          {active !== null && buckets[active] && (
            <div className="usage-tooltip" style={{ left: tipLeft, width: tipWidth }}>
              <div className="usage-tooltip-title">{bucketTime(buckets[active].key)}</div>
              {series
                .filter((s) => s.points[active] > 0)
                .sort((a, b) => b.points[active] - a.points[active])
                .map((s) => (
                  <div key={s.key} className="usage-tooltip-row">
                    {row(s, s.points[active])}
                  </div>
                ))}
              <div className="usage-tooltip-row usage-trend-total">
                <span>
                  {L("合计", "Total")} · {buckets[active].calls} {L("次调用", "calls")}
                </span>
                <strong>{format(bucketTotal(buckets[active], metric))}</strong>
              </div>
            </div>
          )}
        </div>
        <div className="usage-trend-legend" onPointerLeave={() => setHoveredSeriesKey(null)}>
          {series.map((s) => (
            <div
              key={s.key}
              className="usage-legend-item"
              onPointerEnter={() => setHoveredSeriesKey(s.key)}
            >
              {row(s, s.total)}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
