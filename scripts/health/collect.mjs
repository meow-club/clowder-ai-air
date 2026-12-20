#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot Health Metrics Collector (zero third-party dependencies).
 *
 * Scans first-parent commits on HEAD, tracks exact file line counts, monoliths,
 * SQLite tables, dependencies, test counts, debt markers, rework rate, and
 * optionally merges real CI test durations from GitHub Actions (`ci.yml`).
 *
 * Usage:
 *   node scripts/health/collect.mjs [--out dist/health] [--ci-cache .health-ci-cache.json] [--skip-ci] [--ci-limit 60]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
    else if (k === "--ci-limit" && argv[i + 1]) args.ciLimit = parseInt(argv[++i], 10) || 60;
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

function classifyFile(filePath) {
  if (filePath.endsWith("_test.go")) return { cat: "go_test", isCode: true };
  if (filePath.endsWith(".go")) return { cat: "go_biz", isCode: true };
  if (filePath.startsWith("web/")) {
    if ((/(\.test\.|\.spec\.|\/tests\/)/.test(filePath)) && /\.(ts|tsx|js|jsx)$/.test(filePath)) {
      return { cat: "web_test", isCode: true };
    }
    if (filePath.startsWith("web/src/") && /\.(ts|tsx|css)$/.test(filePath)) {
      return { cat: "web_biz", isCode: true };
    }
  }
  return { cat: "other", isCode: false };
}

function topModule(filePath) {
  const parts = filePath.split("/");
  if (parts.length >= 2 && (parts[0] === "internal" || parts[0] === "cmd" || parts[0] === "web")) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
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

function fetchRealCIDurations(repoSlug, cachePath, limit) {
  let cache = {};
  if (fs.existsSync(cachePath)) {
    try {
      cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {
      cache = {};
    }
  }
  // Check gh availability
  const ghCheck = tryExecText("gh", ["auth", "status"]);
  if (!ghCheck && !process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) {
    console.error("[health] gh CLI unavailable or unauthenticated; using cached CI durations only.");
    return cache;
  }

  const runsRaw = tryExecText("gh", [
    "api",
    `repos/${repoSlug}/actions/workflows/ci.yml/runs?branch=main&status=completed&per_page=${Math.min(100, limit)}`,
  ]);
  if (!runsRaw) return cache;

  let runs = [];
  try {
    runs = JSON.parse(runsRaw).workflow_runs || [];
  } catch {
    return cache;
  }

  let fetched = 0;
  for (const r of runs) {
    if (r.conclusion !== "success") continue;
    const sha = r.head_sha;
    if (!sha || cache[sha]) continue;
    const jobsRaw = tryExecText("gh", ["api", `repos/${repoSlug}/actions/runs/${r.id}/jobs`]);
    if (!jobsRaw) continue;
    try {
      const jobs = JSON.parse(jobsRaw).jobs || [];
      let goSec = null;
      let webSec = null;
      for (const j of jobs) {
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
    } catch {
      // ignore malformed response
    }
  }

  if (fetched > 0) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(cache, null, 2), "utf8");
    console.error(`[health] Fetched ${fetched} new CI duration records (total cached: ${Object.keys(cache).length}).`);
  }
  return cache;
}

function main() {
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

  const ciMap = args.skipCI ? {} : fetchRealCIDurations(args.repoSlug, args.ciCache, args.ciLimit);

  const authors = { ...KNOWN_AUTHORS };
  const fileLines = new Map();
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
  const records = [];

  for (let idx = 0; idx < n; idx++) {
    const c = commitsRaw[idx];
    let addedCode = 0;
    let deletedCode = 0;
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
      } else {
        nextVal = Math.max(0, (fileLines.get(newP) || 0) + a - d);
      }
      if (nextVal === 0) fileLines.delete(newP);
      else fileLines.set(newP, nextVal);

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

    let goBiz = 0, goTest = 0, webBiz = 0, webTest = 0;
    let bigFiles = 0, maxLoc = 0, maxFile = "";
    for (const [p, ln] of fileLines.entries()) {
      const { cat } = classifyFile(p);
      if (cat === "go_biz") {
        goBiz += ln;
        if (ln >= 1000) bigFiles++;
        if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
      } else if (cat === "go_test") {
        goTest += ln;
      } else if (cat === "web_biz") {
        webBiz += ln;
        if (!p.endsWith(".css")) {
          if (ln >= 1000) bigFiles++;
          if (ln > maxLoc) { maxLoc = ln; maxFile = p; }
        }
      } else if (cat === "web_test") {
        webTest += ln;
      }
    }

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
      testSec: ci ? ci.totalSec : null,
      goTestSec: ci ? ci.goSec : null,
      webTestSec: ci ? ci.webSec : null,
      ciRunId: ci ? ci.runId : null,
    });
  }

  const topBigFiles = [];
  for (const [p, ln] of fileLines.entries()) {
    const { cat } = classifyFile(p);
    if ((cat === "go_biz" || (cat === "web_biz" && !p.endsWith(".css"))) && ln >= 1000) {
      topBigFiles.push({ path: p, loc: ln, kind: cat === "go_biz" ? "Go" : "Web" });
    }
  }
  topBigFiles.sort((a, b) => b.loc - a.loc);

  const ciMeasuredCount = records.filter((r) => r.testSec !== null).length;
  const payload = {
    repo: args.repoSlug,
    branch: "main",
    generatedAt: Math.floor(Date.now() / 1000),
    ciMeasuredCount,
    authors: Object.values(authors),
    topBigFiles: topBigFiles.slice(0, 15),
    commits: records,
  };

  fs.mkdirSync(args.outDir, { recursive: true });
  const metricsPath = path.join(args.outDir, "metrics.json");
  fs.writeFileSync(metricsPath, JSON.stringify(payload), "utf8");

  const tplPath = path.join(__dirname, "template.html");
  const tpl = fs.readFileSync(tplPath, "utf8");
  // Embed metrics.json inline as fallback for file:// preview while supporting live fetch('./metrics.json')
  const safeJson = JSON.stringify(payload).replace(/<\//g, "<\\/");
  const rendered = tpl.replace("__INLINE_METRICS__", safeJson);
  fs.writeFileSync(path.join(args.outDir, "index.html"), rendered, "utf8");

  const elapsed = ((Date.now() - t0) / 1000).toFixed(2);
  const last = records[records.length - 1];
  console.log(
    `[health] Built ${records.length} commits (${ciMeasuredCount} with real CI test timings) in ${elapsed}s -> ${args.outDir}\n` +
    `         LOC=${last.total} (test ${last.testRatio}%) | Tests=${last.tests} | BigFiles=${last.bigFiles} | Tables=${last.tables} | FixRate20=${last.fixRate}%`
  );
}

main();
