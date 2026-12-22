#!/usr/bin/env node
/**
 * Clowder-L Anti-Rot Ratchet Guard & Agent Complexity Hotspot Scanner.
 * Zero third-party dependencies. Shares analysis primitives with `collect.mjs` via `analyzer.mjs`.
 *
 * Usage:
 *   node scripts/health/check.mjs                     # Run hard ratchet gate against current workspace
 *   node scripts/health/check.mjs --hotspots [N]      # Print Top N complexity hotspots for Agent/human refactoring
 *   node scripts/health/check.mjs --hotspots --dir internal/engine --json
 *   node scripts/health/check.mjs --ratchet           # One-way tighten ratchet.json downward after refactoring
 *   node scripts/health/check.mjs --github-summary    # Run gate and append Markdown summary to $GITHUB_STEP_SUMMARY
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BOOT_DOCS,
  DuplicationTracker,
  LONG_FUNC_MIN_LOC,
  analyzeCouplingGraph,
  analyzeWebCouplingGraph,
  analyzeSourceBuffer,
  analyzeGoSources,
  buildWebModuleEdgeSet,
  classifyFile,
  computeComplexityIndex,
  countCodeDebtMarkers,
  countDebtMarkers,
  countTestSkips,
  findWebFoundationViolations,
  isBizNonCss,
  isDebtTracked,
  isTestFile,
} from "./analyzer.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "../..");
const DEFAULT_RATCHET_PATH = path.join(__dirname, "ratchet.json");

export const DOC_LINK_CHECK_FILES = new Set([
  "AGENTS.md",
  "DESIGN.md",
  "docs/ui-review-cases.md",
]);

const DOC_EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|tel:|data:|file:|clowder:)/i;
const DOC_FENCE_RE = /^\s*(```|~~~)/;
const DOC_INLINE_CODE_RE = /`[^`]*`/g;
const DOC_MD_LINK_RE = /!?\[[^\]]*\]\(([^)\r\n]+)\)/g;
const DOC_LINK_TITLE_RE = /\s+(?:"[^"]*"|'[^']*')\s*$/;

function isDocLinkCheckFile(rel) {
  const norm = rel.replace(/\\/g, "/");
  return DOC_LINK_CHECK_FILES.has(norm) || /^docs\/postmortem\/.+\.md$/.test(norm);
}

function normalizeDocLinkTarget(raw) {
  let target = raw.trim();
  if (target.startsWith("<") && target.endsWith(">")) {
    target = target.slice(1, -1).trim();
  } else {
    target = target.replace(DOC_LINK_TITLE_RE, "").trim();
  }
  if (!target || target.startsWith("#") || DOC_EXTERNAL_SCHEME_RE.test(target)) {
    return null;
  }
  if (/<[^>]+>/.test(target) || target.includes("${") || /\{[^}]+\}/.test(target) || target.includes("...")) {
    return null;
  }
  let clean = target.split("#", 1)[0].split("?", 1)[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // Keep raw target if percent-decoding fails.
  }
  return clean ? { raw: target, clean } : null;
}

/**
 * Validate relative local file links in core governance Markdown docs.
 * Skips fenced code blocks, inline code, external URLs, anchors, and placeholders.
 */
export function scanDocLinks(rootDir, files) {
  const issues = [];
  for (const rel of files) {
    const normRel = rel.replace(/\\/g, "/");
    if (!isDocLinkCheckFile(normRel)) continue;
    const abs = path.join(rootDir, normRel);
    let stat;
    try {
      stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      continue;
    }
    const lines = fs.readFileSync(abs, "utf8").replace(/\r\n/g, "\n").split("\n");
    let fence = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const fenceMatch = line.match(DOC_FENCE_RE);
      if (fenceMatch) {
        if (!fence) fence = fenceMatch[1];
        else if (line.trimStart().startsWith(fence)) fence = null;
        continue;
      }
      if (fence) continue;
      const stripped = line.replace(DOC_INLINE_CODE_RE, "");
      DOC_MD_LINK_RE.lastIndex = 0;
      let match;
      while ((match = DOC_MD_LINK_RE.exec(stripped)) !== null) {
        const parsed = normalizeDocLinkTarget(match[1]);
        if (!parsed) continue;
        const resolved = path.resolve(rootDir, path.dirname(normRel), parsed.clean);
        const relFromRoot = path.relative(rootDir, resolved);
        const escapesRoot = relFromRoot === ".." || relFromRoot.startsWith(".." + path.sep) || path.isAbsolute(relFromRoot);
        if (escapesRoot || !fs.existsSync(resolved)) {
          issues.push({ file: normRel, line: i + 1, target: parsed.raw });
        }
      }
    }
  }
  return issues;
}

export const HARD_GO_PERF_RULES = new Set([
  "loop-regexp-compile",
  "ticker-no-stop",
  "loop-sql-query",
  "loop-subprocess",
]);

export const WIDE_TABLE_WARN_COLS = 40;

const STORE_SCHEMA_FILE = "internal/store/store_schema.go";
const STORE_MIGRATIONS_FILE = "internal/store/store_migrations.go";
const SQL_CONSTRAINT_PREFIX_RE = /^(?:PRIMARY\s+KEY|UNIQUE|FOREIGN\s+KEY|CHECK|CONSTRAINT)\b/i;

function extractGoStringLiterals(src) {
  const literals = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "`") {
      const start = i + 1;
      i++;
      while (i < n && src[i] !== "`") i++;
      literals.push(src.slice(start, i));
      i++;
      continue;
    }
    if (ch === '"') {
      i++;
      let out = "";
      while (i < n && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < n) {
          out += src[i + 1];
          i += 2;
        } else {
          out += src[i++];
        }
      }
      literals.push(out);
      i++;
      continue;
    }
    i++;
  }
  return literals;
}

function stripSqlComments(sql) {
  let out = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "'") {
      out += ch;
      i++;
      while (i < n) {
        out += sql[i];
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += sql[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function unquoteSqlIdent(raw) {
  const s = raw.trim();
  if (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("`") && s.endsWith("`")) ||
    (s.startsWith("[") && s.endsWith("]"))
  ) {
    return s.slice(1, -1).toLowerCase();
  }
  return s.toLowerCase();
}

function splitTopLevelSqlItems(body) {
  const items = [];
  let cur = "";
  let depth = 0;
  let inSingleQuote = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (inSingleQuote) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") {
          cur += body[i + 1];
          i++;
        } else {
          inSingleQuote = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      items.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) items.push(cur);
  return items;
}

function parseCreateTableStatements(sql, tables) {
  const clean = stripSqlComments(sql);
  const re = /\bCREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)\s*\(/gi;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const tableName = unquoteSqlIdent(m[1]);
    let idx = re.lastIndex;
    let depth = 1;
    let inSingleQuote = false;
    while (idx < clean.length && depth > 0) {
      const ch = clean[idx];
      if (inSingleQuote) {
        if (ch === "'") {
          if (clean[idx + 1] === "'") {
            idx += 2;
            continue;
          }
          inSingleQuote = false;
        }
      } else if (ch === "'") {
        inSingleQuote = true;
      } else if (ch === "(") {
        depth++;
      } else if (ch === ")") {
        depth--;
      }
      idx++;
    }
    const body = clean.slice(re.lastIndex, idx - 1);
    const cols = tables.get(tableName) || new Set();
    for (const rawItem of splitTopLevelSqlItems(body)) {
      const item = rawItem.trim();
      if (!item || SQL_CONSTRAINT_PREFIX_RE.test(item)) continue;
      const colMatch = item.match(/^([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)/);
      if (colMatch) cols.add(unquoteSqlIdent(colMatch[1]));
    }
    tables.set(tableName, cols);
    re.lastIndex = idx;
  }
}

function applyAlterTableStatements(sql, tables) {
  const clean = stripSqlComments(sql);
  const stmtRe = /\bALTER\s+TABLE\s+([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)\s+(ADD|DROP|RENAME)\s+(?:COLUMN\s+)?([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?)(?:\s+TO\s+([`"\[]?[A-Za-z_][A-Za-z0-9_]*[`"\]]?))?/gi;
  let m;
  while ((m = stmtRe.exec(clean)) !== null) {
    const tableName = unquoteSqlIdent(m[1]);
    const op = m[2].toUpperCase();
    const colA = unquoteSqlIdent(m[3]);
    const colB = m[4] ? unquoteSqlIdent(m[4]) : "";
    let cols = tables.get(tableName);
    if (!cols) {
      cols = new Set();
      tables.set(tableName, cols);
    }
    if (op === "ADD") {
      cols.add(colA);
    } else if (op === "DROP") {
      cols.delete(colA);
    } else if (op === "RENAME" && colB) {
      cols.delete(colA);
      cols.add(colB);
    }
  }
}

/**
 * Scan effective SQLite table column counts from store_schema.go + store_migrations.go.
 * Returns [{ table, cols, columns }] sorted by cols descending, then table ascending.
 */
export function scanStoreTableColumns(rootDir, files) {
  const fileSet = new Set((files || []).map((f) => f.replace(/\\/g, "/")));
  const tables = new Map();

  const readIfTracked = (rel) => {
    if (fileSet.size > 0 && !fileSet.has(rel)) return null;
    const abs = path.join(rootDir, rel);
    try {
      if (!fs.statSync(abs).isFile()) return null;
      return fs.readFileSync(abs, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      return null;
    }
  };

  const schemaSrc = readIfTracked(STORE_SCHEMA_FILE);
  if (schemaSrc) {
    for (const lit of extractGoStringLiterals(schemaSrc)) {
      parseCreateTableStatements(lit, tables);
    }
  }

  const migSrc = readIfTracked(STORE_MIGRATIONS_FILE);
  if (migSrc) {
    for (const lit of extractGoStringLiterals(migSrc)) {
      applyAlterTableStatements(lit, tables);
    }
  }

  return [...tables.entries()]
    .map(([table, colSet]) => {
      const columns = [...colSet].sort();
      return { table, cols: columns.length, columns };
    })
    .sort((a, b) => b.cols - a.cols || a.table.localeCompare(b.table));
}

export const DEFAULT_LIMITS = {
  newFileMaxLoc: 800,
  fileBuffer: 50,
  newFuncMaxLoc: LONG_FUNC_MIN_LOC,
  funcBuffer: 20,
  newComponentMaxStates: 25,
  stateBuffer: 3,
  agentsMdMaxKB: 14,
  bootDocsMaxKB: 24,
};

function listWorkspaceFiles(rootDir) {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: rootDir, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  );
  return out.split("\0").filter(Boolean);
}

/**
 * Scan current on-disk workspace (including unstaged edits and newly created files).
 */
export function scanWorkspace(rootDir = DEFAULT_ROOT, opts = {}) {
  const files = opts.files || listWorkspaceFiles(rootDir);
  const bizFiles = new Map(); // path -> { loc, bytes, kind }
  const goFuncs = new Map();  // key -> { key, path, name, displayName, line, endLine, loc, branches }
  const webFuncs = new Map(); // key -> { key, path, name, displayName, line, endLine, loc, branches }
  const goPerfIssues = [];    // { path, rule, line, detail }
  const webComponents = new Map(); // path -> { path, states, effects, loc }
  const webImportsByFile = new Map(); // path -> string[]
  const knownWebFiles = new Set();
  const dupTracker = new DuplicationTracker();
  const edgeSet = new Set();
  const pkgFanIn = new Map();
  const pkgFanOut = new Map();
  const webPkgFanIn = new Map();
  const webPkgFanOut = new Map();
  let bootBytes = 0;
  let agentsBytes = 0;
  let debtMarkers = 0;
  let codeDebtMarkers = 0;
  let testSkips = 0;
  const debtByFile = new Map();

  const sources = new Map();
  for (const rel of files) {
    const abs = path.join(rootDir, rel);
    let stat;
    try {
      stat = fs.statSync(abs);
      if (!stat.isFile()) continue;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      continue;
    }

    if (BOOT_DOCS.has(rel)) {
      bootBytes += stat.size;
      if (rel === "AGENTS.md") agentsBytes = stat.size;
      continue;
    }

    const biz = isBizNonCss(rel);
    const debtTracked = isDebtTracked(rel) && /\.(go|ts|tsx|mts|cts|js|jsx)$/.test(rel);
    if (!biz && !debtTracked) continue;

    const buf = fs.readFileSync(abs);
    if (debtTracked && !biz) {
      const txt = buf.toString("utf8");
      const cd = countCodeDebtMarkers(txt);
      const ts = isTestFile(rel) ? countTestSkips(txt) : 0;
      const dm = cd + ts;
      if (dm > 0) {
        codeDebtMarkers += cd;
        testSkips += ts;
        debtMarkers += dm;
        debtByFile.set(rel, dm);
      }
      continue;
    }

    sources.set(rel, buf);
  }

  const go = analyzeGoSources(sources);
  for (const [rel, buf] of sources) {
    const info = analyzeSourceBuffer(rel, buf, go.get(rel));
    if (!info) continue;
    if (info.debtCount > 0) {
      codeDebtMarkers += info.codeDebtCount || 0;
      testSkips += info.testSkipCount || 0;
      debtMarkers += info.debtCount;
      debtByFile.set(rel, info.debtCount);
    }

    const { cat } = classifyFile(rel);
    bizFiles.set(rel, {
      path: rel,
      loc: info.loc,
      bytes: info.bytes,
      kind: cat === "go_biz" ? "Go" : "Web",
    });
    if (info.dup) dupTracker.updateFile(rel, info.dup);

    for (const fn of info.goFuncDetails) {
      goFuncs.set(fn.key, { ...fn, path: rel });
    }
    for (const issue of info.goPerfIssues || []) {
      goPerfIssues.push(issue);
    }
    for (const fn of info.webFuncDetails) {
      webFuncs.set(fn.key, { ...fn, path: rel });
    }
    if (cat === "web_biz") {
      knownWebFiles.add(rel);
      if (info.webImports.length > 0) webImportsByFile.set(rel, info.webImports);
    }
    if (info.states > 0 || info.effects > 0) {
      webComponents.set(rel, {
        path: rel,
        states: info.states,
        effects: info.effects,
        loc: info.loc,
      });
    }
    for (const e of info.edges) {
      edgeSet.add(e);
    }
  }

  for (const edge of edgeSet) {
    const [src, dst] = edge.split("->");
    pkgFanOut.set(src, (pkgFanOut.get(src) || 0) + 1);
    pkgFanIn.set(dst, (pkgFanIn.get(dst) || 0) + 1);
  }

  const webEdgeSet = buildWebModuleEdgeSet(webImportsByFile, knownWebFiles);
  const webFoundationViolations = findWebFoundationViolations(webImportsByFile, knownWebFiles);
  for (const edge of webEdgeSet) {
    const [src, dst] = edge.split("->");
    webPkgFanOut.set(src, (webPkgFanOut.get(src) || 0) + 1);
    webPkgFanIn.set(dst, (webPkgFanIn.get(dst) || 0) + 1);
  }

  let locSum = 0;
  let locSqSum = 0;
  let bigFilesCount = 0;
  for (const f of bizFiles.values()) {
    locSum += f.loc;
    locSqSum += f.loc * f.loc;
    if (f.loc >= 1000) bigFilesCount++;
  }
  const wFileLoc = locSum > 0 ? Math.round(locSqSum / locSum) : 0;
  const goLongFuncsCount = goFuncs.size;
  const webLongFuncsCount = webFuncs.size;
  const longFuncsCount = goLongFuncsCount + webLongFuncsCount;
  const couplingGraph = analyzeCouplingGraph(edgeSet);
  const webCouplingGraph = analyzeWebCouplingGraph(webEdgeSet);
  const couplingEdges = couplingGraph.coupling;
  const totalCouplingEdges = couplingGraph.totalEdges;
  const maxChainDepth = couplingGraph.maxDepth;
  const webCouplingEdges = webCouplingGraph.coupling;
  const webTotalCouplingEdges = webCouplingGraph.totalEdges;
  const webCycleNodes = webCouplingGraph.cycleNodes;
  const totalNetCouplingEdges = couplingEdges + webCouplingEdges;
  const bootKB = bootBytes / 1024;
  const agentsKB = agentsBytes / 1024;
  const complexity = computeComplexityIndex({
    wFileLoc,
    longFuncs: longFuncsCount,
    coupling: totalNetCouplingEdges,
    bootKB: Number(bootKB.toFixed(1)),
  });

  const pkgHubs = [...new Set([...pkgFanIn.keys(), ...pkgFanOut.keys()])]
    .map((pkg) => ({
      pkg,
      fanIn: pkgFanIn.get(pkg) || 0,
      fanOut: pkgFanOut.get(pkg) || 0,
      total: (pkgFanIn.get(pkg) || 0) + (pkgFanOut.get(pkg) || 0),
    }))
    .sort((a, b) => b.fanIn - a.fanIn || b.total - a.total);

  const webPkgHubs = [...new Set([...webPkgFanIn.keys(), ...webPkgFanOut.keys()])]
    .map((pkg) => ({
      pkg,
      fanIn: webPkgFanIn.get(pkg) || 0,
      fanOut: webPkgFanOut.get(pkg) || 0,
      total: (webPkgFanIn.get(pkg) || 0) + (webPkgFanOut.get(pkg) || 0),
    }))
    .sort((a, b) => b.fanIn - a.fanIn || b.total - a.total);

  const dupSummary = dupTracker.getSummary();
  const goHardPerfIssues = goPerfIssues.filter((i) => HARD_GO_PERF_RULES.has(i.rule));
  const goLoopStringConcat = goPerfIssues.filter((i) => i.rule === "loop-string-concat").length;
  const docLinkIssues = scanDocLinks(rootDir, files);
  const storeTables = scanStoreTableColumns(rootDir, files);
  const widestTable = storeTables[0] || null;
  const wideTableWarnings = storeTables.filter((t) => t.cols >= WIDE_TABLE_WARN_COLS).length;

  return {
    summary: {
      complexity,
      wFileLoc,
      longFuncs: longFuncsCount,
      goLongFuncs: goLongFuncsCount,
      webLongFuncs: webLongFuncsCount,
      bigFiles: bigFilesCount,
      couplingEdges,
      totalCouplingEdges,
      maxChainDepth,
      webCouplingEdges,
      webTotalCouplingEdges,
      webCycleNodes,
      webFoundationViolations: webFoundationViolations.length,
      totalNetCouplingEdges,
      bootKB,
      agentsKB,
      debtMarkers,
      codeDebtMarkers,
      testSkips,
      goHardPerfIssues: goHardPerfIssues.length,
      goLoopStringConcat,
      docLinkIssues: docLinkIssues.length,
      maxTableCols: widestTable ? widestTable.cols : 0,
      maxTableName: widestTable ? widestTable.table : "",
      wideTableWarnings,
      bizFileCount: bizFiles.size,
      bizLoc: locSum,
      dupRate: dupSummary.dupRate,
      dupLines: dupSummary.dupLines,
    },
    bizFiles,
    goFuncs,
    webFuncs,
    goPerfIssues,
    docLinkIssues,
    storeTables,
    webComponents,
    edgeSet,
    netCouplingEdges: couplingGraph.netEdges,
    longestChain: couplingGraph.longestChain,
    webEdgeSet,
    webNetCouplingEdges: webCouplingGraph.netEdges,
    webCycles: webCouplingGraph.cycles,
    webMutualPairs: webCouplingGraph.mutualPairs,
    webFoundationViolations,
    pkgHubs,
    webPkgHubs,
    debtByFile,
    dupTracker,
  };
}

/**
 * Create an initial ratchet baseline snapshot from a scan.
 */
export function buildInitialRatchet(scan, limits = DEFAULT_LIMITS) {
  const files = {};
  for (const f of [...scan.bizFiles.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (f.loc > limits.newFileMaxLoc) files[f.path] = f.loc;
  }

  const goFuncs = {};
  for (const fn of [...scan.goFuncs.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (fn.loc >= limits.newFuncMaxLoc) goFuncs[fn.key] = fn.loc;
  }

  const webFuncs = {};
  for (const fn of [...(scan.webFuncs?.values() || [])].sort((a, b) => a.key.localeCompare(b.key))) {
    if (fn.loc >= limits.newFuncMaxLoc) webFuncs[fn.key] = fn.loc;
  }

  const webStates = {};
  for (const c of [...scan.webComponents.values()].sort((a, b) => a.path.localeCompare(b.path))) {
    if (c.states >= limits.newComponentMaxStates) webStates[c.path] = c.states;
  }

  return {
    version: 1,
    limits: {
      ...limits,
      maxCouplingEdges: scan.summary.couplingEdges,
      maxChainDepth: scan.summary.maxChainDepth,
      maxWebCouplingEdges: scan.summary.webCouplingEdges ?? 0,
      maxWebCycleNodes: 0,
      maxDupLines: scan.summary.dupLines ?? 0,
      maxDebtMarkers: scan.summary.debtMarkers,
      maxCodeDebtMarkers: scan.summary.codeDebtMarkers ?? 0,
      maxGoLoopStringConcat: scan.summary.goLoopStringConcat ?? 0,
    },
    files,
    goFuncs,
    webFuncs,
    webStates,
  };
}

/**
 * Evaluate workspace scan against ratchet baseline.
 * Returns { passed, violations, improvements, warnings }.
 */
export function evaluateRatchet(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...(ratchet.limits || {}) };
  const baseFiles = ratchet.files || {};
  const baseFuncs = ratchet.goFuncs || {};
  const baseWebFuncs = ratchet.webFuncs || {};
  const baseStates = ratchet.webStates || {};

  const violations = [];
  const improvements = [];
  const warnings = [];

  // 1. File size ratchet (new files <= newFileMaxLoc; legacy files <= baseline + fileBuffer)
  for (const f of scan.bizFiles.values()) {
    if (Object.prototype.hasOwnProperty.call(baseFiles, f.path)) {
      const base = baseFiles[f.path];
      const maxAllowed = base + lim.fileBuffer;
      if (f.loc > maxAllowed) {
        violations.push({
          rule: "legacy-file-growth",
          target: f.path,
          actual: f.loc,
          limit: maxAllowed,
          baseline: base,
          message: `${f.path} 膨胀至 ${f.loc} 行，超过存量水位 ${base}（+${lim.fileBuffer} 缓冲 = ${maxAllowed}）；请拆分后再合入`,
        });
      } else if (f.loc <= lim.newFileMaxLoc) {
        improvements.push(`文件 ${f.path} 已瘦身至 ${f.loc} 行（可从存量豁免移除）`);
      } else if (f.loc <= base - 50) {
        improvements.push(`文件 ${f.path} 已瘦身 ${base} -> ${f.loc} 行`);
      }
    } else if (f.loc > lim.newFileMaxLoc) {
      violations.push({
        rule: "new-file-size",
        target: f.path,
        actual: f.loc,
        limit: lim.newFileMaxLoc,
        message: `新增业务文件 ${f.path} 达 ${f.loc} 行，超过新文件上限 ${lim.newFileMaxLoc} 行；请按职责拆模块`,
      });
    }
  }
  for (const oldPath of Object.keys(baseFiles)) {
    if (!scan.bizFiles.has(oldPath)) {
      improvements.push(`存量巨石 ${oldPath} 已删除或拆分（可移除水位）`);
    }
  }

  // 2. Go long function ratchet (new func < newFuncMaxLoc; legacy func <= baseline + funcBuffer)
  for (const fn of scan.goFuncs.values()) {
    if (Object.prototype.hasOwnProperty.call(baseFuncs, fn.key)) {
      const base = baseFuncs[fn.key];
      const maxAllowed = base + lim.funcBuffer;
      if (fn.loc > maxAllowed) {
        violations.push({
          rule: "legacy-func-growth",
          target: `${fn.path}:${fn.line}`,
          actual: fn.loc,
          limit: maxAllowed,
          baseline: base,
          message: `${fn.path}:${fn.line} ${fn.displayName}() 膨胀至 ${fn.loc} 行，超过水位 ${base}（+${lim.funcBuffer} 缓冲 = ${maxAllowed}）`,
        });
      } else if (fn.loc < lim.newFuncMaxLoc) {
        improvements.push(`函数 ${fn.displayName}() 已拆至 ${fn.loc} 行（可移除豁免）`);
      } else if (fn.loc <= base - 30) {
        improvements.push(`函数 ${fn.displayName}() 已瘦身 ${base} -> ${fn.loc} 行`);
      }
    } else if (fn.loc >= lim.newFuncMaxLoc) {
      violations.push({
        rule: "new-long-func",
        target: `${fn.path}:${fn.line}`,
        actual: fn.loc,
        limit: lim.newFuncMaxLoc - 1,
        message: `新增超长 Go 函数 ${fn.path}:${fn.line} ${fn.displayName}() 达 ${fn.loc} 行（上限 < ${lim.newFuncMaxLoc} 行）`,
      });
    }
  }
  for (const oldKey of Object.keys(baseFuncs)) {
    if (!scan.goFuncs.has(oldKey)) {
      improvements.push(`存量长函数 ${oldKey} 已拆解或移除（可收紧水位）`);
    }
  }

  // 2b. Web TypeScript/TSX long function ratchet (new func < newFuncMaxLoc; legacy func <= baseline + funcBuffer)
  for (const fn of (scan.webFuncs?.values() || [])) {
    if (Object.prototype.hasOwnProperty.call(baseWebFuncs, fn.key)) {
      const base = baseWebFuncs[fn.key];
      const maxAllowed = base + lim.funcBuffer;
      if (fn.loc > maxAllowed) {
        violations.push({
          rule: "legacy-web-func-growth",
          target: `${fn.path}:${fn.line}`,
          actual: fn.loc,
          limit: maxAllowed,
          baseline: base,
          message: `${fn.path}:${fn.line} ${fn.displayName}() 膨胀至 ${fn.loc} 行，超过水位 ${base}（+${lim.funcBuffer} 缓冲 = ${maxAllowed}）`,
        });
      } else if (fn.loc < lim.newFuncMaxLoc) {
        improvements.push(`前端函数 ${fn.displayName}() 已拆至 ${fn.loc} 行（可移除豁免）`);
      } else if (fn.loc <= base - 30) {
        improvements.push(`前端函数 ${fn.displayName}() 已瘦身 ${base} -> ${fn.loc} 行`);
      }
    } else if (fn.loc >= lim.newFuncMaxLoc) {
      violations.push({
        rule: "new-web-long-func",
        target: `${fn.path}:${fn.line}`,
        actual: fn.loc,
        limit: lim.newFuncMaxLoc - 1,
        message: `新增超长前端函数 ${fn.path}:${fn.line} ${fn.displayName}() 达 ${fn.loc} 行（上限 < ${lim.newFuncMaxLoc} 行）`,
      });
    }
  }
  for (const oldKey of Object.keys(baseWebFuncs)) {
    if (!scan.webFuncs?.has(oldKey)) {
      improvements.push(`存量前端长函数 ${oldKey} 已拆解或移除（可收紧水位）`);
    }
  }

  // 3. Web component useState ratchet
  for (const c of scan.webComponents.values()) {
    if (Object.prototype.hasOwnProperty.call(baseStates, c.path)) {
      const base = baseStates[c.path];
      const maxAllowed = base + lim.stateBuffer;
      if (c.states > maxAllowed) {
        violations.push({
          rule: "legacy-web-state-growth",
          target: c.path,
          actual: c.states,
          limit: maxAllowed,
          baseline: base,
          message: `${c.path} 状态数增至 ${c.states} 个 useState，超过水位 ${base}（+${lim.stateBuffer} 缓冲 = ${maxAllowed}）；请抽自定义 hook 或子组件`,
        });
      } else if (c.states < lim.newComponentMaxStates) {
        improvements.push(`组件 ${c.path} 状态已降至 ${c.states} 个（可移除豁免）`);
      } else if (c.states <= base - 4) {
        improvements.push(`组件 ${c.path} 状态已缩减 ${base} -> ${c.states}`);
      }
    } else if (c.states >= lim.newComponentMaxStates) {
      violations.push({
        rule: "new-web-state-overload",
        target: c.path,
        actual: c.states,
        limit: lim.newComponentMaxStates - 1,
        message: `新增高状态组件 ${c.path} 含 ${c.states} 个 useState（上限 < ${lim.newComponentMaxStates} 个）`,
      });
    }
  }

  // 4. Global structural limits
  if (typeof lim.maxCouplingEdges === "number" && scan.summary.couplingEdges > lim.maxCouplingEdges) {
    violations.push({
      rule: "coupling-edges",
      target: "internal/*",
      actual: scan.summary.couplingEdges,
      limit: lim.maxCouplingEdges,
      message: `internal/* 净跨包耦合边增至 ${scan.summary.couplingEdges} 条（水位上限 ${lim.maxCouplingEdges} 条，总边 ${scan.summary.totalCouplingEdges}），请勿引入新的横向或反向耦合`,
    });
  } else if (typeof lim.maxCouplingEdges === "number" && scan.summary.couplingEdges < lim.maxCouplingEdges) {
    improvements.push(`净跨包耦合边减少 ${lim.maxCouplingEdges} -> ${scan.summary.couplingEdges}（总边 ${scan.summary.totalCouplingEdges}）`);
  }

  if (typeof lim.maxChainDepth === "number" && scan.summary.maxChainDepth > lim.maxChainDepth) {
    violations.push({
      rule: "coupling-depth",
      target: "internal/*",
      actual: scan.summary.maxChainDepth,
      limit: lim.maxChainDepth,
      message: `internal/* 最长依赖链增至 ${scan.summary.maxChainDepth} 层（水位上限 ${lim.maxChainDepth} 层）：${(scan.longestChain || []).join(" -> ")}`,
    });
  } else if (typeof lim.maxChainDepth === "number" && scan.summary.maxChainDepth < lim.maxChainDepth) {
    improvements.push(`最长依赖链缩短 ${lim.maxChainDepth} -> ${scan.summary.maxChainDepth} 层`);
  }

  if (typeof lim.maxWebCouplingEdges === "number" && (scan.summary.webCouplingEdges ?? 0) > lim.maxWebCouplingEdges) {
    violations.push({
      rule: "web-coupling-edges",
      target: "web/src/*",
      actual: scan.summary.webCouplingEdges,
      limit: lim.maxWebCouplingEdges,
      message: `web/src/* 净跨模块耦合边增至 ${scan.summary.webCouplingEdges} 条（水位上限 ${lim.maxWebCouplingEdges} 条，总边 ${scan.summary.webTotalCouplingEdges}），请勿引入新的反向或跨子域耦合`,
    });
  } else if (typeof lim.maxWebCouplingEdges === "number" && (scan.summary.webCouplingEdges ?? 0) < lim.maxWebCouplingEdges) {
    improvements.push(`前端净跨模块耦合边减少 ${lim.maxWebCouplingEdges} -> ${scan.summary.webCouplingEdges}（总边 ${scan.summary.webTotalCouplingEdges}）`);
  }

  // Hard zero-cycle gate for web/src/* modules (aligned with Go compiler's zero-cycle invariant).
  if ((scan.summary.webCycleNodes ?? 0) > 0) {
    const cycleDesc = (scan.webCycles || [])
      .slice(0, 3)
      .map((c) => c.join(" <-> "))
      .join(" | ");
    violations.push({
      rule: "web-coupling-cycles",
      target: "web/src/*",
      actual: scan.summary.webCycleNodes,
      limit: 0,
      message: `web/src/* 检测到 ${scan.summary.webCycleNodes} 个模块存在循环依赖（硬红线 = 0，不允许放水）：${cycleDesc || "请运行 make health-hotspots 查看环详情"}`,
    });
  }

  // Hard unidirectional boundary for web foundation layers (web/src/lib, web/src/ui).
  for (const fv of scan.webFoundationViolations || []) {
    violations.push({
      rule: "web-foundation-reverse-dep",
      target: fv.fromFile,
      actual: 1,
      limit: 0,
      message: `基础层 ${fv.srcMod} 禁止反向依赖上层模块 ${fv.dstMod}（${fv.fromFile} -> ${fv.toFile}）；请将共享逻辑/类型下沉至 web/src/lib 或通过 props/回调注入`,
    });
  }

  if (typeof lim.maxDupLines === "number" && (scan.summary.dupLines ?? 0) > lim.maxDupLines) {
    const topPairs = scan.dupTracker
      ? scan.dupTracker
          .getTopPairs({ top: 3 })
          .map((d) => `${d.fileA}:${d.sampleLineA} <-> ${d.fileB}:${d.sampleLineB} (${d.dupLines}行)`)
          .join("; ")
      : "";
    violations.push({
      rule: "dup-lines",
      target: "internal/, cmd/, web/src/",
      actual: scan.summary.dupLines,
      limit: lim.maxDupLines,
      message: `跨文件归一化重复代码增至 ${scan.summary.dupLines} 行（水位上限 ${lim.maxDupLines} 行，重复率 ${(scan.summary.dupRate ?? 0).toFixed(2)}%）；请抽取共享辅助模块${topPairs ? `：${topPairs}` : ""}`,
    });
  } else if (typeof lim.maxDupLines === "number" && (scan.summary.dupLines ?? 0) < lim.maxDupLines) {
    improvements.push(`跨文件重复代码减少 ${lim.maxDupLines} -> ${scan.summary.dupLines} 行（${(scan.summary.dupRate ?? 0).toFixed(2)}%）`);
  }

  if (typeof lim.agentsMdMaxKB === "number" && scan.summary.agentsKB > lim.agentsMdMaxKB) {
    violations.push({
      rule: "agents-md-size",
      target: "AGENTS.md",
      actual: scan.summary.agentsKB,
      limit: lim.agentsMdMaxKB,
      message: `AGENTS.md 膨胀至 ${scan.summary.agentsKB} KB（上限 ${lim.agentsMdMaxKB} KB）；请删旧写新控制开机规则税`,
    });
  }

  if (typeof lim.bootDocsMaxKB === "number" && scan.summary.bootKB > lim.bootDocsMaxKB) {
    violations.push({
      rule: "boot-docs-size",
      target: "AGENTS.md + DESIGN.md + CONTRIBUTING.md",
      actual: scan.summary.bootKB,
      limit: lim.bootDocsMaxKB,
      message: `开机规则文档总计膨胀至 ${scan.summary.bootKB} KB（上限 ${lim.bootDocsMaxKB} KB）；请精简热启动文档或将低频/子系统细则下沉至 docs/`,
    });
  }

  if (typeof lim.maxCodeDebtMarkers === "number" && (scan.summary.codeDebtMarkers ?? 0) > lim.maxCodeDebtMarkers) {
    violations.push({
      rule: "code-debt-markers",
      target: "internal/, cmd/, web/src/",
      actual: scan.summary.codeDebtMarkers ?? 0,
      limit: lim.maxCodeDebtMarkers,
      message: `业务债务标记（TODO/FIXME/HACK/@ts-ignore/@ts-expect-error/eslint-disable/oxlint-disable）增至 ${scan.summary.codeDebtMarkers ?? 0} 处（水位上限 ${lim.maxCodeDebtMarkers} 处）`,
    });
  } else if (typeof lim.maxCodeDebtMarkers === "number" && (scan.summary.codeDebtMarkers ?? 0) < lim.maxCodeDebtMarkers) {
    improvements.push(`业务债务标记减少 ${lim.maxCodeDebtMarkers} -> ${scan.summary.codeDebtMarkers ?? 0}`);
  }

  if (typeof lim.maxDebtMarkers === "number" && scan.summary.debtMarkers > lim.maxDebtMarkers) {
    violations.push({
      rule: "debt-markers",
      target: "internal/, cmd/, web/src/",
      actual: scan.summary.debtMarkers,
      limit: lim.maxDebtMarkers,
      message: `放水/债务标记（TODO/FIXME/HACK/@ts-ignore/eslint-disable/oxlint-disable/t.Skip）增至 ${scan.summary.debtMarkers} 处（水位上限 ${lim.maxDebtMarkers} 处）`,
    });
  } else if (typeof lim.maxDebtMarkers === "number" && scan.summary.debtMarkers < lim.maxDebtMarkers) {
    improvements.push(`放水/债务标记减少 ${lim.maxDebtMarkers} -> ${scan.summary.debtMarkers}`);
  }

  // 5. Go AST static performance anti-pattern gates
  for (const issue of scan.goPerfIssues || []) {
    if (!HARD_GO_PERF_RULES.has(issue.rule)) continue;
    violations.push({
      rule: `go-perf:${issue.rule}`,
      target: `${issue.path}:${issue.line}`,
      actual: 1,
      limit: 0,
      message: `${issue.path}:${issue.line} 命中性能红线 [${issue.rule}]：${issue.detail}`,
    });
  }

  const loopConcatCount = scan.summary.goLoopStringConcat ?? 0;
  if (typeof lim.maxGoLoopStringConcat === "number" && loopConcatCount > lim.maxGoLoopStringConcat) {
    const locs = (scan.goPerfIssues || [])
      .filter((i) => i.rule === "loop-string-concat")
      .slice(0, 5)
      .map((i) => `${i.path}:${i.line}`)
      .join(", ");
    violations.push({
      rule: "go-perf:loop-string-concat",
      target: locs || "internal/, cmd/",
      actual: loopConcatCount,
      limit: lim.maxGoLoopStringConcat,
      message: `Go 循环内 string += 拼接增至 ${loopConcatCount} 处（水位上限 ${lim.maxGoLoopStringConcat} 处；请改用 strings.Builder）：${locs}`,
    });
  } else if (typeof lim.maxGoLoopStringConcat === "number" && loopConcatCount < lim.maxGoLoopStringConcat) {
    improvements.push(`Go 循环内 string += 拼接减少 ${lim.maxGoLoopStringConcat} -> ${loopConcatCount}`);
  }

  // 6. Governance doc broken relative link gate (hard limit: 0)
  for (const issue of scan.docLinkIssues || []) {
    violations.push({
      rule: "doc-broken-link",
      target: `${issue.file}:${issue.line}`,
      actual: 1,
      limit: 0,
      message: `${issue.file}:${issue.line} 引用了不存在的仓内路径 ${issue.target}`,
    });
  }

  // 7. Non-blocking SQLite wide-table advisory warning (fixed threshold, never persisted in ratchet.json)
  for (const tbl of scan.storeTables || []) {
    if (tbl.cols >= WIDE_TABLE_WARN_COLS) {
      warnings.push({
        rule: "wide-table-warn",
        target: `${STORE_SCHEMA_FILE}::${tbl.table}`,
        actual: tbl.cols,
        limit: WIDE_TABLE_WARN_COLS,
        message: `SQLite 表 ${tbl.table} 已达 ${tbl.cols} 列（预警阈值 ≥${WIDE_TABLE_WARN_COLS} 列，非阻塞）；请评估是否清理僵尸列、收拢低频稀疏附挂，或为独立子系统拆分小表`,
      });
    }
  }

  return {
    passed: violations.length === 0,
    violations,
    improvements,
    warnings,
  };
}

/**
 * Strictly one-way downward ratchet: never raises any limit or adds new exemptions.
 */
export function computeRatcheted(scan, ratchet) {
  const lim = { ...DEFAULT_LIMITS, ...(ratchet.limits || {}) };
  const next = {
    version: ratchet.version || 1,
    limits: {
      ...lim,
      maxCouplingEdges:
        typeof lim.maxCouplingEdges === "number"
          ? Math.min(lim.maxCouplingEdges, scan.summary.couplingEdges)
          : scan.summary.couplingEdges,
      maxChainDepth:
        typeof lim.maxChainDepth === "number"
          ? Math.min(lim.maxChainDepth, scan.summary.maxChainDepth)
          : scan.summary.maxChainDepth,
      maxWebCouplingEdges:
        typeof lim.maxWebCouplingEdges === "number"
          ? Math.min(lim.maxWebCouplingEdges, scan.summary.webCouplingEdges ?? 0)
          : (scan.summary.webCouplingEdges ?? 0),
      maxWebCycleNodes: 0,
      maxDupLines:
        typeof lim.maxDupLines === "number"
          ? Math.min(lim.maxDupLines, scan.summary.dupLines ?? 0)
          : (scan.summary.dupLines ?? 0),
      maxDebtMarkers:
        typeof lim.maxDebtMarkers === "number"
          ? Math.min(lim.maxDebtMarkers, scan.summary.debtMarkers)
          : scan.summary.debtMarkers,
      maxCodeDebtMarkers:
        typeof lim.maxCodeDebtMarkers === "number"
          ? Math.min(lim.maxCodeDebtMarkers, scan.summary.codeDebtMarkers ?? 0)
          : (scan.summary.codeDebtMarkers ?? 0),
      maxGoLoopStringConcat:
        typeof lim.maxGoLoopStringConcat === "number"
          ? Math.min(lim.maxGoLoopStringConcat, scan.summary.goLoopStringConcat ?? 0)
          : (scan.summary.goLoopStringConcat ?? 0),
    },
    files: {},
    goFuncs: {},
    webFuncs: {},
    webStates: {},
  };
  delete next.limits.wideTableWarnCols;

  let tightened = 0;

  if (next.limits.maxCouplingEdges < lim.maxCouplingEdges) tightened++;
  if (typeof lim.maxChainDepth === "number" && next.limits.maxChainDepth < lim.maxChainDepth) tightened++;
  if (typeof lim.maxWebCouplingEdges === "number" && next.limits.maxWebCouplingEdges < lim.maxWebCouplingEdges) tightened++;
  if (typeof lim.maxWebCycleNodes === "number" && next.limits.maxWebCycleNodes < lim.maxWebCycleNodes) tightened++;
  if (typeof lim.maxDupLines === "number" && next.limits.maxDupLines < lim.maxDupLines) tightened++;
  if (next.limits.maxDebtMarkers < lim.maxDebtMarkers) tightened++;
  if (typeof lim.maxCodeDebtMarkers === "number" && next.limits.maxCodeDebtMarkers < lim.maxCodeDebtMarkers) tightened++;
  if (typeof lim.maxGoLoopStringConcat === "number" && next.limits.maxGoLoopStringConcat < lim.maxGoLoopStringConcat) tightened++;

  for (const [p, base] of Object.entries(ratchet.files || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.bizFiles.get(p);
    if (!cur || cur.loc <= lim.newFileMaxLoc) {
      tightened++;
      continue; // graduated!
    }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.files[p] = nv;
  }

  for (const [k, base] of Object.entries(ratchet.goFuncs || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.goFuncs.get(k);
    if (!cur || cur.loc < lim.newFuncMaxLoc) {
      tightened++;
      continue;
    }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.goFuncs[k] = nv;
  }

  for (const [k, base] of Object.entries(ratchet.webFuncs || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.webFuncs?.get(k);
    if (!cur || cur.loc < lim.newFuncMaxLoc) {
      tightened++;
      continue;
    }
    const nv = Math.min(base, cur.loc);
    if (nv < base) tightened++;
    next.webFuncs[k] = nv;
  }

  for (const [p, base] of Object.entries(ratchet.webStates || {}).sort((a, b) => a[0].localeCompare(b[0]))) {
    const cur = scan.webComponents.get(p);
    if (!cur || cur.states < lim.newComponentMaxStates) {
      tightened++;
      continue;
    }
    const nv = Math.min(base, cur.states);
    if (nv < base) tightened++;
    next.webStates[p] = nv;
  }

  return { next, tightened };
}

/**
 * Build structured hotspot report tailored for Agent & human refactoring discovery.
 */
export function buildHotspotReport(scan, { top = 15, dir = "" } = {}) {
  const prefix = dir ? dir.replace(/^\.\/+/, "").replace(/\/+$/, "") : "";
  const matchDir = (p) => !prefix || p === prefix || p.startsWith(prefix + "/");

  const hotspots = [];
  for (const fn of scan.goFuncs.values()) {
    if (!matchDir(fn.path)) continue;
    hotspots.push({
      kind: "go-func",
      location: `${fn.path}:${fn.line}-${fn.endLine}`,
      path: fn.path,
      line: fn.line,
      endLine: fn.endLine,
      symbol: `${fn.displayName}()`,
      loc: fn.loc,
      branches: fn.branches,
      metric: `${fn.loc} 行 · ${fn.branches} 分支`,
      score: fn.loc + fn.branches * 4,
    });
  }
  for (const fn of (scan.webFuncs?.values() || [])) {
    if (!matchDir(fn.path)) continue;
    hotspots.push({
      kind: "web-func",
      location: `${fn.path}:${fn.line}-${fn.endLine}`,
      path: fn.path,
      line: fn.line,
      endLine: fn.endLine,
      symbol: `${fn.displayName}()`,
      loc: fn.loc,
      branches: fn.branches,
      metric: `${fn.loc} 行 · ${fn.branches} 分支`,
      score: fn.loc + fn.branches * 4,
    });
  }
  for (const c of scan.webComponents.values()) {
    if (!matchDir(c.path)) continue;
    if (c.states + c.effects < 12) continue;
    hotspots.push({
      kind: "web-state",
      location: `${c.path}:1`,
      path: c.path,
      line: 1,
      symbol: path.basename(c.path),
      states: c.states,
      effects: c.effects,
      loc: c.loc,
      metric: `${c.states} state · ${c.effects} effect (${c.loc} 行)`,
      score: (c.states * 14) + (c.effects * 10),
    });
  }
  hotspots.sort((a, b) => b.score - a.score);

  const monoliths = [...scan.bizFiles.values()]
    .filter((f) => matchDir(f.path))
    .sort((a, b) => b.loc - a.loc)
    .slice(0, top);

  const pkgHubs = scan.pkgHubs
    .filter((h) => matchDir(h.pkg))
    .slice(0, Math.min(top, 10));

  const webPkgHubs = (scan.webPkgHubs || [])
    .filter((h) => matchDir(h.pkg))
    .slice(0, Math.min(top, 10));

  const duplicates = scan.dupTracker
    ? scan.dupTracker.getTopPairs({ top: Math.min(top, 15), filterFn: matchDir })
    : [];

  const netCouplingEdges = (scan.netCouplingEdges || []).filter((e) => {
    const [src, dst] = e.split("->");
    return matchDir(src) || matchDir(dst);
  });

  const webNetCouplingEdges = (scan.webNetCouplingEdges || []).filter((e) => {
    const [src, dst] = e.split("->");
    return matchDir(src) || matchDir(dst);
  });

  return {
    summary: scan.summary,
    filterDir: prefix || null,
    hotspots: hotspots.slice(0, top),
    monoliths,
    pkgHubs,
    webPkgHubs,
    netCouplingEdges,
    longestChain: scan.longestChain || [],
    webNetCouplingEdges,
    webCycles: scan.webCycles || [],
    webMutualPairs: scan.webMutualPairs || [],
    duplicates,
  };
}

// Round only for presentation. The gate compares exact KiB, including one-byte overruns.
function displaySummary(s) {
  return { ...s, agentsKB: s.agentsKB.toFixed(1), bootKB: s.bootKB.toFixed(1) };
}

function formatGithubSummary(scan, result, ratchet) {
  const s = displaySummary(scan.summary);
  const lim = ratchet.limits || DEFAULT_LIMITS;
  const lines = [
    "## Anti-Rot & AI Complexity Gate",
    "",
    `- Gate status: **${result.passed ? "PASS" : "FAIL"}**`,
    `- System complexity: \`${s.complexity.toFixed(2)}x\` (weighted file \`${s.wFileLoc} LOC\`, ≥${LONG_FUNC_MIN_LOC}-line funcs \`${s.longFuncs}\` [Go \`${s.goLongFuncs ?? 0}\` + Web \`${s.webLongFuncs ?? 0}\`], Go net coupling \`${s.couplingEdges}/${lim.maxCouplingEdges}\` [total \`${s.totalCouplingEdges}\`, depth \`${s.maxChainDepth}/${lim.maxChainDepth ?? s.maxChainDepth}\`], Web net coupling \`${s.webCouplingEdges ?? 0}/${lim.maxWebCouplingEdges ?? s.webCouplingEdges ?? 0}\` [total \`${s.webTotalCouplingEdges ?? 0}\`, cycle modules \`${s.webCycleNodes ?? 0}/0\`, foundation reverse \`${s.webFoundationViolations ?? 0}/0\`], \`AGENTS.md\` \`${s.agentsKB}/${lim.agentsMdMaxKB} KB\`, boot docs \`${s.bootKB}/${lim.bootDocsMaxKB ?? DEFAULT_LIMITS.bootDocsMaxKB} KB\`)`,
    `- Monolith files (≥1,000 LOC): \`${s.bigFiles}\` · Cross-file duplication: \`${(s.dupRate ?? 0).toFixed(1)}%\` (\`${s.dupLines ?? 0}/${lim.maxDupLines ?? "-"}\` norm lines) · Debt markers: \`${s.debtMarkers}/${lim.maxDebtMarkers}\` · Go perf: hard \`${s.goHardPerfIssues ?? 0}/0\`, loop-concat \`${s.goLoopStringConcat ?? 0}/${lim.maxGoLoopStringConcat ?? s.goLoopStringConcat ?? 0}\``,
  ];
  if (result.violations.length > 0) {
    lines.push("", "### Violations", "");
    for (const v of result.violations) {
      lines.push(`- [${v.rule}] ${v.message}`);
    }
  }
  if ((result.warnings || []).length > 0) {
    lines.push("", "### Warnings (non-blocking)", "");
    for (const w of result.warnings) {
      lines.push(`- [${w.rule}] ${w.message}`);
    }
  }
  if (result.improvements.length > 0) {
    lines.push("", "### Improvements (run `make health-ratchet` to lock lower baseline)", "");
    for (const imp of result.improvements.slice(0, 10)) {
      lines.push(`- ${imp}`);
    }
  }
  return lines.join("\n") + "\n";
}

function parseCliArgs(argv) {
  const opts = {
    mode: "check", // check | hotspots | ratchet | init-ratchet
    top: 15,
    dir: "",
    json: false,
    githubSummary: false,
    ratchetPath: DEFAULT_RATCHET_PATH,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--hotspots") {
      opts.mode = "hotspots";
      if (argv[i + 1] && /^\d+$/.test(argv[i + 1])) opts.top = parseInt(argv[++i], 10);
    } else if (a === "--ratchet") {
      opts.mode = "ratchet";
    } else if (a === "--init-ratchet") {
      opts.mode = "init-ratchet";
    } else if (a === "--dir" && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (a === "--top" && argv[i + 1]) {
      opts.top = parseInt(argv[++i], 10) || 15;
    } else if (a === "--json") {
      opts.json = true;
    } else if (a === "--github-summary") {
      opts.githubSummary = true;
    } else if (a === "--ratchet-file" && argv[i + 1]) {
      opts.ratchetPath = path.resolve(argv[++i]);
    }
  }
  return opts;
}

function runCli() {
  const t0 = Date.now();
  const opts = parseCliArgs(process.argv);
  const scan = scanWorkspace(DEFAULT_ROOT);

  if (opts.mode === "init-ratchet") {
    const baseline = buildInitialRatchet(scan, DEFAULT_LIMITS);
    fs.writeFileSync(opts.ratchetPath, JSON.stringify(baseline, null, 2) + "\n", "utf8");
    console.log(
      `[health-guard] Initialized ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} ` +
      `(files=${Object.keys(baseline.files).length}, goFuncs=${Object.keys(baseline.goFuncs).length}, ` +
      `webFuncs=${Object.keys(baseline.webFuncs).length}, webStates=${Object.keys(baseline.webStates).length}, ` +
      `goEdges=${baseline.limits.maxCouplingEdges}, webEdges=${baseline.limits.maxWebCouplingEdges}, webCycles=${baseline.limits.maxWebCycleNodes}, debt=${baseline.limits.maxDebtMarkers})`
    );
    return;
  }

  if (opts.mode === "hotspots") {
    const report = buildHotspotReport(scan, { top: opts.top, dir: opts.dir });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const s = displaySummary(report.summary);
    console.log(
      `Clowder-L Complexity Radar${report.filterDir ? ` [${report.filterDir}]` : ""} (${Date.now() - t0}ms)\n` +
      `  系统复杂度 ${s.complexity.toFixed(2)}x | 加权文件长 ${s.wFileLoc} 行 | 长函数 ${s.longFuncs} (Go ${s.goLongFuncs ?? 0} + Web ${s.webLongFuncs ?? 0}) | Go净耦合 ${s.couplingEdges} 边 (总${s.totalCouplingEdges}·深${s.maxChainDepth}层) | Web净耦合 ${s.webCouplingEdges ?? 0} 边 (总${s.webTotalCouplingEdges ?? 0}·环${s.webCycleNodes ?? 0}模块) | 相似重复 ${(s.dupRate ?? 0).toFixed(1)}% (${s.dupLines ?? 0}行) | AGENTS.md ${s.agentsKB} KB / 开机文档 ${s.bootKB} KB | 放水标记 ${s.debtMarkers}\n`
    );
    console.log(`Top ${report.hotspots.length} 复杂度病灶（推荐优先拆分）:`);
    report.hotspots.forEach((h, idx) => {
      console.log(`  ${String(idx + 1).padStart(2, " ")}. [${h.kind.padEnd(9)}] ${h.location}  ${h.symbol}  ->  ${h.metric}`);
    });
    console.log(`\nTop ${Math.min(10, report.monoliths.length)} 巨石文件:`);
    report.monoliths.slice(0, 10).forEach((f, idx) => {
      console.log(`  ${String(idx + 1).padStart(2, " ")}. [${f.kind.padEnd(3)}] ${f.path}  (${f.loc} 行)`);
    });
    if (report.netCouplingEdges && report.netCouplingEdges.length > 0) {
      console.log(`\n净跨包耦合边（排除 server 总装与共享底座，共 ${report.netCouplingEdges.length} 条；最长链 ${report.longestChain.length} 层）:`);
      report.netCouplingEdges.forEach((e, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. ${e}`);
      });
    }
    if (report.pkgHubs.length > 0) {
      console.log(`\nTop ${report.pkgHubs.length} 跨包耦合枢纽（internal/*）:`);
      report.pkgHubs.forEach((h, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. ${h.pkg.padEnd(24)} 被依赖(fan-in)=${String(h.fanIn).padStart(2)}  依赖外部(fan-out)=${String(h.fanOut).padStart(2)}`);
      });
    }
    if (report.webNetCouplingEdges && report.webNetCouplingEdges.length > 0) {
      console.log(`\n前端净跨模块耦合边（排除入口总装与共享底座，共 ${report.webNetCouplingEdges.length} 条；循环依赖涉及 ${report.summary.webCycleNodes ?? 0} 个模块）:`);
      report.webNetCouplingEdges.slice(0, 20).forEach((e, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. ${e}`);
      });
      if (report.webNetCouplingEdges.length > 20) {
        console.log(`  ... 其余 ${report.webNetCouplingEdges.length - 20} 条（使用 --json 查看全部）`);
      }
    }
    if (report.webPkgHubs && report.webPkgHubs.length > 0) {
      console.log(`\nTop ${report.webPkgHubs.length} 前端模块耦合枢纽（web/src/*）:`);
      report.webPkgHubs.forEach((h, idx) => {
        console.log(`  ${String(idx + 1).padStart(2, " ")}. ${h.pkg.padEnd(32)} 被依赖(fan-in)=${String(h.fanIn).padStart(2)}  依赖外部(fan-out)=${String(h.fanOut).padStart(2)}`);
      });
    }
    if (report.duplicates && report.duplicates.length > 0) {
      console.log(`\nTop ${report.duplicates.length} 相似结构文件对（归一化 12 行滑窗）:`);
      report.duplicates.forEach((d, idx) => {
        console.log(
          `  ${String(idx + 1).padStart(2, " ")}. [${d.kind.padEnd(3)}] ${d.dupLines} 行 (${d.similarity}% · ${d.blocks} 块)  ` +
          `${d.fileA}:${d.sampleLineA}-${d.sampleEndA}  <->  ${d.fileB}:${d.sampleLineB}-${d.sampleEndB}`
        );
      });
    }
    return;
  }

  if (!fs.existsSync(opts.ratchetPath)) {
    console.error(`[health-guard] Missing ratchet file: ${opts.ratchetPath}`);
    process.exit(1);
  }
  const ratchet = JSON.parse(fs.readFileSync(opts.ratchetPath, "utf8"));

  if (opts.mode === "ratchet") {
    const evalRes = evaluateRatchet(scan, ratchet);
    const { next, tightened } = computeRatcheted(scan, ratchet);
    if (tightened === 0) {
      console.log(`[health-guard] 水位已是最新，无需收紧 (${Date.now() - t0}ms).`);
    } else {
      fs.writeFileSync(opts.ratchetPath, JSON.stringify(next, null, 2) + "\n", "utf8");
      console.log(`[health-guard] 已单向收紧 ${tightened} 项水位并写入 ${path.relative(DEFAULT_ROOT, opts.ratchetPath)} (${Date.now() - t0}ms).`);
    }
    if (!evalRes.passed) {
      console.error(`[health-guard] 注意：当前仍有 ${evalRes.violations.length} 项超标（棘轮绝不自动抬高水位）：`);
      for (const v of evalRes.violations) console.error(`  ✗ ${v.message}`);
      process.exit(1);
    }
    return;
  }

  // Default: hard ratchet check
  const result = evaluateRatchet(scan, ratchet);
  const s = displaySummary(scan.summary);

  if (opts.githubSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatGithubSummary(scan, result, ratchet), "utf8");
  }

  if (opts.json) {
    console.log(JSON.stringify({ summary: scan.summary, ...result }, null, 2));
    if (!result.passed) process.exit(1);
    return;
  }

  const ms = Date.now() - t0;
  if (result.passed) {
    console.log(
      `[health-guard] PASS (${ms}ms) · 复杂度 ${s.complexity.toFixed(2)}x | 加权文件 ${s.wFileLoc} 行 | 长函数 ${s.longFuncs}(Go ${s.goLongFuncs ?? 0}+Web ${s.webLongFuncs ?? 0}) | 巨石 ${s.bigFiles} | Go耦合 ${s.couplingEdges}/${ratchet.limits.maxCouplingEdges}(深${s.maxChainDepth}/${ratchet.limits.maxChainDepth ?? s.maxChainDepth}) | Web耦合 ${s.webCouplingEdges ?? 0}/${ratchet.limits.maxWebCouplingEdges ?? s.webCouplingEdges ?? 0}(环${s.webCycleNodes ?? 0}/0·底座反引${s.webFoundationViolations ?? 0}/0) | 重复 ${(s.dupRate ?? 0).toFixed(1)}%(${s.dupLines ?? 0}/${ratchet.limits.maxDupLines ?? "-"}行) | AGENTS.md ${s.agentsKB}/${ratchet.limits.agentsMdMaxKB}KB | 开机文档 ${s.bootKB}/${ratchet.limits.bootDocsMaxKB ?? DEFAULT_LIMITS.bootDocsMaxKB}KB | 债务标记 ${s.debtMarkers}/${ratchet.limits.maxDebtMarkers} | Go性能红线 ${s.goHardPerfIssues ?? 0}/0(循环拼接 ${s.goLoopStringConcat ?? 0}/${ratchet.limits.maxGoLoopStringConcat ?? s.goLoopStringConcat ?? 0})`
    );
    if (result.improvements.length > 0) {
      console.log(`[health-guard] 检测到 ${result.improvements.length} 项瘦身进展，可运行 \`make health-ratchet\` 单向锁死新水位：`);
      for (const imp of result.improvements.slice(0, 5)) {
        console.log(`  ↓ ${imp}`);
      }
    }
    if ((result.warnings || []).length > 0) {
      console.log(`[health-guard] 检测到 ${result.warnings.length} 项非阻塞结构预警：`);
      for (const w of result.warnings) {
        console.log(`  ⚠ [${w.rule}] ${w.message}`);
      }
    }
    return;
  }

  console.error(`[health-guard] FAIL (${ms}ms) · 发现 ${result.violations.length} 项防腐化门禁违例：`);
  for (const v of result.violations) {
    console.error(`  ✗ [${v.rule}] ${v.message}`);
  }
  if ((result.warnings || []).length > 0) {
    for (const w of result.warnings) {
      console.error(`  ⚠ [${w.rule}] ${w.message}`);
    }
  }
  console.error("提示：运行 `make health-hotspots` 或 `node scripts/health/check.mjs --hotspots --dir <模块>` 定位具体拆分点。");
  process.exit(1);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli();
}
