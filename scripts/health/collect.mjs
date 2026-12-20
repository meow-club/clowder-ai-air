#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot & System Complexity Collector (zero third-party dependencies).
 *
 * Scans first-parent commits on HEAD, tracks:
 * - Size & Test shield: LOC (Go/Web biz & test), test count, real CI test durations
 * - System Complexity (AI Cognitive Load):
 *     1) Weighted mean file LOC = sum(L^2)/sum(L) (baseline 600 LOC)
 *     2) Go long functions >= 100 LOC (baseline 80)
 *     3) Go internal/* net cross-package coupling edges (excluding server assembly & shared foundations, baseline 16)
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
  analyzeSourceBuffer,
  classifyFile,
  computeComplexityIndex,
  isComplexityTracked,
  topModule,
} from "./analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function parseArgs(argv) {
  const args = {
    outDir: path.join(REPO_ROOT, "dist/health"),
    ciCache: path.join(REPO_ROOT, "dist/health/ci-cache.json"),
    skipCI: false,
    ciLimit: 100,
    repoSlug: "meow-club/clowder-ai-air",
  };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === "--out" && argv[i + 1]) args.outDir = path.resolve(argv[++i]);
    else if (k === "--ci-cache" && argv[i + 1]) args.ciCache = path.resolve(argv[++i]);
    else if (k === "--skip-ci") args.skipCI = true;
    else if (k === "--ci-limit" && argv[i + 1]) args.ciLimit = parseInt(argv[++i], 10) || 100;
    else if (k === "--repo" && argv[i + 1]) args.repoSlug = argv[++i];
  }
  return args;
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

function parseRename(rawPath) {
  if (!rawPath.includes(" => ")) return [null, rawPath];
  const m = rawPath.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (m) {
    const oldP = (m[1] + m[2] + m[4]).replace(/\/+/g, "/");
    const newP = (m[1] + m[3] + m[4]).replace(/\/+/g, "/");
    return [oldP, newP];
  }
  const [oldP, newP] = rawPath.split(" => ", 2);
  return [oldP, newP];
}

/**
 * Batch-read git blobs via a single `git cat-file --batch` invocation.
 * Returns Map<spec, Buffer | null> where spec is `${commitHash}:${filePath}`.
 */
function batchReadGitBlobs(specs) {
  const result = new Map();
  if (specs.length === 0) return result;
  const uniqueSpecs = [...new Set(specs)];
  const input = uniqueSpecs.join("\n") + "\n";
  const proc = spawnSync("git", ["cat-file", "--batch"], {
    cwd: REPO_ROOT,
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (proc.error) throw proc.error;
  const buf = proc.stdout;
  let offset = 0;
  let idx = 0;
  while (offset < buf.length && idx < uniqueSpecs.length) {
    const nl = buf.indexOf(10, offset);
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
    offset += size + 1; // skip trailing \n
  }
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

function countTestsAndDebt(hash) {
  const goOut = tryExecText("git", ["grep", "-c", "-E", "^func Test", hash, "--", "*_test.go"]);
  const webOut = tryExecText("git", [
    "grep", "-c", "-E", "(^|[^a-zA-Z0-9_])(it|test)\\(", hash, "--", "web/tests/", "web/src/",
  ]);
  const debtOut = tryExecText("git", [
    "grep", "-c", "-E", "(TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|t\\.Skip)",
    hash, "--", "internal/", "cmd/", "web/src/",
  ]);
  const goTests = sumGrepCounts(goOut);
  const webTests = sumGrepCounts(webOut, (f) => f.includes(".test.") || f.includes(".spec.") || f.includes("/tests/"));
  const debt = sumGrepCounts(debtOut);
  return { goTests, webTests, debt };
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
    return cache;
  }

  const runs = runsData.workflow_runs;
  let fetched = 0;
  for (const r of runs) {
    if (r.conclusion !== "success") continue;
    const sha = r.head_sha;
    if (!sha || cache[sha]) continue;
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
        const st = j.steps.find((s) => /unit test web/i.test(s.name || ""));
        if (st?.started_at && st?.completed_at) {
          webSec = Math.max(1, Math.round((Date.parse(st.completed_at) - Date.parse(st.started_at)) / 1000));
        }
      }
    }
    if (goSec !== null || webSec !== null) {
      cache[sha] = {
        runId: r.id,
        goSec: goSec ?? 0,
        webSec: webSec ?? 0,
        totalSec: (goSec ?? 0) + (webSec ?? 0),
        at: r.updated_at || r.created_at,
      };
      fetched++;
    }
  }

  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return cache;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

async function main() {
  const t0 = Date.now();
  const args = parseArgs(process.argv);

  const rawLog = execText("git", [
    "log", "--first-parent", "--reverse",
    "--format=@@@%H|%h|%at|%an|%ae|%s",
    "--numstat",
  ]);

  const commitsRaw = [];
  let cur = null;
  for (const line of rawLog.split("\n")) {
    if (line.startsWith("@@@")) {
      if (cur) commitsRaw.push(cur);
      const parts = line.slice(3).split("|");
      cur = {
        hash: parts[0],
        short: parts[1],
        ts: parseInt(parts[2], 10),
        authorRaw: parts[3] || "",
        emailRaw: parts[4] || "",
        subject: parts.slice(5).join("|"),
        files: [],
      };
    } else if (cur && line.includes("\t")) {
      const segs = line.split("\t");
      if (segs.length >= 3) {
        const a = segs[0] === "-" ? 0 : parseInt(segs[0], 10) || 0;
        const d = segs[1] === "-" ? 0 : parseInt(segs[1], 10) || 0;
        cur.files.push([a, d, segs.slice(2).join("\t")]);
      }
    }
  }
  if (cur) commitsRaw.push(cur);

  // Collect all (commit:path) specs needed for incremental complexity analysis in ONE batch git call
  const blobSpecs = [];
  for (const c of commitsRaw) {
    for (const [, , rawP] of c.files) {
      const [, newP] = parseRename(rawP);
      if (isComplexityTracked(newP)) {
        blobSpecs.push(`${c.hash}:${newP}`);
      }
    }
  }
  const tBatch = Date.now();
  const blobs = batchReadGitBlobs(blobSpecs);
  console.error(`[health] Batch-read ${blobs.size} tracked blobs in ${((Date.now() - tBatch) / 1000).toFixed(2)}s`);

  const ciMap = args.skipCI ? {} : await fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit);

  const authors = { ...KNOWN_AUTHORS };
  const fileLines = new Map();
  const fileAnalysis = new Map(); // filePath -> analyzeBlob result
  const dupTracker = new DuplicationTracker();

  let curGoDeps = 0;
  let curWebDeps = 0;
  let curTables = 0;
  let curGoTests = 0;
  let curWebTests = 0;
  let curDebt = 0;

  const n = commitsRaw.length;
  const sampleIndices = new Set();
  for (let i = 0; i < n; i += 8) sampleIndices.add(i);
  for (let i = Math.max(0, n - 25); i < n; i++) sampleIndices.add(i);
  sampleIndices.add(n - 1);

  const fixWindow = [];
  const wsBytesWindow = [];
  const records = [];

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0;
    let deletedCode = 0;
    let commitWorksetBytes = 0;
    const modules = new Set();
    let touchedGoMod = false;
    let touchedPkg = false;
    let touchedStore = false;

    for (const [a, d, rawP] of c.files) {
      const [oldP, newP] = parseRename(rawP);
      let nextVal;
      if (oldP !== null && fileLines.has(oldP)) {
        nextVal = Math.max(0, fileLines.get(oldP) + a - d);
        fileLines.delete(oldP);
        fileAnalysis.delete(oldP);
        dupTracker.updateFile(oldP, null);
      } else {
        nextVal = Math.max(0, (fileLines.get(newP) || 0) + a - d);
      }
      if (nextVal === 0) {
        fileLines.delete(newP);
      } else {
        fileLines.set(newP, nextVal);
      }

      if (isComplexityTracked(newP)) {
        const buf = blobs.get(`${c.hash}:${newP}`) ?? null;
        if (!buf) {
          fileAnalysis.delete(newP);
          dupTracker.updateFile(newP, null);
        } else {
          const info = analyzeSourceBuffer(newP, buf);
          fileAnalysis.set(newP, info);
          if (!BOOT_DOCS.has(newP)) {
            commitWorksetBytes += info.bytes;
            dupTracker.updateFile(newP, info.dup);
          }
        }
      }

      const { isCode } = classifyFile(newP);
      if (isCode) {
        addedCode += a;
        deletedCode += d;
        modules.add(topModule(newP));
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
      const snap = countTestsAndDebt(c.hash);
      curGoTests = snap.goTests;
      curWebTests = snap.webTests;
      curDebt = snap.debt;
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
    let totalLongFuncs = 0;
    let bootBytes = 0;
    const edgeSet = new Set();
    for (const [p, info] of fileAnalysis.entries()) {
      if (BOOT_DOCS.has(p)) {
        bootBytes += info.bytes;
      } else {
        totalLongFuncs += info.longFuncs;
        for (const e of info.edges) edgeSet.add(e);
      }
    }

    const wFileLoc = bizNonCssSum > 0 ? Math.round(bizNonCssSqSum / bizNonCssSum) : 0;
    const couplingGraph = analyzeCouplingGraph(edgeSet);
    const coupling = couplingGraph.coupling;
    const totalCoupling = couplingGraph.totalEdges;
    const maxChainDepth = couplingGraph.maxDepth;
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
    fixWindow.push(isFix ? 1 : 0);
    if (fixWindow.length > 20) fixWindow.shift();
    const fixRate = Number(((fixWindow.reduce((s, v) => s + v, 0) / fixWindow.length) * 100).toFixed(1));

    const aid = normAuthor(c.authorRaw, c.emailRaw);
    if (!authors[aid]) {
      authors[aid] = {
        id: aid,
        name: c.authorRaw || aid,
        handle: c.emailRaw || "",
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
      fixRate,
      isFix,
      isRefactor,
      // System complexity & cognitive load fields
      complexity,
      wFileLoc,
      longFuncs: totalLongFuncs,
      coupling,
      totalCoupling,
      maxChainDepth,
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

  // Final HEAD complexity hotspots (longest Go functions + heaviest React state components)
  const goFuncHotspots = [];
  const webStateHotspots = [];
  for (const [p, info] of fileAnalysis.entries()) {
    if (info.goFuncDetails && info.goFuncDetails.length > 0) {
      for (const fn of info.goFuncDetails) {
        goFuncHotspots.push({
          kind: "Go 函数",
          path: p,
          line: fn.line,
          label: `${fn.name}()`,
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
  webStateHotspots.sort((a, b) => b.score - a.score);
  const complexityHotspots = [...goFuncHotspots.slice(0, 8), ...webStateHotspots.slice(0, 6)]
    .sort((a, b) => b.score - a.score)
    .slice(0, 12);

  const topDuplicates = dupTracker.getTopPairs({ top: 15 });

  const ciMeasuredCount = records.filter((r) => r.testSec !== null).length;
  const payload = {
    repo: args.repoSlug,
    branch: "main",
    generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount,
    complexityBaseline: COMPLEXITY_BASE,
    authors: Object.values(authors),
    topBigFiles: topBigFiles.slice(0, 15),
    complexityHotspots,
    topDuplicates,
    commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  const metricsPath = path.join(args.outDir, "metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(payload), "utf8");

  const tplPath = path.join(__dirname, "template.html");
  const tpl = fs.readFileSync(tplPath, "utf8");
  const safeJson = JSON.stringify(payload).replace(/<\//g, "<\\/");
  const rendered = tpl.replace("__INLINE_METRICS__", safeJson);
  fs.writeFileSync(path.join(args.outDir, "index.html"), rendered, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const last = records[records.length - 1];
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} CI timings) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} | Complexity=${last.complexity}x (wFile=${last.wFileLoc}, funcs=${last.longFuncs}, netEdges=${last.coupling}/${last.totalCoupling ?? last.coupling}, depth=${last.maxChainDepth ?? 0}, boot=${last.bootKB}KB, dup=${last.dupRate}%, cog~${last.cogTokK}k tok)\n` +
    `         Tests=${last.tests} | BigFiles=${last.bigFiles} | Tables=${last.tables} | FixRate20=${last.fixRate}%`
  );
}

main().catch((err) => {
  console.error("[health] Fatal:", err);
  process.exit(1);
});
