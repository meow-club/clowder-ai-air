#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot & System Complexity Collector (zero third-party dependencies).
 *
 * Scans first-parent commits on HEAD, tracks:
 * - Size & Test shield: LOC (Go/Web biz & test), test count, real CI test durations
 * - System Complexity (AI Cognitive Load):
 *     1) Weighted mean file LOC = sum(L^2)/sum(L) (baseline 600 LOC)
 *     2) Go + Web (TS/TSX) long functions >= 200 LOC (baseline 80)
 *     3) Go internal/* + Web web/src/* net cross-module coupling edges (excluding composition roots & shared foundations, baseline 16)
 *     4) Boot context docs AGENTS.md + DESIGN.md + CONTRIBUTING.md KB (baseline 24 KB)
 *   Combined via geometric mean -> dimensionless multiplier (1.00x baseline),
 *   plus rolling 20-commit working-set + boot-doc estimated cognitive load (k tokens).
 * - Architecture guards: monolith files (>= 1,000 LOC), SQLite tables, dependencies, rework rate, debt markers
 *
 * Usage:
 *   node scripts/health/collect.mjs [--out dist/health] [--ci-cache ~/.cache/clowder-health/ci-cache.json] [--skip-ci] [--ci-limit 100]
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS,
  COMPLEXITY_BASE,
  DuplicationTracker,
  analyzeCouplingGraph,
  analyzeWebCouplingGraph,
  analyzeSourceBuffer,
  analyzeGoSources,
  buildWebModuleEdgeSet,
  classifyFile,
  computeComplexityIndex,
  countCodeDebtMarkers,
  countTestSkips,
  isComplexityTracked,
  isDebtTracked,
  isTestFile,
  topModule,
} from "./analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  const args = {
    outDir: path.join(REPO_ROOT, "dist/health"),
    ciCache: path.join(REPO_ROOT, "dist/health/ci-cache.json"),
    benchHistory: "",
    skipCI: false,
    ciLimit: 100,
    inline: false,
    repoSlug: "meow-club/clowder-ai-air",
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--out" && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (k === "--ci-cache" && argv[i + 1]) args.ciCache = path.resolve(argv[++i]);
    else if (k === "--bench-history" && argv[i + 1]) args.benchHistory = path.resolve(argv[++i]);
    else if (k === "--skip-ci") args.skipCI = true;
    else if (k === "--inline") args.inline = true;
    else if (k === "--ci-limit" && argv[i + 1]) args.ciLimit = parseInt(argv[++i], 10) || 100;
    else if (k === "--repo" && argv[i + 1]) args.repoSlug = argv[++i];
  }
  if (!args.benchHistory) {
    args.benchHistory = path.join(args.outDir, "bench-history.json");
  }
  return args;
}

const CORE_BENCH_CPU_KEYS = [
  "BuildSummary3000Calls",
  "ACPParserLongReply",
  "HTTPListMessagesPageHeavyTools",
  "ListTopics300",
  "SearchFTS3000Messages",
];
const CORE_BENCH_MEM_KEYS = [
  "BuildSummary3000Calls",
  "ACPParserLongReply",
  "HTTPListMessagesPageHeavyTools",
];

function loadNormalizedBenchHistory(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return [];
  }
  const list = Array.isArray(raw?.records) ? raw.records : [];
  if (list.length === 0) return [];

  // Anchor geometric-mean index at the earliest snapshot carrying core Go/Web benchmarks (= 1.00x).
  const baseGo = list.find((r) => r?.go && CORE_BENCH_CPU_KEYS.some((k) => r.go[k]?.ns > 0))?.go || null;
  const baseWeb = list.find((r) => r?.web && (r.web.streamScriptMs > 0 || r.web.bootDomNodes > 0))?.web || null;

  // Carry forward the latest measured Go/Web domain when computing composite indices so alternating
  // Go-only and Web-only commits reflect the true combined system state without artificial jumps.
  let carriedGo = null;
  let carriedWeb = null;

  return list.map((rec) => {
    const go = rec.go && typeof rec.go === "object" ? rec.go : {};
    const web = rec.web && typeof rec.web === "object" ? rec.web : {};
    if (CORE_BENCH_CPU_KEYS.some((k) => go[k]?.ns > 0)) carriedGo = go;
    if (web.streamScriptMs > 0 || web.bootDomNodes > 0) carriedWeb = web;
    const effGo = carriedGo || go;
    const effWeb = carriedWeb || web;

    const perfRatios = [];
    if (baseGo) {
      for (const k of CORE_BENCH_CPU_KEYS) {
        if (effGo[k]?.ns > 0 && baseGo[k]?.ns > 0) perfRatios.push(effGo[k].ns / baseGo[k].ns);
      }
    }
    if (baseWeb) {
      if (effWeb.streamScriptMs > 0 && baseWeb.streamScriptMs > 0) perfRatios.push(effWeb.streamScriptMs / baseWeb.streamScriptMs);
      if (effWeb.bootDomNodes > 0 && baseWeb.bootDomNodes > 0) perfRatios.push(effWeb.bootDomNodes / baseWeb.bootDomNodes);
    }
    const perfIdx = perfRatios.length > 0
      ? Number(Math.pow(perfRatios.reduce((a, b) => a * b, 1), 1 / perfRatios.length).toFixed(2))
      : null;

    const memRatios = [];
    if (baseGo) {
      for (const k of CORE_BENCH_MEM_KEYS) {
        if (effGo[k]?.bytes > 0 && baseGo[k]?.bytes > 0) memRatios.push(effGo[k].bytes / baseGo[k].bytes);
      }
    }
    if (baseWeb && effWeb.streamHeapPeakMB > 0 && baseWeb.streamHeapPeakMB > 0) {
      memRatios.push(effWeb.streamHeapPeakMB / baseWeb.streamHeapPeakMB);
    }
    const memIdx = memRatios.length > 0
      ? Number(Math.pow(memRatios.reduce((a, b) => a * b, 1), 1 / memRatios.length).toFixed(2))
      : null;

    return {
      hash: rec.hash || "",
      fullHash: rec.fullHash || rec.hash || "",
      tag: rec.tag || "",
      ts: Number(rec.ts) || 0,
      msg: rec.msg || "",
      env: rec.env || "",
      perfIdx,
      memIdx,
      go,
      web,
    };
  });
}

function execText(bin, args, cwd = REPO_ROOT) {
  return execFileSync(bin, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function tryExecText(bin, args, cwd = REPO_ROOT) {
  try {
    return execText(bin, args, cwd);
  } catch {
    return "";
  }
}

const KNOWN_AUTHORS = {
  zhengdong: {
    id: "zhengdong",
    name: "政东",
    handle: "@liu-zhengdong",
    avatar: "https://github.com/liu-zhengdong.png?size=80",
    color: "#2383e2",
    initials: "政",
  },
  zefeng: {
    id: "zefeng",
    name: "泽丰",
    handle: "@whutzefengxie-ops",
    avatar: "https://github.com/whutzefengxie-ops.png?size=80",
    color: "#0f7b6c",
    initials: "泽",
  },
  codex: {
    id: "codex",
    name: "Codex RD",
    handle: "AI Agent",
    avatar: "",
    color: "#84259c",
    initials: "AI",
  },
};

function normAuthor(name, email) {
  const e = (email || "").toLowerCase();
  const n = (name || "").toLowerCase();
  if (e.includes("liuzhengdong") || e.includes("liu-zhengdong") || n.includes("l00937164") || n.includes("liuzhengdong")) {
    return "zhengdong";
  }
  if (n.includes("tokenfelix") || e.includes("whutzefeng") || n.includes("whutzefeng")) {
    return "zefeng";
  }
  if (n.includes("codex") || e.includes("codex")) {
    return "codex";
  }
  return name || "unknown";
}

/**
 * Batch-read git blobs via a single `git cat-file --batch` invocation.
 * Returns Map<spec, Buffer | null> where spec is `${commitHash}:${filePath}`.
 */
function batchReadGitBlobs(specs) {
  const result = new Map();
  if (specs.length === 0) return result;
  const uniqueSpecs = [...new Set(specs)];
  const input = uniqueSpecs.join("\0") + "\0";
  const proc = spawnSync("git", ["cat-file", "--batch", "-Z"], {
    cwd: REPO_ROOT,
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  if (proc.status !== 0) throw new Error(proc.stderr.toString());
  const buf = proc.stdout;
  let offset = 0;
  let idx = 0;
  while (offset < buf.length && idx < uniqueSpecs.length) {
    const nl = buf.indexOf(0, offset);
    if (nl === -1) break;
    const header = buf.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const spec = uniqueSpecs[idx++];
    if (header.endsWith(" missing")) {
      result.set(spec, null);
      continue;
    }
    const parts = header.split(" ");
    const size = parseInt(parts[2], 10);
    if (Number.isNaN(size) || size < 0) {
      result.set(spec, null);
      continue;
    }
    const body = buf.subarray(offset, offset + size);
    result.set(spec, body);
    offset += size + 1; // skip trailing NUL
  }
  if (result.size !== uniqueSpecs.length) throw new Error("Incomplete git cat-file batch");
  return result;
}

function countGoDeps(hash) {
  const txt = tryExecText("git", ["show", `${hash}:go.mod`]);
  let n = 0;
  for (const ln of txt.split("\n")) {
    if (/^\t\S+\s+v/.test(ln)) n++;
  }
  return n;
}

function countWebDeps(hash) {
  const txt = tryExecText("git", ["show", `${hash}:web/package.json`]);
  if (!txt) return 0;
  try {
    const pkg = JSON.parse(txt);
    return Object.keys(pkg.dependencies || {}).length + Object.keys(pkg.devDependencies || {}).length;
  } catch {
    return 0;
  }
}

function countSqliteTables(hash) {
  const out = tryExecText("git", ["grep", "-i", "CREATE TABLE", hash, "--", "internal/store/"]);
  const names = new Set();
  for (const ln of out.split("\n")) {
    const m = ln.match(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+([a-zA-Z_][a-zA-Z0-9_]*)/i);
    if (m) names.add(m[1].toLowerCase());
  }
  return names.size;
}

function sumGrepCounts(out, filterFn = null) {
  let sum = 0;
  for (const ln of out.split("\n")) {
    if (!ln) continue;
    const idx = ln.lastIndexOf(":");
    if (idx <= 0) continue;
    if (filterFn && !filterFn(ln.slice(0, idx))) continue;
    const n = parseInt(ln.slice(idx + 1), 10);
    if (!Number.isNaN(n)) sum += n;
  }
  return sum;
}

function countTests(hash) {
  const goOut = tryExecText("git", ["grep", "-c", "-E", "^func Test", hash, "--", "*_test.go"]);
  const webOut = tryExecText("git", [
    "grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "web/tests/", "web/src/",
  ]);
  const goTests = sumGrepCounts(goOut);
  const webTests = sumGrepCounts(webOut, (f) => f.includes(".test.") || f.includes(".spec.") || f.includes("/tests/"));
  return { goTests, webTests };
}

function countSnapshotDebtViaAnalyzer(hash, fileAnalysis) {
  let codeDebt = 0;
  let testSkips = 0;
  for (const [p, info] of fileAnalysis.entries()) {
    if (!isDebtTracked(p)) continue;
    codeDebt += info.codeDebtCount || 0;
    testSkips += info.testSkipCount || 0;
  }
  const candOut = tryExecText("git", [
    "grep", "-l", "-E", "TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable|t\\.Skip",
    hash, "--", "internal/", "cmd/", "web/src/",
  ]);
  const extraSpecs = [];
  const extraPaths = [];
  for (const line of candOut.split("\n")) {
    const idx = line.indexOf(":");
    const rel = idx >= 0 ? line.slice(idx + 1).trim() : line.trim();
    if (!rel || fileAnalysis.has(rel) || !isDebtTracked(rel)) continue;
    if (!/\.(go|ts|tsx|mts|cts|js|jsx)$/.test(rel)) continue;
    extraSpecs.push(`${hash}:${rel}`);
    extraPaths.push(rel);
  }
  if (extraSpecs.length > 0) {
    const extraBlobs = batchReadGitBlobs(extraSpecs);
    for (let i = 0; i < extraPaths.length; i++) {
      const buf = extraBlobs.get(extraSpecs[i]);
      if (!buf) continue;
      const txt = buf.toString("utf8");
      codeDebt += countCodeDebtMarkers(txt);
      if (isTestFile(extraPaths[i])) testSkips += countTestSkips(txt);
    }
  }
  return { codeDebt, testSkips, debt: codeDebt + testSkips };
}

function normalizeCacheEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const goSec = typeof entry.goSec === "number" && entry.goSec > 0 ? entry.goSec : null;
  const webSec = typeof entry.webSec === "number" && entry.webSec > 0 ? entry.webSec : null;
  const totalSec = goSec !== null && webSec !== null ? goSec + webSec : null;
  return { ...entry, goSec, webSec, totalSec };
}

async function fetchGithubJSON(urlPath) {
  const ghOut = tryExecText("gh", ["api", urlPath]);
  if (ghOut) {
    try {
      return JSON.parse(ghOut);
    } catch {
      return null;
    }
  }
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "clowder-health-collector/1.0",
  };
  const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (tok) headers.Authorization = `Bearer ${tok}`;
  try {
    const res = await fetch(`https://api.github.com/${urlPath}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function applyNormalizedCiMap(cache) {
  const out = {};
  for (const sha of Object.keys(cache || {})) {
    out[sha] = normalizeCacheEntry(cache[sha]);
  }
  return out;
}

async function fetchRealCIDurations(repoSlug, cachePath, limit) {
  let cache = {};
  if (fs.existsSync(cachePath)) {
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {
      cache = {};
    }
  }

  const runsData = await fetchGithubJSON(
    `repos/${repoSlug}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=${Math.min(100, limit)}`
  );
  if (!runsData || !Array.isArray(runsData.workflow_runs)) {
    console.error("[health] GitHub Actions API unavailable; using cached CI durations only.");
    return applyNormalizedCiMap(cache);
  }

  const runs = runsData.workflow_runs;
  let fetched = 0;
  for (const r of runs) {
    if (r.conclusion !== "success") continue;
    const sha = r.head_sha;
    if (!sha) continue;
    const existing = cache[sha];
    // Refresh legacy entries that recorded fake zero for webSec due to renamed CI step.
    if (existing && existing.webSec !== 0) continue;
    const jobsData = await fetchGithubJSON(`repos/${repoSlug}/actions/runs/${r.id}/jobs`);
    if (!jobsData || !Array.isArray(jobsData.jobs)) continue;
    let goSec = null;
    let webSec = null;
    for (const j of jobsData.jobs) {
      if (j.name === "go-test (ubuntu-latest)" && Array.isArray(j.steps)) {
        const st = j.steps.find((s) => /Run Go tests \(Linux/i.test(s.name || ""));
        if (st?.started_at && st?.completed_at) {
          goSec = Math.max(1, Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000));
        }
      }
      if (j.name === "web-test" && Array.isArray(j.steps)) {
        const st = j.steps.find((s) => /unit test web|Lint,\s*typecheck,\s*test|test-web|bundle budget/i.test(s.name || ""));
        if (st?.started_at && st?.completed_at) {
          webSec = Math.max(1, Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000));
        }
      }
    }
    if (goSec !== null || webSec !== null) {
      cache[sha] = {
        runId: r.id,
        goSec,
        webSec,
        totalSec: goSec !== null && webSec !== null ? goSec + webSec : null,
        at: r.updated_at || r.created_at,
      };
      fetched++;
    }
  }

  // Persist raw cache WITHOUT overwriting unrefreshed legacy webSec: 0 entries,
  // so partial API failures keep their retry eligibility on the next run.
  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return applyNormalizedCiMap(cache);
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function buildFallbackEmblemSvg() {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">` +
    `<circle cx="32" cy="32" r="31" fill="#171918" stroke="#d88d5d" stroke-opacity="0.72" stroke-width="2"/>` +
    `<circle cx="32" cy="32" r="27" stroke="#4dab9a" stroke-opacity="0.48" stroke-width="1.2" stroke-dasharray="3 3"/>` +
    `<path d="M18 36.5h4.5l3.2-12.5 5.3 8.5 5.3-8.5 3.2 12.5H46" stroke="#e8a26b" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>` +
    `<circle cx="46" cy="36.5" r="3.2" fill="#4dab9a"/>` +
    `</svg>`
  );
}

function writeBrandAssets(repoRoot, outDir) {
  const pubDir = path.join(repoRoot, "web/public");
  const copyList = ["favicon.ico", "favicon-32x32.png", "apple-touch-icon.png", "icon-192.png"];
  for (const name of copyList) {
    const src = path.join(pubDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(outDir, name));
    }
  }

  // Generate self-contained observatory emblem favicon.svg (embeds 32x32 PNG data URI when available).
  const favPngPath = path.join(pubDir, "favicon-32x32.png");
  let faviconSvg;
  if (fs.existsSync(favPngPath)) {
    const b64 = fs.readFileSync(favPngPath).toString("base64");
    faviconSvg =
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">` +
      `<defs><clipPath id="emblemClip"><circle cx="32" cy="32" r="26"/></clipPath></defs>` +
      `<circle cx="32" cy="32" r="31" fill="#171918" stroke="#d88d5d" stroke-opacity="0.72" stroke-width="2"/>` +
      `<circle cx="32" cy="32" r="28" fill="none" stroke="#4dab9a" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/>` +
      `<image href="data:image/png;base64,${b64}" x="5" y="5" width="54" height="54" clip-path="url(#emblemClip)"/>` +
      `</svg>`;
  } else {
    faviconSvg = buildFallbackEmblemSvg();
  }
  fs.writeFileSync(path.join(outDir, "favicon.svg"), faviconSvg, "utf8");
}

async function main() {
  const t0 = Date.now();
  const args = parseArgs(process.argv);

  const rawLog = execText("git", [
    "log", "--first-parent", "--reverse",
    "--format=@@@%H%x00%h%x00%at%x00%an%x00%ae%x00%s",
    "--numstat", "-z",
  ]);

  // With -z renames carry separate old and new paths. Never parse displayed path text.
  const commitsRaw = [];
  const fields = rawLog.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (!field) continue;
    if (field.startsWith("@@@")) {
      commitsRaw.push({
        hash: field.slice(3), short: fields[++i], ts: Number(fields[++i]),
        authorRaw: fields[++i], emailRaw: fields[++i], subject: fields[++i], files: [],
      });
      continue;
    }
    const match = field.match(/^\n?([\d-]+)\t([\d-]+)\t([\s\S]*)$/);
    if (!match) throw new Error("Unexpected git numstat record");
    const [, a, d, path] = match;
    const oldP = path ? null : fields[++i];
    const newP = path || fields[++i];
    commitsRaw.at(-1).files.push([Number(a) || 0, Number(d) || 0, oldP, newP]);
  }

  // Collect all (commit:path) specs needed for incremental complexity analysis in ONE batch git call
  const blobSpecs = [];
  for (const c of commitsRaw) {
    for (const [, , , newP] of c.files) {
      if (isComplexityTracked(newP)) {
        blobSpecs.push(`${c.hash}:${newP}`);
      }
    }
  }
  const tBatch = Date.now();
  const blobs = batchReadGitBlobs(blobSpecs);
  const go = analyzeGoSources(blobs, { historical: true });
  console.error(`[health] Batch-read ${blobs.size} tracked blobs in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`);

  const ciMap = args.skipCI ? {} : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit);

  const authors = { ...KNOWN_AUTHORS };
  const fileLines = new Map();
  const fileAnalysis = new Map(); // filePath -> analyzeBlob result
  const knownWebFiles = new Set();
  const webImportsByFile = new Map();
  const dupTracker = new DuplicationTracker();

  let curGoDeps = 0;
  let curWebDeps = 0;
  let curTables = 0;
  let curGoTests = 0;
  let curWebTests = 0;
  let curDebt = 0;
  let curCodeDebt = 0;
  let curTestSkips = 0;

  const n = commitsRaw.length;
  const sampleIndices = new Set();
  for (let i = 0; i < n; i += 8) sampleIndices.add(i);
  for (let i = Math.max(0, n - 25); i < n; i++) sampleIndices.add(i);
  sampleIndices.add(n - 1);

  const fixWindow = [];
  const reworkWindow = [];
  const recentBizFilesWindow = [];
  const wsBytesWindow = [];
  const records = [];
  const churnByFile = new Map(); // path -> { fixCount, totalCount }
  const last100Start = Math.max(0, n - 100);

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0;
    let deletedCode = 0;
    let commitWorksetBytes = 0;
    const modules = new Set();
    let touchedGoMod = false;
    let touchedPkg = false;
    let touchedStore = false;
    const touchedBizFiles = new Set();

    for (const [a, d, oldP, newP] of c.files) {
      let nextVal;
      if (oldP !== null && fileLines.has(oldP)) {
        nextVal = Math.max(0, fileLines.get(oldP) + a - d);
        fileLines.delete(oldP);
        fileAnalysis.delete(oldP);
        knownWebFiles.delete(oldP);
        webImportsByFile.delete(oldP);
        dupTracker.updateFile(oldP, null);
        if (churnByFile.has(oldP)) {
          const prevChurn = churnByFile.get(oldP);
          const curChurn = churnByFile.get(newP) || { fixCount: 0, totalCount: 0 };
          churnByFile.set(newP, {
            fixCount: curChurn.fixCount + prevChurn.fixCount,
            totalCount: curChurn.totalCount + prevChurn.totalCount,
          });
          churnByFile.delete(oldP);
        }
      } else {
        nextVal = Math.max(0, (fileLines.get(newP) || 0) + a - d);
      }
      if (nextVal === 0) {
        fileLines.delete(newP);
      } else {
        fileLines.set(newP, nextVal);
      }

      if (isComplexityTracked(newP)) {
        const key = `${c.hash}:${newP}`;
        const buf = blobs.get(key);
        if (!buf) {
          fileAnalysis.delete(newP);
          knownWebFiles.delete(newP);
          webImportsByFile.delete(newP);
          dupTracker.updateFile(newP, null);
        } else {
          const info = analyzeSourceBuffer(newP, buf, go.get(key));
          fileAnalysis.set(newP, info);
          if (!BOOT_DOCS.has(newP)) {
            commitWorksetBytes += info.bytes;
            dupTracker.updateFile(newP, info.dup);
            const { cat } = classifyFile(newP);
            if (cat === "web_biz") {
              knownWebFiles.add(newP);
              if (info.webImports && info.webImports.length > 0) webImportsByFile.set(newP, info.webImports);
              else webImportsByFile.delete(newP);
            }
          }
        }
      }

      const { cat, isCode } = classifyFile(newP);
      if (isCode) {
        addedCode += a;
        deletedCode += d;
        modules.add(topModule(newP));
      }
      if (cat === "go_biz" || cat === "web_biz") {
        touchedBizFiles.add(newP);
      }
      if (newP === "go.mod") touchedGoMod = true;
      if (newP === "web/package.json") touchedPkg = true;
      if (newP.startsWith("internal/store/") && newP.endsWith(".go") && !newP.endsWith("_test.go")) {
        touchedStore = true;
      }
    }

    if (idx === 0 || touchedGoMod) curGoDeps = countGoDeps(c.hash);
    if (idx === 0 || touchedPkg) curWebDeps = countWebDeps(c.hash);
    if (idx === 0 || touchedStore) curTables = countSqliteTables(c.hash);
    if (sampleIndices.has(idx)) {
      const snap = countTests(c.hash);
      const debtSnap = countSnapshotDebtViaAnalyzer(c.hash, fileAnalysis);
      curGoTests = snap.goTests;
      curWebTests = snap.webTests;
      curCodeDebt = debtSnap.codeDebt;
      curTestSkips = debtSnap.testSkips;
      curDebt = debtSnap.debt;
    }

    // Aggregate file line metrics + weighted file LOC
    let goBiz = 0, goTest = 0, webBiz = 0, webTest = 0;
    let bigFiles = 0, maxLoc = 0, maxFile = "";
    let bizNonCssSum = 0, bizNonCssSqSum = 0;

    for (const [p, ln] of fileLines.entries()) {
      const { cat } = classifyFile(p);
      if (cat === "go_biz") {
        goBiz += ln;
        bizNonCssSum += ln;
        bizNonCssSqSum += ln * ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      } else if (cat === "go_test") {
        goTest += ln;
      } else if (cat === "web_biz") {
        webBiz += ln;
        if (!p.endsWith(".css")) {
          bizNonCssSum += ln;
          bizNonCssSqSum += ln * ln;
          if (ln >= 1000) bigFiles++;
          if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
        }
      } else if (cat === "web_test") {
        webTest += ln;
      }
    }

    // Aggregate structural complexity factors from live fileAnalysis map
    let goLongFuncs = 0;
    let webLongFuncs = 0;
    let bootBytes = 0;
    const edgeSet = new Set();
    for (const [p, info] of fileAnalysis.entries()) {
      if (BOOT_DOCS.has(p)) {
        bootBytes += info.bytes;
      } else {
        goLongFuncs += info.goLongFuncs || 0;
        webLongFuncs += info.webLongFuncs || 0;
        for (const e of info.edges) edgeSet.add(e);
      }
    }
    const totalLongFuncs = goLongFuncs + webLongFuncs;

    const wFileLoc = bizNonCssSum > 0 ? Math.round(bizNonCssSqSum / bizNonCssSum) : 0;
    const couplingGraph = analyzeCouplingGraph(edgeSet);
    const goCoupling = couplingGraph.coupling;
    const totalCoupling = couplingGraph.totalEdges;
    const maxChainDepth = couplingGraph.maxDepth;
    const webEdgeSet = buildWebModuleEdgeSet(webImportsByFile, knownWebFiles);
    const webCouplingGraph = analyzeWebCouplingGraph(webEdgeSet);
    const webCoupling = webCouplingGraph.coupling;
    const webTotalCoupling = webCouplingGraph.totalEdges;
    const webCycleNodes = webCouplingGraph.cycleNodes;
    const coupling = goCoupling + webCoupling;
    const bootKB = Number((bootBytes / 1024).toFixed(1));

    const complexity = computeComplexityIndex({ wFileLoc, longFuncs: totalLongFuncs, coupling, bootKB });
    const dupSummary = dupTracker.getSummary();

    // Rolling 20-commit working set cognitive load estimate (k tokens)
    if (commitWorksetBytes > 0) {
      wsBytesWindow.push(commitWorksetBytes);
      if (wsBytesWindow.length > 20) wsBytesWindow.shift();
    }
    const medWsBytes = median(wsBytesWindow);
    const bootTok = bootBytes / 2.4;
    const wsTok = medWsBytes / 3.5;
    const cogTokK = Number(((bootTok + wsTok) / 1000).toFixed(1));
    const wsKB = Number((commitWorksetBytes / 1024).toFixed(1));

    const bizLoc = goBiz + webBiz;
    const testLoc = goTest + webTest;
    const totalLoc = bizLoc + testLoc;
    const testRatio = bizLoc > 0 ? Number(((testLoc / bizLoc) * 100).toFixed(1)) : 0;

    const subj = c.subject || "";
    const isFix = /^(fix|hotfix|bugfix)(\(|:|\s)/i.test(subj) || subj.includes("修复");
    const isRefactor = /^(refactor|chore|cleanup|simplify)(\(|:|\s)/i.test(subj) || (addedCode - deletedCode < -80);
    // Rolling 20-commit rework rate: fraction of commits in the trailing 20-commit window
    // that are fix commits touching any non-test source file also modified within the
    // preceding 20 commits (denominator = trailing window length, max 20 -> 5% step).
    let isRework = false;
    if (isFix && touchedBizFiles.size > 0) {
      outer: for (const f of touchedBizFiles) {
        for (const prevSet of recentBizFilesWindow) {
          if (prevSet.has(f)) {
            isRework = true;
            break outer;
          }
        }
      }
    }
    recentBizFilesWindow.push(touchedBizFiles);
    if (recentBizFilesWindow.length > 20) recentBizFilesWindow.shift();
    if (idx >= last100Start) {
      for (const f of touchedBizFiles) {
        let entry = churnByFile.get(f);
        if (!entry) {
          entry = { fixCount: 0, totalCount: 0 };
          churnByFile.set(f, entry);
        }
        entry.totalCount++;
        if (isFix) entry.fixCount++;
      }
    }
    fixWindow.push(isFix ? 1 : 0);
    if (fixWindow.length > 20) fixWindow.shift();
    reworkWindow.push(isRework ? 1 : 0);
    if (reworkWindow.length > 20) reworkWindow.shift();
    const fixRate = Number(((fixWindow.reduce((s, v) => s + v, 0) / fixWindow.length) * 100).toFixed(1));
    const reworkRate = Number(((reworkWindow.reduce((s, v) => s + v, 0) / reworkWindow.length) * 100).toFixed(1));

    const aid = normAuthor(c.authorRaw, c.emailRaw);
    if (!authors[aid]) {
      authors[aid] = {
        id: aid,
        name: c.authorRaw || aid,
        handle: "",
        avatar: "",
        color: "#c47f17",
        initials: (c.authorRaw || aid).slice(0, 1).toUpperCase(),
      };
    }

    const ci = ciMap[c.hash] || null;
    records.push({
      i: idx + 1,
      hash: c.hash,
      h: c.short,
      ts: c.ts,
      a: aid,
      s: subj,
      add: addedCode,
      del: deletedCode,
      net: addedCode - deletedCode,
      files: c.files.length,
      mods: modules.size,
      goBiz,
      goTest,
      webBiz,
      webTest,
      total: totalLoc,
      testRatio,
      bigFiles,
      maxLoc,
      maxFile,
      tables: curTables,
      deps: curGoDeps + curWebDeps,
      goDeps: curGoDeps,
      webDeps: curWebDeps,
      tests: curGoTests + curWebTests,
      goTests: curGoTests,
      webTests: curWebTests,
      debt: curDebt,
      codeDebt: curCodeDebt,
      testSkips: curTestSkips,
      fixRate,
      reworkRate,
      isFix,
      isRework,
      isRefactor,
      // System complexity & cognitive load fields
      complexity,
      wFileLoc,
      longFuncs: totalLongFuncs,
      goLongFuncs,
      webLongFuncs,
      coupling,
      goCoupling,
      webCoupling,
      totalCoupling,
      webTotalCoupling,
      maxChainDepth,
      webCycleNodes,
      bootKB,
      wsKB,
      cogTokK,
      dupRate: dupSummary.dupRate,
      dupLines: dupSummary.dupLines,
      // Real CI timings
      testSec: ci ? ci.totalSec : null,
      goTestSec: ci ? ci.goSec : null,
      webTestSec: ci ? ci.webSec : null,
      ciRunId: ci ? ci.runId : null,
    });
  }

  // Final HEAD top monolith files
  const topBigFiles = [];
  for (const [p, ln] of fileLines.entries()) {
    const { cat } = classifyFile(p);
    if ((cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) && ln >= 1000) {
      topBigFiles.push({ path: p, loc: ln, kind: cat === "go_biz" ? "Go" : "Web" });
    }
  }
  topBigFiles.sort((a, b) => b.loc - a.loc);

  // Final HEAD complexity hotspots (longest Go & Web functions + heaviest React state components)
  const goFuncHotspots = [];
  const webFuncHotspots = [];
  const webStateHotspots = [];
  for (const [p, info] of fileAnalysis.entries()) {
    if (info.goFuncDetails && info.goFuncDetails.length > 0) {
      for (const fn of info.goFuncDetails) {
        goFuncHotspots.push({
          kind: "Go 函数",
          path: p,
          line: fn.line,
          label: `${fn.displayName}()`,
          metric: `${fn.loc.toLocaleString("zh-CN")} 行`,
          score: fn.loc,
          severity: fn.loc >= 300 ? "high" : "med",
        });
      }
    }
    if (info.webFuncDetails && info.webFuncDetails.length > 0) {
      for (const fn of info.webFuncDetails) {
        webFuncHotspots.push({
          kind: "Web 函数",
          path: p,
          line: fn.line,
          label: `${fn.displayName}()`,
          metric: `${fn.loc.toLocaleString("zh-CN")} 行`,
          score: fn.loc,
          severity: fn.loc >= 300 ? "high" : "med",
        });
      }
    }
    if ((info.states + info.effects) >= 15) {
      webStateHotspots.push({
        kind: "Web 状态",
        path: p,
        line: 1,
        label: p.split("/").pop(),
        metric: `${info.states} state · ${info.effects} effect`,
        score: (info.states + info.effects) * 12,
        severity: info.states >= 30 ? "high" : "med",
      });
    }
  }
  goFuncHotspots.sort((a, b) => b.score - a.score);
  webFuncHotspots.sort((a, b) => b.score - a.score);
  webStateHotspots.sort((a, b) => b.score - a.score);
  const complexityHotspots = [...goFuncHotspots.slice(0, 6), ...webFuncHotspots.slice(0, 8), ...webStateHotspots.slice(0, 4)]
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  const topDuplicates = dupTracker.getTopPairs({ top: 15 });

  const fixHotspots = [...churnByFile.entries()]
    .filter(([p, v]) => v.fixCount > 0 && fileLines.has(p))
    .map(([p, v]) => ({
      path: p,
      fixCount: v.fixCount,
      totalCount: v.totalCount,
      loc: fileLines.get(p) || 0,
    }))
    .sort((a, b) => b.fixCount - a.fixCount || b.totalCount - a.totalCount || a.path.localeCompare(b.path))
    .slice(0, 8);

  const benchHistory = loadNormalizedBenchHistory(args.benchHistory);
  const rsi = buildRsiSummary({
    repoRoot: REPO_ROOT,
    fileLines,
    topBigFiles,
    topDuplicates,
    fixHotspots,
    benchHistory,
  });

  const ciMeasuredCount = records.filter((r) => r.testSec !== null || r.goTestSec !== null || r.webTestSec !== null).length;
  const payload = {
    repo: args.repoSlug,
    branch: "main",
    generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount,
    benchCount: benchHistory.length,
    benchHistory,
    complexityBaseline: COMPLEXITY_BASE,
    authors: Object.values(authors),
    topBigFiles: topBigFiles.slice(0, 15),
    complexityHotspots,
    topDuplicates,
    rsi,
    commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  writeBrandAssets(REPO_ROOT, args.outDir);
  const metricsPath = path.join(args.outDir, "metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(payload), "utf8");

  const cssPath = path.join(__dirname, "health.css");
  const jsPath = path.join(__dirname, "health.js");
  const tplPath = path.join(__dirname, "template.html");
  const css = fs.readFileSync(cssPath, "utf8");
  const js = fs.readFileSync(jsPath, "utf8");
  const tpl = fs.readFileSync(tplPath, "utf8");

  let rendered;
  if (args.inline) {
    const safeJson = JSON.stringify(payload).replace(/<\//g, "<\\/");
    rendered = tpl
      .replace("<!--__HEALTH_STYLE__-->", () => `<style>\n${css}\n</style>`)
      .replace(
        "<!--__HEALTH_SCRIPT__-->",
        () => `<script>\nconst INLINE_DATA = ${safeJson};\n${js}\n</script>`
      );
  } else {
    fs.writeFileSync(path.join(args.outDir, "health.css"), css, "utf8");
    fs.writeFileSync(path.join(args.outDir, "health.js"), js, "utf8");
    rendered = tpl
      .replace("<!--__HEALTH_STYLE__-->", () => `<link rel="stylesheet" href="./health.css" />`)
      .replace(
        "<!--__HEALTH_SCRIPT__-->",
        () => `<script>const INLINE_DATA = null;</script>\n<script src="./health.js" defer></script>`
      );
  }
  fs.writeFileSync(path.join(args.outDir, "index.html"), rendered, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const last = records[records.length - 1];
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} CI timings, ${args.inline ? "inline" : "split"}) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} | Complexity=${last.complexity}x (wFile=${last.wFileLoc}, funcs=${last.longFuncs}[Go ${last.goLongFuncs}+Web ${last.webLongFuncs}], netEdges=${last.coupling}[Go ${last.goCoupling}/${last.totalCoupling ?? last.goCoupling}·d${last.maxChainDepth ?? 0} + Web ${last.webCoupling}/${last.webTotalCoupling ?? last.webCoupling}·c${last.webCycleNodes ?? 0}], boot=${last.bootKB}KB, dup=${last.dupRate}%, cog~${last.cogTokK}k tok)\n` +
    `         Tests=${last.tests} | BigFiles=${last.bigFiles} | Tables=${last.tables} | Rework20=${last.reworkRate}% | FixRate20=${last.fixRate}% | Debt=${last.codeDebt ?? 0}+${last.testSkips ?? 0}skips`
  );
}

function readRatchetFile(repoRoot) {
  const p = path.join(repoRoot, "scripts/health/ratchet.json");
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
}

function countGuardRules(repoRoot) {
  let count = 0;
  const checkPath = path.join(repoRoot, "scripts/health/check.mjs");
  if (fs.existsSync(checkPath)) {
    const txt = fs.readFileSync(checkPath, "utf8");
    const rules = new Set();
    for (const m of txt.matchAll(/rule:\s*["'`]([a-z0-9:_-]+)["'`]/gi)) {
      rules.add(m[1]);
    }
    count += rules.size;
  }
  const webTestsDir = path.join(repoRoot, "web/tests");
  if (fs.existsSync(webTestsDir)) {
    for (const f of fs.readdirSync(webTestsDir)) {
      if (/guard/i.test(f) && /\.(ts|tsx|js|mjs|test\.ts)$/.test(f)) count++;
    }
  }
  return count;
}

function countPostmortems(repoRoot) {
  const dir = path.join(repoRoot, "docs/postmortem");
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md").length;
}

function computeRatchetHistoryStats(repoRoot, currentRatchet) {
  const currentFiles = new Set(Object.keys(currentRatchet?.files || {}));
  const logOut = tryExecText("git", ["log", "-n", "100", "--format=%H", "--", "scripts/health/ratchet.json"], repoRoot);
  const shas = logOut.split("\n").map((s) => s.trim()).filter(Boolean);
  const seenFiles = new Set(currentFiles);
  for (const sha of shas) {
    const raw = tryExecText("git", ["show", `${sha}:scripts/health/ratchet.json`], repoRoot);
    if (!raw) continue;
    try {
      const parsed = JSON.parse(raw);
      for (const k of Object.keys(parsed?.files || {})) seenFiles.add(k);
    } catch {
      // ignore unparseable historical snapshot
    }
  }
  const graduated = [...seenFiles].filter((k) => !currentFiles.has(k)).length;
  return { tightenCount100: shas.length, graduated };
}

function buildRsiSummary({ repoRoot, fileLines, topBigFiles, topDuplicates, fixHotspots, benchHistory }) {
  const ratchet = readRatchetFile(repoRoot);
  const lim = ratchet?.limits || {};
  const fileBuffer = typeof lim.fileBuffer === "number" ? lim.fileBuffer : 50;
  const rFiles = ratchet?.files || {};
  const files = Object.entries(rFiles)
    .map(([p, base]) => {
      const loc = fileLines.get(p) || 0;
      const limit = base + fileBuffer;
      const headroom = limit - loc;
      return { path: p, loc, base, limit, headroom };
    })
    .sort((a, b) => a.headroom - b.headroom || b.loc - a.loc);

  const headroomZero = files.filter((f) => f.headroom <= 5).length;
  const { tightenCount100, graduated } = computeRatchetHistoryStats(repoRoot, ratchet);

  const webBenchCount = benchHistory.filter(
    (r) => r?.web && Object.keys(r.web).length > 0
  ).length;
  const benchTotal = benchHistory.length;
  const webBenchCoverage = benchTotal > 0 ? Number(((webBenchCount / benchTotal) * 100).toFixed(1)) : 0;

  const fixCountMap = new Map(fixHotspots.map((h) => [h.path, h.fixCount]));
  const targets = [];
  const usedPaths = new Set();

  // 1. Tightest monolith exemptions
  for (const f of files.slice(0, 2)) {
    if (targets.length >= 5) break;
    usedPaths.add(f.path);
    targets.push({
      rank: targets.length + 1,
      kind: "monolith",
      path: f.path,
      line: 1,
      metric: `${f.loc.toLocaleString("zh-CN")} / ${f.limit.toLocaleString("zh-CN")} 行`,
      fixCount100: fixCountMap.get(f.path) || 0,
      reason: f.headroom <= 0 ? "已触及豁免上限" : `豁免余量仅剩 ${f.headroom} 行`,
    });
  }

  // 2. Highest fix-churn hotspots (non-test)
  for (const h of fixHotspots) {
    if (targets.length >= 4) break;
    if (usedPaths.has(h.path)) continue;
    usedPaths.add(h.path);
    targets.push({
      rank: targets.length + 1,
      kind: "rework_hotspot",
      path: h.path,
      line: 1,
      metric: `近 100 提交修复 ${h.fixCount} 次 · 共改 ${h.totalCount} 次`,
      fixCount100: h.fixCount,
      reason: "高频修复聚集非测试文件，建议排查重复根因",
    });
  }

  // 3. Top cross-file duplicate pair
  if (targets.length < 5 && topDuplicates.length > 0) {
    const dup = topDuplicates[0];
    targets.push({
      rank: targets.length + 1,
      kind: "duplicate",
      path: dup.fileA,
      line: dup.sampleLineA || 1,
      metric: `${dup.dupLines} 行重复 · ${dup.similarity}% 相似`,
      fixCount100: fixCountMap.get(dup.fileA) || 0,
      reason: `与 ${dup.fileB.split("/").pop()} 存在跨文件相似块`,
    });
  }

  // Fill remaining slots from top monoliths/hotspots if needed
  for (const h of fixHotspots) {
    if (targets.length >= 5) break;
    if (usedPaths.has(h.path)) continue;
    usedPaths.add(h.path);
    targets.push({
      rank: targets.length + 1,
      kind: "rework_hotspot",
      path: h.path,
      line: 1,
      metric: `近 100 提交修复 ${h.fixCount} 次 · 共改 ${h.totalCount} 次`,
      fixCount100: h.fixCount,
      reason: "高频修复聚集非测试文件",
    });
  }

  return {
    ratchet: {
      graduated,
      exemptFiles: files.length,
      monoliths: topBigFiles.length,
      headroomZero,
      tightenCount100,
      files: files.slice(0, 8),
      fileBuffer,
      maxDebtMarkers: typeof lim.maxDebtMarkers === "number" ? lim.maxDebtMarkers : null,
      maxCodeDebtMarkers: typeof lim.maxCodeDebtMarkers === "number" ? lim.maxCodeDebtMarkers : null,
      maxDupLines: typeof lim.maxDupLines === "number" ? lim.maxDupLines : null,
    },
    targets,
    fixHotspots,
    meta: {
      guardRules: countGuardRules(repoRoot),
      postmortems: countPostmortems(repoRoot),
      webBenchCount,
      benchTotal,
      webBenchCoverage,
    },
  };
}

main().catch((err) => {
  console.error("[health] Fatal:", err);
  process.exit(1);
});
