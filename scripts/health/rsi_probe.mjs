import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { classifyFile, countLines } from "./analyzer.mjs";
import { DEFAULT_LIMITS, buildHotspotReport, evaluateRatchet, scanWorkspace } from "./check.mjs";
import { loadNormalizedBenchHistory } from "./collect.mjs";

function git(root, ...args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 });
}

export function collectRecentFixChurn(root) {
  const churn = new Map();
  let log;
  try {
    log = git(root, "log", "--first-parent", "-100", "--name-status", "-M", "-z", "--format=%x00%x01%s");
  } catch {
    return churn;
  }
  // Replay oldest first so a rename carries the old file's fixes forward.
  for (const commit of log.split("\0\x01").slice(1).reverse()) {
    const [subject, ...fields] = commit.split("\0");
    const fix = /^(fix|hotfix|bugfix)(\(|:|\s)/i.test(subject) || subject.includes("修复");
    for (let i = 0; i < fields.length && fields[i];) {
      const status = fields[i++].trim();
      const old = fields[i++];
      const file = status.startsWith("R") ? fields[i++] : old;
      const count = churn.get(old) || 0;
      if (old !== file || status === "D") churn.delete(old);
      if ((fix || count > 0) && status !== "D" && classifyFile(file).cat.endsWith("_biz")) {
        churn.set(file, count + Number(fix));
      }
    }
  }
  for (const file of churn.keys()) {
    if (!fs.existsSync(path.join(root, file))) churn.delete(file);
  }
  return churn;
}

const baseline = "scripts/health/ratchet.json";
export function evaluateRsiProbe({ head, cache = {}, benchHistory = [], files, ratchet, result, churn, hotspots = new Set(), maxHeadroom = 15 }) {
  const hits = [];
  function add(kind, file, reason, evidence, nextStep, key = file) {
    const fingerprint = createHash("sha256").update(kind + ":" + key).digest("hex").slice(0, 20);
    hits.push({ kind, fingerprint, path: file, reason, evidence, verify: ["node scripts/health/check.mjs"], nextStep });
  }
  const recent = Object.values(cache).sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)).slice(0, 20);
  const bad = recent.filter(r => (!r.conclusion || r.conclusion === "success") && !(r.webSec > 0 && r.goSec > 0));
  if (bad.length) {
    add("collection-integrity", "scripts/health/collect.mjs", "近期 CI 测试耗时缺测或为零",
      bad.map(r => "Run " + r.runId + " Go=" + r.goSec + " Web=" + r.webSec), "核对 Actions 步骤与采集规则");
    hits[0].verify = ["gh run view " + bad[0].runId];
  }
  const latestBench = Array.isArray(benchHistory) && benchHistory.length > 0
    ? benchHistory[benchHistory.length - 1]
    : null;
  const memRegressions = Array.isArray(latestBench?.memRegressions) ? latestBench.memRegressions : [];
  if (memRegressions.length > 0) {
    const worst = memRegressions[0];
    add(
      "bench-mem-regression",
      "scripts/health/collect.mjs",
      `核心基准 ${worst.key} 内存分配回归 +${worst.deltaPct.toFixed(1)}%（单项最差）`,
      memRegressions.map(r => `${r.key}: ${r.baseBytes} -> ${r.curBytes} B/op (${r.ratio.toFixed(2)}x, +${r.deltaPct.toFixed(1)}%)`),
      "定位堆分配增涨提交并运行 make bench 复核",
      `bench-mem:${worst.key}`,
    );
  }
  for (const v of result.violations) {
    add("ratchet-violation", v.target || baseline, v.rule, [v.message], "修复门禁违规并复测", v.rule + ":" + v.target);
  }
  const tight = [];
  const frequent = [];
  for (const [file, { loc }] of files) {
    const exempt = Object.hasOwn(ratchet.files, file);
    const limit = exempt ? ratchet.files[file] + ratchet.limits.fileBuffer
      : ratchet.limits.newFileMaxLoc ?? DEFAULT_LIMITS.newFileMaxLoc;
    const left = limit - loc;
    if (!file.endsWith(".css") && left >= 0 && left <= maxHeadroom) tight.push({ file, left, loc, exempt });
    const fixes = churn.get(file);
    if (fixes >= 3 && (loc >= 200 || hotspots.has(file))) frequent.push({ file, fixes, loc });
  }
  tight.sort((a, b) => a.left - b.left || (churn.get(b.file) || 0) - (churn.get(a.file) || 0) || a.file.localeCompare(b.file));
  for (const { file, left, loc, exempt } of tight) {
    add("headroom-tight", file, "文件接近豁免上限", [loc + " 行，余 " + left + " 行"], "检查近期变更是否有可拆分职责");
  }
  frequent.sort((a, b) => b.fixes - a.fixes || b.loc - a.loc || a.file.localeCompare(b.file));
  for (const { file, fixes, loc } of frequent) {
    add("rework-hotspot", file, "同一文件多次修复", ["近 100 次提交修复 " + fixes + " 次，" + loc + " 行"], "复查修复记录与回归用例");
  }
  if (result.improvements.length) {
    add("ratchet-tighten", baseline, "发现可收紧的水位", result.improvements, "复核后运行 make health-ratchet", result.improvements.join("\n"));
  }
  return hits.length ? { schemaVersion: 1, head, runnerUpCount: hits.length - 1, candidate: hits[0] } : null;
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

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validSeconds = value => value === null || (Number.isFinite(value) && value >= 0);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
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
  if (ratchet.version !== 1 || !ratchet.files || Array.isArray(ratchet.files) ||
      typeof ratchet.files !== "object" || !Number.isFinite(ratchet.limits?.fileBuffer) ||
      !Object.values(ratchet.files).every(Number.isFinite)) throw Error("Invalid ratchet");
  const cache = opts["ci-cache"] ? read(opts["ci-cache"]) : {};
  if (!isObject(cache) || Object.values(cache).some(r =>
    !isObject(r) || !Number.isSafeInteger(r.runId) || r.runId <= 0 ||
    !validSeconds(r.goSec) || !validSeconds(r.webSec) ||
    ("conclusion" in r && (typeof r.conclusion !== "string" || !r.conclusion)))) throw Error("Invalid CI cache");
  const benchHistory = opts["bench-history"] ? loadNormalizedBenchHistory(opts["bench-history"]) : [];
  const state = opts.state && fs.existsSync(opts.state) ? read(opts.state) : {};
  if (!isObject(state) || ("reported" in state && !isObject(state.reported))) throw Error("Invalid probe state");
  const scan = scanWorkspace(root);
  const files = new Map(scan.bizFiles);
  const churn = collectRecentFixChurn(root);
  // The ratchet excludes CSS, but CSS is eligible for repeated-fix review.
  for (const [file, fixes] of churn) {
    if (fixes >= 3 && file.endsWith(".css")) files.set(file, { loc: countLines(fs.readFileSync(path.join(root, file), "utf8")) });
  }
  const report = evaluateRsiProbe({ head: git(root, "rev-parse", "--short", "HEAD").trim(),
    cache, benchHistory, files, ratchet, result: evaluateRatchet(scan, ratchet), churn, maxHeadroom,
    hotspots: new Set(buildHotspotReport(scan).hotspots.map(h => h.path)) });
  if (!report) return 1;
  const output = compactReport(report, limit);
  if (opts.state) {
    state.reported ??= {};
    const key = report.candidate.fingerprint;
    const now = Date.now();
    if (now - state.reported[key] < cooldown) return 1;
    state.reported[key] = now;
    fs.mkdirSync(path.dirname(opts.state), { recursive: true });
    const temp = opts.state + "." + process.pid + ".tmp";
    try {
      fs.writeFileSync(temp, JSON.stringify(state));
      fs.renameSync(temp, opts.state);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  process.stdout.write(output);
  return 0;
}
