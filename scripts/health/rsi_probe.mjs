import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { classifyFile, countLines } from "./analyzer.mjs";
import { DEFAULT_LIMITS, buildHotspotReport, evaluateRatchet, scanWorkspace } from "./check.mjs";
import { loadNormalizedBenchHistory } from "./collect.mjs";
import { summarizeRecentChurn } from "./churn.mjs";

const RECENT_FIX_LIMIT = 3;
const SMALL_FILE_LOC = 200;
const STALE_DAYS = 8;
const STALE_COMMITS = 8;
const SAME_FLOAT_EPS = 0.5;

// Signal layers, highest priority first. Same-layer order is natural domain strength, never insertion order.
const LAYER = {
  "ratchet-violation": 0,
  "bench-mem-regression": 1,
  "monitor-stale": 2,
  "collection-integrity": 2,
  "rework-hotspot": 3,
  "ratchet-tighten": 4,
};

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const validSeconds = (value) => value === null || (Number.isFinite(value) && value >= 0);
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

function fingerprintOf(kind, key) {
  return createHash("sha256").update(kind + ":" + key).digest("hex").slice(0, 20);
}

/** Parse `git log --first-parent -100 --name-status -M -z --format=%x00%x01%s` output. */
export function parseChurnLog(log) {
  return log.split("\0\x01").slice(1).map((commit) => {
    const [subject, ...fields] = commit.split("\0");
    const files = [];
    for (let i = 0; i < fields.length && fields[i];) {
      const status = fields[i++].trim();
      const oldPath = fields[i++];
      const newPath = status.startsWith("R") ? fields[i++] : oldPath;
      files.push([oldPath, status === "D" ? null : newPath]);
    }
    return { subject, files };
  });
}

/**
 * Replay `git log --first-parent -100` through the shared churn model.
 * Returns Map<path, { fixCount, totalCount, reworkCount }> for live business files.
 */
export function collectRecentFixChurn(root, { logOverride } = {}) {
  let log;
  if (typeof logOverride === "string") log = logOverride;
  else {
    try {
      log = git(root, "log", "--first-parent", "-100", "--name-status", "-M", "-z", "--format=%x00%x01%s");
    } catch {
      return new Map();
    }
  }
  const chronological = [...parseChurnLog(log)].reverse();
  const summary = summarizeRecentChurn(chronological, { windowSize: 100 });
  const out = new Map();
  for (const [file, entry] of summary) {
    if (!classifyFile(file).cat.endsWith("_biz")) continue;
    if (!fs.existsSync(path.join(root, file))) continue;
    out.set(file, entry);
  }
  return out;
}

function churnEntry(churn, file) {
  const value = churn?.get?.(file);
  if (value === null || value === undefined) return { fixCount: 0, reworkCount: 0 };
  if (typeof value === "number") return { fixCount: value, reworkCount: 0 };
  return { fixCount: Number(value.fixCount) || 0, reworkCount: Number(value.reworkCount) || 0 };
}

/** A normalized bench record counts as measured when it actually carries Go/Web data. */
export function isMeasuredBenchRecord(rec) {
  const go = rec?.go && typeof rec.go === "object" ? rec.go : {};
  const web = rec?.web && typeof rec.web === "object" ? rec.web : {};
  const goMeasured = Object.keys(go).some((k) => go[k]?.ns > 0 || go[k]?.bytes > 0);
  const webMeasured = web.streamScriptMs > 0 || web.bootDomNodes > 0 || web.streamHeapPeakMB > 0;
  return goMeasured || webMeasured;
}

/**
 * Stale/missing monitor data must never look healthy.
 * benchMeta: { status: 'missing'|'unparsable'|'not-array'|'empty'|'ok', latest?, lag? }
 * ciMeta: { empty?, latestAt? }
 */
export function monitorStaleReasons({ now = Date.now(), benchMeta = null, ciMeta = null, benchLag = null } = {}) {
  const reasons = [];
  const nowMs = Number.isFinite(now) ? now : Date.now();
  if (benchMeta) {
    if (benchMeta.status === "missing") reasons.push("基准历史文件缺失");
    else if (benchMeta.status === "unparsable") reasons.push("基准历史文件无法解析");
    else if (benchMeta.status === "not-array") reasons.push("基准历史文件结构无效（缺少 records 数组）");
    else if (benchMeta.status === "empty") reasons.push("基准历史为空，缺少可用样本");
    const latest = benchMeta.latest;
    if (latest) {
      const ts = Number(latest.ts) || 0;
      if (!(ts > 0)) reasons.push("基准样本缺少时间戳");
      else if (nowMs - ts * 1000 > STALE_DAYS * 86400000) {
        reasons.push(`基准样本过旧（距今 ${((nowMs - ts * 1000) / 86400000).toFixed(1)} 天）`);
      }
    }
    if (Number.isFinite(benchLag) && benchLag > STALE_COMMITS) {
      reasons.push(`基准样本落后当前 HEAD ${benchLag} 个提交`);
    }
  }
  if (ciMeta) {
    if (ciMeta.empty) reasons.push("CI 缓存为空，无可用样本");
    else if (Number.isFinite(ciMeta.latestAt) && ciMeta.latestAt > 0 && nowMs - ciMeta.latestAt > STALE_DAYS * 86400000) {
      reasons.push(`CI 样本过旧（距今 ${((nowMs - ciMeta.latestAt) / 86400000).toFixed(1)} 天）`);
    }
  }
  return reasons;
}

function factsFor(kind, hit) {
  const f = hit.facts || {};
  if (kind === "ratchet-violation") return { rules: f.rules || [], targets: f.targets || [], count: f.count || 0 };
  if (kind === "bench-mem-regression") return { keys: f.keys || [], worst: f.worst || null, deltaPct: f.deltaPct || 0 };
  if (kind === "rework-hotspot") return { fixCount: f.fixCount || 0, reworkCount: f.reworkCount || 0, left: f.left ?? null };
  if (kind === "collection-integrity") return { badCount: f.badCount || 0, latestAt: f.latestAt || null };
  if (kind === "monitor-stale") return { reasons: f.reasons || [] };
  if (kind === "ratchet-tighten") return { improvements: f.improvements || [] };
  return {};
}

/** Native domain deterioration predicates; deliberately no synthetic score. */
function isDeteriorated(kind, previous, hit) {
  const prev = previous?.facts;
  if (!prev) return false;
  const cur = hit.facts || {};
  if (kind === "bench-mem-regression") {
    if ((cur.keys || []).some((k) => !(prev.keys || []).includes(k))) return true;
    return Number(cur.deltaPct) > (Number(prev.deltaPct) || 0) + SAME_FLOAT_EPS;
  }
  if (kind === "rework-hotspot") {
    if ((Number(cur.reworkCount) || 0) > (Number(prev.reworkCount) || 0)) return true;
    if ((Number(cur.fixCount) || 0) >= (Number(prev.fixCount) || 0) + 2) return true;
    if (cur.left !== null && prev.left !== null && cur.left < prev.left) return true;
    return false;
  }
  if (kind === "ratchet-violation") {
    const prevRules = new Set(prev.rules || []);
    const prevTargets = new Set(prev.targets || []);
    if ((cur.rules || []).some((r) => !prevRules.has(r))) return true;
    if ((cur.targets || []).some((t) => !prevTargets.has(t))) return true;
    return (cur.count || 0) > (prev.count || 0);
  }
  if (kind === "collection-integrity") {
    if ((Number(cur.badCount) || 0) > (Number(prev.badCount) || 0)) return true;
    return Number(cur.latestAt || 0) > Number(prev.latestAt || 0);
  }
  if (kind === "monitor-stale") {
    const prevReasons = new Set(prev.reasons || []);
    return (cur.reasons || []).some((r) => !prevReasons.has(r));
  }
  return false;
}

/** Tolerate v1 `{reported:{fp:ms}}` (bare number) alongside v2 `{reported:{fp:{at,kind,key,facts}}}`. */
export function normalizeProbeState(state) {
  const reported = new Map();
  const entries = state?.reported && typeof state.reported === "object" ? Object.entries(state.reported) : [];
  for (const [fp, value] of entries) {
    if (typeof value === "number") reported.set(fp, { at: value });
    else if (isObject(value)) {
      reported.set(fp, {
        at: Number(value.at) || 0, kind: value.kind || "", key: value.key || "",
        facts: isObject(value.facts) ? value.facts : undefined,
      });
    }
  }
  return reported;
}

const baseline = "scripts/health/ratchet.json";

/**
 * Collect all candidates, merge same-file signals, sort strictly by layer (never by
 * insertion order), then apply cooldown with fallthrough to the next reportable item.
 * Never discards candidates before cooldown. Returns { report, nextState } or null.
 */
export function evaluateRsiProbe({
  head, cache = {}, benchHistory = [], files, ratchet, result, churn,
  hotspots = new Set(), maxHeadroom = 15, now = Date.now(),
  benchMeta = null, ciMeta = null, benchLag = null, state = {}, cooldown = 0,
}) {
  const candidates = [];
  const add = (kind, file, reason, evidence, nextStep, key = file, facts = {}, verify = null) => {
    candidates.push({
      kind, key, layer: LAYER[kind] ?? 9, fingerprint: fingerprintOf(kind, key),
      path: file, reason, evidence, verify: verify || ["node scripts/health/check.mjs"],
      nextStep, facts,
    });
  };

  // 1. Ratchet hard violations.
  for (const v of result.violations || []) {
    const target = v.target || baseline;
    add("ratchet-violation", target, v.rule, [v.message], "修复门禁违规并复测",
      v.rule + ":" + target, { rules: [v.rule], targets: [target], count: 1 });
  }

  // 2. Core benchmark memory regressions.
  const latestBench = Array.isArray(benchHistory) && benchHistory.length ? benchHistory[benchHistory.length - 1] : null;
  const memRegressions = Array.isArray(latestBench?.memRegressions) ? latestBench.memRegressions : [];
  if (memRegressions.length > 0) {
    const worst = memRegressions[0];
    add("bench-mem-regression", "scripts/health/collect.mjs",
      `核心基准 ${worst.key} 内存分配回归 +${worst.deltaPct.toFixed(1)}%（单项最差）`,
      memRegressions.map((r) => `${r.key}: ${r.baseBytes} -> ${r.curBytes} B/op (${r.ratio.toFixed(2)}x, +${r.deltaPct.toFixed(1)}%)`),
      "定位堆分配增涨提交并运行 make bench 复核", `bench-mem:${worst.key}`,
      { keys: memRegressions.map((r) => r.key), worst: worst.key, deltaPct: worst.deltaPct });
  }

  // 3. Monitor integrity: stale/missing data must never look healthy; collection integrity.
  const staleReasons = monitorStaleReasons({ now, benchMeta, ciMeta, benchLag });
  if (staleReasons.length > 0) {
    add("monitor-stale", "scripts/health/collect.mjs",
      "巡检数据缺失或过旧，本次结果不能当作健康结论",
      staleReasons, "检查 CI/基准采样链路并重跑采集", "monitor", { reasons: staleReasons });
  }
  const recentRuns = Object.values(cache || {})
    .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 20);
  const badRuns = recentRuns.filter((r) => (!r.conclusion || r.conclusion === "success") && !(r.webSec > 0 && r.goSec > 0));
  if (badRuns.length) {
    const latestAt = Math.max(...recentRuns.map((r) => Date.parse(r.at) || 0), 0);
    add("collection-integrity", "scripts/health/collect.mjs", "近期 CI 测试耗时缺测或为零",
      badRuns.map((r) => "Run " + r.runId + " Go=" + r.goSec + " Web=" + r.webSec),
      "核对 Actions 步骤与采集规则", "collection",
      { badCount: badRuns.length, latestAt }, ["gh run view " + badRuns[0].runId]);
  }

  // 4. Per-file signals merged into one object: rework-hotspot (+ headroom/complexity
  //    as supporting evidence). Static full files without rework never become candidates.
  const hotspotFiles = new Set(hotspots || []);
  const fileEntries = new Map();
  for (const [file, info] of files) {
    const loc = info?.loc ?? 0;
    const exempt = Object.hasOwn(ratchet.files, file);
    const limit = exempt ? ratchet.files[file] + ratchet.limits.fileBuffer
      : ratchet.limits.newFileMaxLoc ?? DEFAULT_LIMITS.newFileMaxLoc;
    const left = limit - loc;
    const { fixCount, reworkCount } = churnEntry(churn, file);
    const tight = !file.endsWith(".css") && left >= 0 && left <= maxHeadroom;
    const isHotspot = hotspotFiles.has(file);
    const qualifiesRework = fixCount >= RECENT_FIX_LIMIT && (loc >= SMALL_FILE_LOC || isHotspot || tight);
    if (!qualifiesRework) continue;
    const entry = fileEntries.get(file) || { file, loc, left, exempt, fixCount, reworkCount, signals: [] };
    entry.signals = [tight ? "headroom-tight" : null, isHotspot ? "complexity" : null].filter(Boolean);
    fileEntries.set(file, entry);
  }
  for (const entry of fileEntries.values()) {
    const file = entry.file;
    const merged = entry.signals.length > 1;
    const evidence = [`近 100 提交修复 ${entry.fixCount} 次 · 返修 ${entry.reworkCount} 次 · 余量 ${entry.left} 行`];
    if (entry.loc < SMALL_FILE_LOC) evidence.push(`小文件 ${entry.loc} 行`);
    if (entry.signals.includes("headroom-tight")) evidence.push(`接近上限（余量 ${entry.left} 行）`);
    if (entry.signals.includes("complexity")) evidence.push("复杂度 Top 热点文件");
    add("rework-hotspot", file,
      merged ? "同一文件高频返修且余量紧张/复杂度偏高" : "同一文件多次修复",
      evidence, "复查修复记录、回归用例与职责拆分", file,
      { fixCount: entry.fixCount, reworkCount: entry.reworkCount, left: entry.left, merged: entry.signals });
  }

  // 5. Ratchet tightening suggestion (aggregated, lowest layer).
  if ((result.improvements || []).length) {
    add("ratchet-tighten", baseline, "发现可收紧的水位", result.improvements,
      "复核后运行 make health-ratchet", result.improvements.join("\n"),
      { improvements: result.improvements });
  }

  // Strict layer ordering, then natural domain strength (no synthetic weighted score).
  const strength = (c) => {
    if (c.kind === "rework-hotspot") return [c.facts.reworkCount || 0, c.facts.fixCount || 0, (c.facts.merged || []).length];
    if (c.kind === "ratchet-violation") return [c.facts.count || 0, 0];
    if (c.kind === "bench-mem-regression") return [c.facts.deltaPct || 0, 0];
    if (c.kind === "collection-integrity") return [c.facts.badCount || 0, 0];
    if (c.kind === "monitor-stale") return [(c.facts.reasons || []).length, 0];
    if (c.kind === "ratchet-tighten") return [(c.facts.improvements || []).length, 0];
    return [0, 0];
  };
  candidates.sort((a, b) => {
    if (a.layer !== b.layer) return a.layer - b.layer;
    const sa = strength(a);
    const sb = strength(b);
    for (let i = 0; i < sa.length; i++) {
      const d = (sb[i] || 0) - (sa[i] || 0);
      if (d) return d;
    }
    return String(a.path).localeCompare(String(b.path)) || String(a.key).localeCompare(String(b.key));
  });

  // Cooldown filter with fallthrough + native deterioration re-report.
  const reported = normalizeProbeState(state);
  const nowMs = Number.isFinite(now) ? now : Date.now();
  let selected = null;
  let skipped = 0;
  for (const candidate of candidates) {
    const prev = reported.get(candidate.fingerprint);
    if (prev && cooldown > 0 && nowMs - prev.at < cooldown && !isDeteriorated(candidate.kind, prev, candidate)) {
      skipped++;
      continue;
    }
    selected = candidate;
    break;
  }
  if (!selected) return null;

  const nextReported = {};
  const rawReported = isObject(state?.reported) ? state.reported : {};
  for (const [fp, d] of reported) {
    const raw = rawReported[fp];
    // Preserve v1 bare-number timestamps as numbers so an unmigrated out queue/state stays readable;
    // promote only entries that get (re-)written this round.
    if (typeof raw === "number") {
      if (fp === selected.fingerprint) {
        nextReported[fp] = { at: nowMs, kind: selected.kind, key: selected.key, facts: factsFor(selected.kind, selected) };
      } else {
        nextReported[fp] = raw;
      }
    } else {
      nextReported[fp] = {
        at: d.at, kind: d.kind || "", key: d.key || "", ...(d.facts ? { facts: d.facts } : {}),
      };
    }
  }
  // The selected candidate may hold a bare-number entry from a v1 state: overwrite it with
  // fresh at/kind/facts so deterioration facts never get dropped on re-report.
  nextReported[selected.fingerprint] = {
    at: nowMs, kind: selected.kind, key: selected.key, facts: factsFor(selected.kind, selected),
  };
  const nextState = { ...(isObject(state) ? state : {}), schemaVersion: 2, reported: nextReported };

  const candidate = {
    kind: selected.kind, fingerprint: selected.fingerprint, path: selected.path,
    reason: selected.reason, evidence: selected.evidence, verify: selected.verify,
    nextStep: selected.nextStep,
  };
  return {
    report: {
      schemaVersion: 2, head,
      runnerUpCount: Math.max(0, candidates.length - 1 - skipped),
      candidate,
    },
    nextState,
  };
}

export function compactReport(report, limit) {
  const candidate = { ...report.candidate, evidence: report.candidate.evidence.slice(0, 10) };
  const encode = () => JSON.stringify({ ...report, candidate });
  while (candidate.evidence.length > 1 && Buffer.byteLength(encode()) > limit) candidate.evidence.pop();
  for (const key of ["evidence", "reason", "path", "nextStep"]) {
    while (Buffer.byteLength(encode()) > limit) {
      const chars = Array.from(key === "evidence" ? candidate.evidence[0] : candidate[key]);
      if (chars.length <= 4) break;
      const shorter = chars.slice(0, Math.floor(chars.length / 2)).join("") + "…";
      candidate[key] = key === "evidence" ? [shorter] : shorter;
    }
  }
  if (Buffer.byteLength(encode()) > limit) throw Error("Invalid --max-bytes");
  return encode();
}

export function benchLagFromGit(root, benchHistory) {
  if (!Array.isArray(benchHistory) || benchHistory.length === 0) return null;
  const newest = benchHistory[benchHistory.length - 1];
  const hash = newest?.fullHash || newest?.hash;
  if (!hash) return null;
  try {
    const out = git(root, "rev-list", "--count", `${hash}..HEAD`);
    const n = Number(String(out).trim());
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Summarise the CI cache shape: empty or the newest `at` timestamp across runs.
 * Pure metadata so evaluateRsiProbe stays deterministic and IO-free.
 */
export function collectCiMeta(cache) {
  const values = cache && typeof cache === "object" ? Object.values(cache) : [];
  if (values.length === 0) return { empty: true };
  const latestAt = Math.max(...values.map((r) => Date.parse(r?.at) || 0), 0);
  return { empty: false, latestAt };
}

/**
 * Probe the bench-history file independently: collect.mjs' loader silently returns []
 * on missing/corrupt files by design, but the probe must surface that as monitor-stale.
 */
export function collectBenchHistoryMeta(benchPath) {
  const meta = { history: [] };
  if (!benchPath) return meta;
  if (!fs.existsSync(benchPath)) return { ...meta, status: "missing" };
  let raw = null;
  let parseFailed = false;
  try { raw = read(benchPath); } catch { parseFailed = true; }
  if (parseFailed) return { ...meta, status: "unparsable" };
  if (!isObject(raw) || !Array.isArray(raw.records)) return { ...meta, status: "not-array" };
  const history = loadNormalizedBenchHistory(benchPath);
  if (history.length === 0) return { ...meta, status: "empty" };
  return { status: "ok", latest: history[history.length - 1], history };
}

export function runProbe(root, defaultRatchet, args) {
  const string = { type: "string" };
  const { values: opts } = parseArgs({ args, options: {
    "rsi-probe": { type: "boolean" }, "ratchet-file": string, "ci-cache": string, "bench-history": string,
    state: string, "cooldown-days": string, "max-bytes": string, "max-headroom": string,
  } });
  function number(key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
    const n = Number(opts[key] ?? fallback);
    if (!Number.isSafeInteger(n) || n < min || n > max || opts[key] === "") throw Error("Invalid --" + key);
    return n;
  }
  const cooldown = number("cooldown-days", 14) * 86400000;
  const limit = number("max-bytes", 4096, 256, 4096);
  const maxHeadroom = number("max-headroom", 15);
  for (const key of ["state", "ci-cache", "bench-history", "ratchet-file"]) {
    if (opts[key] === "") throw Error("Invalid --" + key);
  }
  const ratchet = read(opts["ratchet-file"] ?? defaultRatchet);
  if (ratchet.version !== 1 || !isObject(ratchet.files) ||
      !Number.isFinite(ratchet.limits?.fileBuffer) ||
      !Object.values(ratchet.files).every(Number.isFinite)) throw Error("Invalid ratchet");
  const cache = opts["ci-cache"] ? read(opts["ci-cache"]) : {};
  if (!isObject(cache) || Object.values(cache).some((r) =>
    !isObject(r) || !Number.isSafeInteger(r.runId) || r.runId <= 0 ||
    !validSeconds(r.goSec) || !validSeconds(r.webSec) ||
    ("conclusion" in r && (typeof r.conclusion !== "string" || !r.conclusion)))) throw Error("Invalid CI cache");

  const benchMeta = collectBenchHistoryMeta(opts["bench-history"]);
  const benchHistory = benchMeta.history || [];
  const ciMeta = collectCiMeta(cache);
  const state = opts.state && fs.existsSync(opts.state) ? read(opts.state) : {};
  if (!isObject(state) || ("reported" in state && !isObject(state.reported))) throw Error("Invalid probe state");

  const scan = scanWorkspace(root);
  const files = new Map(scan.bizFiles);
  const churn = collectRecentFixChurn(root);
  // The ratchet excludes CSS, but CSS is eligible for repeated-fix review.
  for (const [file, entry] of churn) {
    const fixCount = typeof entry === "number" ? entry : entry.fixCount;
    if (fixCount >= RECENT_FIX_LIMIT && file.endsWith(".css")) {
      files.set(file, { loc: countLines(fs.readFileSync(path.join(root, file), "utf8")) });
    }
  }

  const benchLag = benchLagFromGit(root, benchHistory);
  const evaluated = evaluateRsiProbe({
    head: git(root, "rev-parse", "--short", "HEAD").trim(),
    cache, benchHistory, files, ratchet, result: evaluateRatchet(scan, ratchet), churn, maxHeadroom,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map((h) => h.path)),
    now: Date.now(), benchMeta, ciMeta, benchLag, state, cooldown,
  });
  if (!evaluated) return 1;
  const output = compactReport(evaluated.report, limit);
  if (opts.state) {
    fs.mkdirSync(path.dirname(opts.state), { recursive: true });
    const temp = opts.state + "." + process.pid + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(evaluated.nextState));
      fs.renameSync(temp, opts.state);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  process.stdout.write(output);
  return 0;
}
