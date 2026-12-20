import type { UsageBucket, UsageSplitSeries } from "./api";

export type TrendMetric = "tokens" | "cost" | "calls";

export function trendSeries(series: UsageSplitSeries[], metric: TrendMetric) {
  const field = metric === "cost" ? "costUsd" : metric;
  const sorted = series.map(s => ({
    key: s.key, label: s.label, color: s.color, isOther: false,
    total: s[field],
    points: metric === "cost" ? s.costs : metric === "calls" ? s.counts : s.values,
    tokens: s.tokens, calls: s.calls,
  })).sort((a, b) => b.total - a.total || b.tokens - a.tokens ||
    b.calls - a.calls || a.key.localeCompare(b.key));
  if (sorted.length <= 7) return sorted;

  const tail = sorted.splice(6);
  sorted.push({
    key: "__other__", label: String(tail.length), color: "#94a3b8", isOther: true,
    total: tail.reduce((sum, s) => sum + s.total, 0),
    points: tail[0].points.map((_, i) => tail.reduce((sum, s) => sum + s.points[i], 0)),
    tokens: tail.reduce((sum, s) => sum + s.tokens, 0),
    calls: tail.reduce((sum, s) => sum + s.calls, 0),
  });
  return sorted;
}

export function bucketTotal(bucket: Pick<UsageBucket, "totalTokens" | "costUsd" | "calls">, metric: TrendMetric) {
  return metric === "tokens" ? bucket.totalTokens : metric === "cost" ? bucket.costUsd : bucket.calls;
}

export function bucketTime(key: string) {
  return key.includes("T") ? key.replace("T", " ") + ":00" : key;
}

export function trendTicks(totals: number[], lines: number[][], integer: boolean) {
  let peak = 0;
  for (const values of lines.length ? lines : [totals]) {
    for (const value of values) peak = Math.max(peak, value);
  }
  const scale = 10 ** Math.floor(Math.log10((peak || 1) / 4));
  const step = Math.max(integer ? 1 : 0, Math.ceil(peak / (4 * scale)) * scale || 1);
  return [0, step, step * 2, step * 3, step * 4];
}

export function labelIndices(count: number, width: number) {
  const stride = Math.max(1, Math.ceil(count / Math.max(1, Math.floor(width / 58))));
  return Array.from({ length: Math.ceil(count / stride) }, (_, i) => i * stride);
}
