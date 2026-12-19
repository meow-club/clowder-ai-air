import test from "node:test";
import assert from "node:assert/strict";
import { buildQuotaTrendModel, mergeQuotasPreservingHistory } from "../src/lib/quotaTrend.ts";
import type { UsageQuotaWindow } from "../src/lib/api.ts";

const now = Date.UTC(2026, 11, 20);
const hour = 3600000;
const iso = (h: number) => new Date(now + h * hour).toISOString();
const point = (h: number, usedPercent: number) => ({ at: iso(h), usedPercent });
const win = { name: "5h", spanSeconds: 18000, resetsAt: iso(3), usedPercent: 60, history: [point(-1, 30)] };
const line = (patch: Partial<UsageQuotaWindow> = {}) =>
  buildQuotaTrendModel([{ ...win, ...patch }], "cycle", true, now).series[0];

test("cycle uses the union of intervals and fixed ranges end now", () => {
  const model = buildQuotaTrendModel([win, { ...win, name: "7d", spanSeconds: 604800, resetsAt: iso(24) }], "cycle", true, now);
  assert.equal(model.xStartMs, now - 144 * hour);
  assert.equal(model.xEndMs, now + 24 * hour);
  assert.equal(model.series[0].value, 40);
  assert.equal(model.series[0].projection?.value, 0);
  for (const [range, hours] of [["24h", 24], ["7d", 168], ["30d", 720]] as const) {
    const fixed = buildQuotaTrendModel([win], range, false, now);
    assert.equal(fixed.xEndMs, now);
    assert.equal(fixed.xStartMs, now - hours * hour);
    assert.equal(fixed.series[0].value, 60);
    assert.equal(fixed.series[0].projection, undefined);
    assert.equal(fixed.series[0].etaMs, now + 40 / 30 * hour);
  }
});

test("forecast respects reset, flat usage, cold start, exhaustion and idle windows", () => {
  assert.equal(line().state, "will_exhaust");
  assert.equal(line({ usedPercent: 31 }).state, "safe");
  assert.equal(line({ usedPercent: 30 }).state, "flat");
  assert.equal(line({ history: [point(-0.05, 20)] }).state, "insufficient");
  assert.equal(line({ usedPercent: 99.5 }).state, "exhausted");
  assert.equal(line({ usedPercent: 0, resetsAt: iso(5) }).state, "not_started");
  assert.equal(line({ usedPercent: 0, resetsAt: undefined }).projection, undefined);
  assert.equal(line({ resetsAt: undefined, history: [point(-24, 59.8)] }).state, "insufficient");
  const reset = line({ history: [point(-3, 2), point(-2, 92), point(-1, 20), point(-1, 40), point(1, 80)] });
  assert.deepEqual(reset.points.map(p => p.value), [60, 40]);
  assert.equal(reset.etaMs, now + 2 * hour);
});

test("long windows prefer meaningful consumption in the last day", () => {
  const long = { spanSeconds: 30 * 86400, resetsAt: iso(500), history: [point(-100, 10), point(-20, 40)] };
  assert.equal(line(long).etaMs, now + 40 * hour);
  assert.equal(line({ ...long, history: [point(-100, 10), point(-20, 60)] }).etaMs, now + 80 * hour);
});

test("display-only cards, top five, cold and stale histories", () => {
  assert.equal(buildQuotaTrendModel([{ ...win, display: "$2" }], "cycle", true, now).series.length, 0);
  const many = Array.from({ length: 7 }, (_, i) => ({ ...win, group: String(i), usedPercent: i }));
  assert.deepEqual(buildQuotaTrendModel(many, "24h", false, now).series.map(s => s.value), [6, 5, 4, 3, 2]);
  assert.ok(buildQuotaTrendModel([{ ...win, history: [] }], "cycle", true, now).cold);
  const stale = buildQuotaTrendModel([{ ...win, history: [point(-2, 20), point(-1, 30)] }], "cycle", true, now, true);
  assert.equal(stale.series[0].state, "paused");
  assert.equal(stale.series[0].projection, undefined);
  assert.equal(stale.series[0].points.length, 2);
});

test("SSE carries history across partial updates only for matching accounts and groups", () => {
  const response = (accountId: string, windows: UsageQuotaWindow[]) => ({
    cards: [{ provider: "agy", name: "Antigravity", accountId, readAt: iso(0), windows }],
    days: 30, fetchedAt: iso(0),
  });
  const prev = response("a", [win]);
  const bare = { ...win, history: undefined };
  const next = response("a", [bare, { ...bare, group: "other" }]);
  const merged = mergeQuotasPreservingHistory(prev, next);
  assert.deepEqual(merged.cards[0].windows[0].history, [point(-1, 30), point(0, 60)]);
  assert.equal(merged.cards[0].windows[1].history, undefined);
  assert.deepEqual(mergeQuotasPreservingHistory(merged, next), merged);
  assert.equal(mergeQuotasPreservingHistory(prev, response("b", [bare])).cards[0].windows[0].history, undefined);
  assert.equal(win.history.length, 1);
});
