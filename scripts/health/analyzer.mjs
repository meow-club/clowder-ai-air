import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeTsSource } from "./ts_scan.mjs";

/**
 * Shared static anti-rot & AI system-complexity analyzer (single source of truth).
 * Used by both `collect.mjs` (historical monitor page) and `check.mjs` (ratchet guard + Agent hotspot CLI).
 */

export const BOOT_DOCS = new Set(["AGENTS.md", "DESIGN.md", "CONTRIBUTING.md"]);

export const LONG_FUNC_MIN_LOC = 200;

export const COMPLEXITY_BASE = {
  wFileLoc: 600,
  longFuncs: 80,
  coupling: 16,
  bootKB: 24,
};

// Unique HTTP composition root; localserver->server is the thin startup handoff.
export const ASSEMBLY_PKGS = new Set(["internal/server"]);

// Pure leaf utility packages with no business-domain dependencies.
export const LEAF_INFRA_PKGS = new Set([
  "internal/procutil",
  "internal/applog",
  "internal/netproxy",
  "internal/i18n",
  "internal/opener",
]);

// Shared foundation packages intentionally centralized across all business modules.
export const FOUNDATION_PKGS = new Set([
  ...LEAF_INFRA_PKGS,
  "internal/mcpstdio",
  "internal/handoff",
  "internal/runtime",
  "internal/store",
]);

export function isHealthyStructuralEdge(edge) {
  const [src, dst] = String(edge).split("->");
  if (!src || !dst) return false;
  if (ASSEMBLY_PKGS.has(src)) return true;
  if (src === "internal/localserver" && dst === "internal/server") return true;
  if (!FOUNDATION_PKGS.has(src) && FOUNDATION_PKGS.has(dst)) return true;
  if (FOUNDATION_PKGS.has(src) && LEAF_INFRA_PKGS.has(dst)) return true;
  return false;
}

/**
 * Analyze deduplicated internal/* import edges into total count, net cross-module
 * coupling edges (excluding composition root and shared foundation fan-in), and
 * longest dependency chain depth.
 */
export function analyzeCouplingGraph(edgeSet) {
  const allEdges = [...edgeSet].sort();
  const netEdges = allEdges.filter((e) => !isHealthyStructuralEdge(e));

  const adj = new Map();
  const nodes = new Set();
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    if (!src || !dst) continue;
    nodes.add(src);
    nodes.add(dst);
    if (!adj.has(src)) adj.set(src, []);
    adj.get(src).push(dst);
  }

  const memo = new Map();
  const visiting = new Set();
  function dfs(u) {
    if (memo.has(u)) return memo.get(u);
    if (visiting.has(u)) return [u];
    visiting.add(u);
    let best = [u];
    for (const v of adj.get(u) || []) {
      const candidate = [u, ...dfs(v)];
      if (candidate.length > best.length) best = candidate;
    }
    visiting.delete(u);
    memo.set(u, best);
    return best;
  }

  let longestChain = [];
  for (const n of [...nodes].sort()) {
    const chain = dfs(n);
    if (chain.length > longestChain.length) longestChain = chain;
  }

  return {
    totalEdges: allEdges.length,
    netEdges,
    coupling: netEdges.length,
    maxDepth: longestChain.length,
    longestChain,
  };
}

// Frontend composition roots (entry shell) and shared foundation modules.
export const WEB_ASSEMBLY_PKGS = new Set(["web/src", "web/src/components/app"]);
export const WEB_FOUNDATION_PKGS = new Set(["web/src/lib", "web/src/ui", "web/src/components/ui"]);

const NON_CODE_ASSET_RE = /\.(css|scss|less|svg|png|jpg|jpeg|gif|webp|ico|json|woff2?|ttf|eot|wasm|md|txt)$/i;
const JS_TO_TS_EXTS = {
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx", ".ts"],
  ".mjs": [".mts", ".mjs", ".ts"],
  ".cjs": [".cts", ".cjs", ".ts"],
};

export function webModule(filePath) {
  const parts = filePath.split("/");
  if (parts[0] !== "web" || parts[1] !== "src") return topModule(filePath);
  if (parts.length <= 3) return "web/src";
  if (parts[2] === "components") {
    return parts.length > 4 ? `web/src/components/${parts[3]}` : "web/src/components";
  }
  return `web/src/${parts[2]}`;
}

export function resolveWebImport(fromFile, spec, knownFiles = null) {
  if (!spec || (!spec.startsWith(".") && !spec.startsWith("@/"))) return null;
  if (NON_CODE_ASSET_RE.test(spec)) return null;
  const base = spec.startsWith("@/")
    ? path.posix.normalize("web/src/" + spec.slice(2))
    : path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec));
  if (!base.startsWith("web/src")) return null;
  const extMatch = /\.(m?js|cjs|jsx)$/i.exec(base);
  if (knownFiles) {
    const candidates = [base];
    if (extMatch) {
      const stem = base.slice(0, -extMatch[0].length);
      for (const ext of JS_TO_TS_EXTS[extMatch[0].toLowerCase()] || []) {
        candidates.push(`${stem}${ext}`);
      }
    } else {
      candidates.push(
        `${base}.ts`,
        `${base}.tsx`,
        `${base}.mts`,
        `${base}.cts`,
        `${base}/index.ts`,
        `${base}/index.tsx`,
      );
    }
    for (const c of candidates) {
      if (knownFiles.has(c)) return c;
    }
    return null;
  }
  if (extMatch) {
    const stem = base.slice(0, -extMatch[0].length);
    const mapped = JS_TO_TS_EXTS[extMatch[0].toLowerCase()]?.[0] || ".ts";
    return `${stem}${mapped}`;
  }
  return /\.(ts|tsx|mts|cts)$/.test(base) ? base : `${base}.ts`;
}

export function isHealthyWebStructuralEdge(edge) {
  const [src, dst] = String(edge).split("->");
  if (!src || !dst) return false;
  if (WEB_ASSEMBLY_PKGS.has(src)) return true;
  if (!WEB_FOUNDATION_PKGS.has(src) && WEB_FOUNDATION_PKGS.has(dst)) return true;
  if ((src === "web/src/ui" || src === "web/src/components/ui") && dst === "web/src/lib") return true;
  return false;
}

/**
 * Detect inverted dependencies from foundation layers (web/src/lib, web/src/ui, web/src/components/ui)
 * into upper domain/UI modules.
 * Rules:
 * - web/src/lib may only depend on web/src/lib.
 * - web/src/ui and web/src/components/ui may only depend on themselves or web/src/lib.
 */
export function findWebFoundationViolations(webImportsByFile, knownWebFiles) {
  const violations = [];
  const seen = new Set();
  for (const [filePath, specs] of webImportsByFile.entries()) {
    if (!specs || specs.length === 0) continue;
    const srcMod = webModule(filePath);
    if (!WEB_FOUNDATION_PKGS.has(srcMod)) continue;
    for (const spec of specs) {
      const resolved = resolveWebImport(filePath, spec, knownWebFiles);
      if (!resolved) continue;
      const dstMod = webModule(resolved);
      if (dstMod === srcMod) continue;
      if ((srcMod === "web/src/ui" || srcMod === "web/src/components/ui") && dstMod === "web/src/lib") {
        continue;
      }
      const key = `${filePath}->${resolved}`;
      if (seen.has(key)) continue;
      seen.add(key);
      violations.push({
        srcMod,
        dstMod,
        fromFile: filePath,
        toFile: resolved,
        spec,
      });
    }
  }
  violations.sort((a, b) => a.fromFile.localeCompare(b.fromFile) || a.toFile.localeCompare(b.toFile));
  return violations;
}

/**
 * Analyze deduplicated web/src/* module import edges using deterministic Tarjan SCC
 * to measure total edges, net cross-module coupling edges, cyclic module components,
 * and condensed DAG chain depth.
 */
export function analyzeWebCouplingGraph(edgeSet) {
  const allEdges = [...edgeSet].sort();
  const netEdges = allEdges.filter((e) => !isHealthyWebStructuralEdge(e));

  const adj = new Map();
  const nodes = new Set();
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    if (!src || !dst) continue;
    nodes.add(src);
    nodes.add(dst);
    if (!adj.has(src)) adj.set(src, []);
    adj.get(src).push(dst);
  }

  // Tarjan strongly connected components (deterministic node order)
  let nextIdx = 0;
  const stack = [];
  const onStack = new Set();
  const indices = new Map();
  const lowlink = new Map();
  const sccs = [];
  const nodeToScc = new Map();

  function strongconnect(v) {
    indices.set(v, nextIdx);
    lowlink.set(v, nextIdx);
    nextIdx++;
    stack.push(v);
    onStack.add(v);
    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongconnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      const sccId = sccs.length;
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        nodeToScc.set(w, sccId);
        comp.push(w);
        if (w === v) break;
      }
      comp.sort();
      sccs.push(comp);
    }
  }

  for (const n of [...nodes].sort()) {
    if (!indices.has(n)) strongconnect(n);
  }

  const cycles = sccs.filter((c) => c.length > 1);
  const cycleNodes = cycles.reduce((sum, c) => sum + c.length, 0);

  const mutualPairs = [];
  for (const e of allEdges) {
    const [a, b] = e.split("->");
    if (a < b && edgeSet.has(`${b}->${a}`)) mutualPairs.push(`${a} <-> ${b}`);
  }

  // Longest chain depth on condensation DAG
  const dagAdj = Array.from({ length: sccs.length }, () => new Set());
  for (const e of allEdges) {
    const [src, dst] = e.split("->");
    const u = nodeToScc.get(src);
    const v = nodeToScc.get(dst);
    if (u !== undefined && v !== undefined && u !== v) dagAdj[u].add(v);
  }
  const depthMemo = new Int32Array(sccs.length);
  function dagDepth(u) {
    if (depthMemo[u]) return depthMemo[u];
    let best = 1;
    for (const v of dagAdj[u]) {
      const cand = 1 + dagDepth(v);
      if (cand > best) best = cand;
    }
    depthMemo[u] = best;
    return best;
  }
  let maxDepth = 0;
  for (let u = 0; u < sccs.length; u++) {
    const d = dagDepth(u);
    if (d > maxDepth) maxDepth = d;
  }

  return {
    totalEdges: allEdges.length,
    netEdges,
    coupling: netEdges.length,
    cycles,
    cycleNodes,
    mutualPairs,
    maxDepth,
  };
}

/**
 * Resolve raw web import specifiers across live files into deduplicated module edges.
 */
export function buildWebModuleEdgeSet(webImportsByFile, knownWebFiles) {
  const edgeSet = new Set();
  for (const [filePath, specs] of webImportsByFile.entries()) {
    if (!specs || specs.length === 0) continue;
    const srcMod = webModule(filePath);
    for (const spec of specs) {
      const resolved = resolveWebImport(filePath, spec, knownWebFiles);
      if (!resolved) continue;
      const dstMod = webModule(resolved);
      if (dstMod !== srcMod) edgeSet.add(`${srcMod}->${dstMod}`);
    }
  }
  return edgeSet;
}

// Run the standard Go parser once per scan, including for historical dashboards.
export function analyzeGoSources(buffers, { historical = false } = {}) {
  const keys = [...buffers.keys()].filter(k => k.endsWith(".go") && buffers.get(k));
  if (!keys.length) return new Map();
  const script = fileURLToPath(new URL("./scan.go", import.meta.url));
  const output = execFileSync("go", ["run", script], {
    input: keys.map(k => JSON.stringify(buffers.get(k).toString("utf8"))).join("\n"),
    encoding: "utf8", maxBuffer: 128 * 1024 * 1024,
  }).trimEnd().split("\n");
  if (output.length !== keys.length) throw new Error("Incomplete Go analysis");
  return new Map(keys.map((key, i) => {
    const result = JSON.parse(output[i]);
    if (result.ParseError && !historical) throw new Error(`${key}: ${result.ParseError}`);
    return [key, result];
  }));
}

// TypeScript / TSX parsing is handled by the shared zero-dependency scanner in `./ts_scan.mjs`.

export const CODE_DEBT_RE = /\b(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable/g;
export const TEST_SKIP_RE = /\bt\.Skip(?:f|Now)?\s*\(/g;
export const DEBT_MARKER_RE = /\b(?:TODO|FIXME|HACK)\b|@ts-ignore|@ts-expect-error|eslint-disable|oxlint-disable|\bt\.Skip(?:f|Now)?\s*\(/g;

export const DUP_WINDOW = 12;
export const DUP_MIN_WINDOW_CHARS = 220;
export const DUP_MAX_IDIOM_FILES = 8;

const TRIVIAL_NORM_LINE_RE = /^(?:[{}\[\](),;:]+|(?:package|import)\b.*|\}\s*else\s*\{|if\s+err\s*!=\s*nil\s*\{|return(?:\s+(?:nil|err|null|false|true))?;?)$/;

export function normalizeCodeLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("*/")) {
    return "";
  }
  const s = trimmed
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "STR")
    .replace(/\/\/.*$/, "")
    .replace(/\b\d+(?:\.\d+)?\b/g, "NUM")
    .replace(/\s+/g, " ")
    .trim();
  if (!s || TRIVIAL_NORM_LINE_RE.test(s)) return "";
  return s;
}

function hashWindow64(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;
  return `${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

export function extractDupShingles(lines) {
  const norm = [];
  for (let i = 0; i < lines.length; i++) {
    const n = normalizeCodeLine(lines[i]);
    if (n) norm.push({ n, ln: i + 1 });
  }
  const normCount = norm.length;
  const winCount = Math.max(0, normCount - DUP_WINDOW + 1);
  const hashes = new Array(winCount);
  const starts = new Int32Array(winCount);
  const ends = new Int32Array(winCount);

  for (let i = 0; i < winCount; i++) {
    let joined = norm[i].n;
    for (let j = 1; j < DUP_WINDOW; j++) {
      joined += "\n" + norm[i + j].n;
    }
    starts[i] = norm[i].ln;
    ends[i] = norm[i + DUP_WINDOW - 1].ln;
    hashes[i] = joined.length >= DUP_MIN_WINDOW_CHARS ? hashWindow64(joined) : null;
  }

  return { normCount, hashes, starts, ends };
}

function mergeLineIntervals(intervals) {
  if (!intervals.length) return [];
  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [intervals[0].slice()];
  for (let i = 1; i < intervals.length; i++) {
    const cur = intervals[i];
    const last = merged[merged.length - 1];
    if (cur[0] <= last[1] + 2) {
      if (cur[1] > last[1]) last[1] = cur[1];
    } else {
      merged.push(cur.slice());
    }
  }
  return merged;
}

/**
 * Incremental cross-file normalized-shingle duplication tracker.
 * O(changed files) per update, exact non-overlapping duplicated normalized line count.
 */
export class DuplicationTracker {
  constructor() {
    this.files = new Map(); // path -> { normCount, hashes, starts, ends, uniqueHashes: Set<string> }
    this.hashIndex = new Map(); // hash -> Set<filePath>
    this.fileDupCount = new Map(); // path -> number of duplicated normalized lines
    this.totalNormLines = 0;
    this.totalDupLines = 0;
  }

  updateFile(filePath, dupInfo) {
    const dirty = new Set();
    const prev = this.files.get(filePath);
    if (prev) {
      this.totalNormLines -= prev.normCount;
      this.totalDupLines -= this.fileDupCount.get(filePath) || 0;
      this.fileDupCount.delete(filePath);
      this.files.delete(filePath);
      for (const h of prev.uniqueHashes) {
        const set = this.hashIndex.get(h);
        if (!set) continue;
        const wasTracked = set.size <= DUP_MAX_IDIOM_FILES + 1;
        set.delete(filePath);
        if (set.size === 0) {
          this.hashIndex.delete(h);
        } else if (wasTracked || set.size <= DUP_MAX_IDIOM_FILES) {
          for (const other of set) dirty.add(other);
        }
      }
    }

    if (dupInfo && dupInfo.normCount > 0) {
      const uniqueHashes = new Set();
      for (let i = 0; i < dupInfo.hashes.length; i++) {
        const h = dupInfo.hashes[i];
        if (h) uniqueHashes.add(h);
      }
      this.files.set(filePath, { ...dupInfo, uniqueHashes });
      this.totalNormLines += dupInfo.normCount;
      dirty.add(filePath);

      for (const h of uniqueHashes) {
        let set = this.hashIndex.get(h);
        if (!set) {
          set = new Set();
          this.hashIndex.set(h, set);
        }
        set.add(filePath);
        if (set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES + 1) {
          for (const other of set) dirty.add(other);
        }
      }
    }

    for (const p of dirty) {
      this._recalcFile(p);
    }
  }

  _recalcFile(filePath) {
    const info = this.files.get(filePath);
    if (!info) return;
    const oldDup = this.fileDupCount.get(filePath) || 0;
    const { normCount, hashes } = info;
    if (hashes.length === 0) {
      if (oldDup !== 0) {
        this.totalDupLines -= oldDup;
        this.fileDupCount.set(filePath, 0);
      }
      return;
    }

    let newDup = 0;
    let covered = null;
    for (let i = 0; i < hashes.length; i++) {
      const h = hashes[i];
      if (!h) continue;
      const set = this.hashIndex.get(h);
      if (set && set.size >= 2 && set.size <= DUP_MAX_IDIOM_FILES) {
        if (!covered) covered = new Uint8Array(normCount);
        for (let j = i; j < i + DUP_WINDOW; j++) {
          if (covered[j] === 0) {
            covered[j] = 1;
            newDup++;
          }
        }
      }
    }

    if (newDup !== oldDup) {
      this.totalDupLines += newDup - oldDup;
      this.fileDupCount.set(filePath, newDup);
    }
  }

  getSummary() {
    const dupRate = this.totalNormLines > 0
      ? Number(((this.totalDupLines / this.totalNormLines) * 100).toFixed(2))
      : 0;
    return {
      dupLines: this.totalDupLines,
      normLines: this.totalNormLines,
      dupRate,
    };
  }

  getTopPairs({ top = 15, filterFn = null } = {}) {
    const pairHashes = new Map(); // "fileA\0fileB" -> Set<hash>
    for (const [h, fileSet] of this.hashIndex.entries()) {
      if (fileSet.size < 2 || fileSet.size > DUP_MAX_IDIOM_FILES) continue;
      const arr = [...fileSet].sort();
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          const a = arr[i];
          const b = arr[j];
          if (filterFn && !filterFn(a) && !filterFn(b)) continue;
          const key = `${a}\0${b}`;
          let hs = pairHashes.get(key);
          if (!hs) {
            hs = new Set();
            pairHashes.set(key, hs);
          }
          hs.add(h);
        }
      }
    }

    const pairs = [];
    for (const [key, sharedHashes] of pairHashes.entries()) {
      const [fileA, fileB] = key.split("\0");
      const infoA = this.files.get(fileA);
      const infoB = this.files.get(fileB);
      if (!infoA || !infoB) continue;

      const covA = new Uint8Array(infoA.normCount);
      const covB = new Uint8Array(infoB.normCount);
      const spansA = [];
      const spansB = [];
      let countA = 0;
      let countB = 0;

      for (let i = 0; i < infoA.hashes.length; i++) {
        const h = infoA.hashes[i];
        if (!h || !sharedHashes.has(h)) continue;
        spansA.push([infoA.starts[i], infoA.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) {
          if (covA[j] === 0) { covA[j] = 1; countA++; }
        }
      }
      for (let i = 0; i < infoB.hashes.length; i++) {
        const h = infoB.hashes[i];
        if (!h || !sharedHashes.has(h)) continue;
        spansB.push([infoB.starts[i], infoB.ends[i]]);
        for (let j = i; j < i + DUP_WINDOW; j++) {
          if (covB[j] === 0) { covB[j] = 1; countB++; }
        }
      }

      const dupLines = Math.min(countA, countB);
      if (dupLines < DUP_WINDOW) continue;

      const mergedA = mergeLineIntervals(spansA);
      const mergedB = mergeLineIntervals(spansB);
      const bestA = mergedA.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), mergedA[0]);
      const bestB = mergedB.reduce((best, cur) => (cur[1] - cur[0] > best[1] - best[0] ? cur : best), mergedB[0]);
      const minNorm = Math.max(1, Math.min(infoA.normCount, infoB.normCount));
      const similarity = Math.min(100, Math.round((dupLines / minNorm) * 100));
      const kind = fileA.endsWith(".go") && fileB.endsWith(".go") ? "Go" : "Web";

      pairs.push({
        fileA,
        fileB,
        kind,
        dupLines,
        windows: sharedHashes.size,
        blocks: Math.min(mergedA.length, mergedB.length),
        similarity,
        sampleLineA: bestA[0],
        sampleEndA: bestA[1],
        sampleLineB: bestB[0],
        sampleEndB: bestB[1],
      });
    }

    pairs.sort((a, b) => b.dupLines - a.dupLines || b.similarity - a.similarity || a.fileA.localeCompare(b.fileA));
    return pairs.slice(0, top);
  }
}

const TS_SOURCE = /\.(?:tsx?|[mc]ts)$/;

export function classifyFile(filePath) {
  if (filePath.endsWith("_test.go")) return { cat: "go_test", isCode: true };
  if (filePath.endsWith(".go")) return { cat: "go_biz", isCode: true };
  if (filePath.startsWith("web/")) {
    if ((/(\.test\.|\.spec\.|\/tests\/)/.test(filePath)) && (TS_SOURCE.test(filePath) || /\.jsx?$/.test(filePath))) {
      return { cat: "web_test", isCode: true };
    }
    if (filePath.startsWith("web/src/") && (TS_SOURCE.test(filePath) || filePath.endsWith(".css"))) {
      return { cat: "web_biz", isCode: true };
    }
  }
  return { cat: "other", isCode: false };
}

export function isBizNonCss(filePath) {
  const { cat } = classifyFile(filePath);
  return cat === "go_biz" || (cat === "web_biz" && !filePath.endsWith(".css"));
}

export function isComplexityTracked(filePath) {
  return BOOT_DOCS.has(filePath) || isBizNonCss(filePath);
}

export function isDebtTracked(filePath) {
  return (
    filePath.startsWith("internal/") ||
    filePath.startsWith("cmd/") ||
    filePath.startsWith("web/src/")
  );
}

export function topModule(filePath) {
  const parts = filePath.split("/");
  if (parts.length >= 2 && (parts[0] === "internal" || parts[0] === "cmd" || parts[0] === "web")) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

export function countLines(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) n++;
  }
  if (text.charCodeAt(text.length - 1) === 10) n--;
  return n;
}

export function isTestFile(filePath) {
  const { cat } = classifyFile(filePath);
  return cat === "go_test" || cat === "web_test";
}

export function countCodeDebtMarkers(text) {
  if (!text) return 0;
  const m = text.match(CODE_DEBT_RE);
  return m ? m.length : 0;
}

export function countTestSkips(text) {
  if (!text) return 0;
  const m = text.match(TEST_SKIP_RE);
  return m ? m.length : 0;
}

export function countDebtMarkers(text, filePath = null) {
  if (!text) return 0;
  if (filePath !== null) {
    return countCodeDebtMarkers(text) + (isTestFile(filePath) ? countTestSkips(text) : 0);
  }
  return countCodeDebtMarkers(text) + countTestSkips(text);
}

/**
 * Analyze a single file buffer for AI complexity, hotspots, imports, and debt markers.
 */
export function analyzeSourceBuffer(filePath, buf, go) {
  if (!buf) return null;
  const bytes = buf.length;
  if (BOOT_DOCS.has(filePath)) {
    return {
      bytes,
      loc: 0,
      longFuncs: 0,
      goLongFuncs: 0,
      webLongFuncs: 0,
      edges: [],
      webImports: [],
      states: 0,
      effects: 0,
      codeDebtCount: 0,
      testSkipCount: 0,
      debtCount: 0,
      goFuncDetails: [],
      webFuncDetails: [],
      goPerfIssues: [],
      dup: null,
    };
  }

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const loc = text.endsWith("\n") ? lines.length - 1 : lines.length;
  let goLongFuncs = 0;
  let webLongFuncs = 0;
  const edges = [];
  let webImports = [];
  const goFuncDetails = [];
  const webFuncDetails = [];
  const goPerfIssues = [];
  let states = 0;
  let effects = 0;
  const codeDebtCount = isDebtTracked(filePath) ? countCodeDebtMarkers(text) : 0;
  const testSkipCount = isDebtTracked(filePath) && isTestFile(filePath) ? countTestSkips(text) : 0;
  const debtCount = codeDebtCount + testSkipCount;

  if (filePath.endsWith(".go") && !filePath.endsWith("_test.go")) {
    const seen = new Map();
    for (const fn of go.Functions ?? []) {
      const displayName = fn.DisplayName;
      const n = (seen.get(displayName) ?? 0) + 1;
      seen.set(displayName, n);
      goFuncDetails.push({
        key: `${filePath}::${displayName}${n > 1 ? "#" + n : ""}`,
        name: fn.Name, displayName, line: fn.Line, endLine: fn.EndLine,
        loc: fn.EndLine - fn.Line + 1, branches: fn.Branches,
      });
    }
    goLongFuncs = goFuncDetails.length;
    for (const issue of go.PerfIssues ?? []) {
      goPerfIssues.push({ path: filePath, rule: issue.rule, line: issue.line, detail: issue.detail });
    }
    if (filePath.startsWith("internal/")) {
      const src = topModule(filePath);
      for (const dst of new Set(go.Imports)) {
        if (dst !== src) edges.push(`${src}->${dst}`);
      }
    }
  } else if (TS_SOURCE.test(filePath)) {
    const tsInfo = analyzeTsSource(filePath, text, { minFuncLines: LONG_FUNC_MIN_LOC });
    states = tsInfo.states;
    effects = tsInfo.effects;
    webImports = tsInfo.imports.filter((s) => s.startsWith(".") || s.startsWith("@/"));
    const seen = new Map();
    for (const fn of tsInfo.functions) {
      const displayName = fn.displayName;
      const n = (seen.get(displayName) ?? 0) + 1;
      seen.set(displayName, n);
      webFuncDetails.push({
        key: `${filePath}::${displayName}${n > 1 ? "#" + n : ""}`,
        name: fn.name,
        displayName,
        line: fn.line,
        endLine: fn.endLine,
        loc: fn.loc,
        branches: fn.branches,
      });
    }
    webLongFuncs = webFuncDetails.length;
  }

  const longFuncs = goLongFuncs + webLongFuncs;
  const dup = extractDupShingles(lines);
  return {
    bytes,
    loc,
    longFuncs,
    goLongFuncs,
    webLongFuncs,
    edges,
    webImports,
    states,
    effects,
    codeDebtCount,
    testSkipCount,
    debtCount,
    goFuncDetails,
    webFuncDetails,
    goPerfIssues,
    dup,
  };
}

export function computeComplexityIndex({ wFileLoc, longFuncs, coupling, bootKB }) {
  const rWFile = Math.max(0.2, wFileLoc / COMPLEXITY_BASE.wFileLoc);
  const rFuncs = Math.max(0.2, Math.max(1, longFuncs) / COMPLEXITY_BASE.longFuncs);
  const rEdges = Math.max(0.2, Math.max(1, coupling) / COMPLEXITY_BASE.coupling);
  const rBoot = Math.max(0.2, Math.max(1, bootKB) / COMPLEXITY_BASE.bootKB);
  return Number(Math.pow(rWFile * rFuncs * rEdges * rBoot, 0.25).toFixed(2));
}
