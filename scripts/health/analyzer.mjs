/**
 * Shared static anti-rot & AI system-complexity analyzer (single source of truth).
 * Used by both `collect.mjs` (historical monitor page) and `check.mjs` (ratchet guard + Agent hotspot CLI).
 */

export const BOOT_DOCS = new Set(["AGENTS.md", "DESIGN.md", "CONTRIBUTING.md"]);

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

/**
 * Extract real Go import paths targeting `internal/<pkg>` from Go source lines.
 * Ignores comments and string literals outside import declarations.
 */
export function extractGoInternalImports(lines) {
  const pkgs = [];
  let inBlockComment = false;
  let inImportBlock = false;

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    // Strip block comments and line comments outside string quotes.
    let clean = "";
    let inStr = false;
    let inRaw = false;
    for (let j = 0; j < line.length; j++) {
      const ch = line[j];
      const next = line[j + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (inRaw) {
        clean += ch;
        if (ch === "`") inRaw = false;
        continue;
      }
      if (inStr) {
        clean += ch;
        if (ch === "\\" && j + 1 < line.length) {
          clean += next;
          j++;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "`") inRaw = true;
      clean += ch;
    }

    const trimmed = clean.trim();
    if (!trimmed) continue;

    if (inImportBlock) {
      const closeIdx = trimmed.indexOf(")");
      const segment = closeIdx >= 0 ? trimmed.slice(0, closeIdx) : trimmed;
      const m = segment.match(/"[^"]+\/internal\/([^"/]+)(?:\/[^"]*)?"/);
      if (m) pkgs.push(`internal/${m[1]}`);
      if (closeIdx >= 0) inImportBlock = false;
      continue;
    }

    if (/^package\b/.test(trimmed)) continue;

    if (/^import\s*\(/.test(trimmed)) {
      const rest = trimmed.replace(/^import\s*\(/, "");
      const closeIdx = rest.indexOf(")");
      const segment = closeIdx >= 0 ? rest.slice(0, closeIdx) : rest;
      const m = segment.match(/"[^"]+\/internal\/([^"/]+)(?:\/[^"]*)?"/);
      if (m) pkgs.push(`internal/${m[1]}`);
      if (closeIdx < 0) inImportBlock = true;
      continue;
    }

    if (/^import\b/.test(trimmed)) {
      const m = trimmed.match(/"[^"]+\/internal\/([^"/]+)(?:\/[^"]*)?"/);
      if (m) pkgs.push(`internal/${m[1]}`);
      continue;
    }

    // First top-level non-import declaration ends the Go import section.
    if (/^(?:func|type|var|const)\b/.test(trimmed)) break;
  }

  return pkgs;
}

export const DEBT_MARKER_RE = /(TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|t\.Skip)/g;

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

export function classifyFile(filePath) {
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

export function countDebtMarkers(text) {
  if (!text) return 0;
  const m = text.match(DEBT_MARKER_RE);
  return m ? m.length : 0;
}

/**
 * Analyze a single file buffer for AI complexity, hotspots, imports, and debt markers.
 */
export function analyzeSourceBuffer(filePath, buf) {
  if (!buf) return null;
  const bytes = buf.length;
  if (BOOT_DOCS.has(filePath)) {
    return {
      bytes,
      loc: 0,
      longFuncs: 0,
      edges: [],
      states: 0,
      effects: 0,
      debtCount: 0,
      goFuncDetails: [],
      dup: null,
    };
  }

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const loc = text.endsWith("\n") ? lines.length - 1 : lines.length;
  let longFuncs = 0;
  const edges = [];
  const goFuncDetails = [];
  let states = 0;
  let effects = 0;
  const debtCount = isDebtTracked(filePath) ? countDebtMarkers(text) : 0;

  if (filePath.endsWith(".go") && !filePath.endsWith("_test.go")) {
    const starts = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^func\s+/.test(lines[i])) starts.push(i);
    }
    const seenFuncKeys = new Map();
    for (let k = 0; k < starts.length; k++) {
      const st = starts[k];
      const en = k + 1 < starts.length ? starts[k + 1] : lines.length;
      const flen = en - st;
      if (flen >= 100) {
        longFuncs++;
        const sig = lines[st].replace(/^func\s+/, "").replace(/\{.*$/, "").trim();
        const recvMatch = sig.match(/^\(([^)]+)\)\s*([A-Za-z_][A-Za-z0-9_]*)/);
        let name = "";
        let keyName = "";
        if (recvMatch) {
          const recvTokens = recvMatch[1].trim().split(/\s+/);
          const recvType = recvTokens[recvTokens.length - 1].replace(/^\*/, "");
          name = recvMatch[2];
          keyName = `${recvType}.${name}`;
        } else {
          const fnMatch = sig.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
          name = fnMatch ? fnMatch[1] : sig.slice(0, 32);
          keyName = name;
        }
        const dup = seenFuncKeys.get(keyName) || 0;
        seenFuncKeys.set(keyName, dup + 1);
        const uniqueKey = dup > 0 ? `${keyName}#${dup + 1}` : keyName;

        let branches = 0;
        for (let ln = st; ln < en; ln++) {
          const line = lines[ln];
          if (/\b(if|for|case|switch)\b/.test(line)) branches++;
        }

        goFuncDetails.push({
          key: `${filePath}::${uniqueKey}`,
          name,
          displayName: keyName,
          line: st + 1,
          endLine: en,
          loc: flen,
          branches,
        });
      }
    }

    if (filePath.startsWith("internal/")) {
      const srcPkg = filePath.split("/").slice(0, 2).join("/");
      const seen = new Set();
      for (const dstPkg of extractGoInternalImports(lines)) {
        if (dstPkg !== srcPkg) {
          const key = `${srcPkg}->${dstPkg}`;
          if (!seen.has(key)) {
            seen.add(key);
            edges.push(key);
          }
        }
      }
    }
  } else if (filePath.endsWith(".ts") || filePath.endsWith(".tsx")) {
    const mState = text.match(/\buseState\b/g);
    const mEff = text.match(/\buseEffect\b/g);
    states = mState ? mState.length : 0;
    effects = mEff ? mEff.length : 0;
  }

  const dup = extractDupShingles(lines);
  return { bytes, loc, longFuncs, edges, states, effects, debtCount, goFuncDetails, dup };
}

export function computeComplexityIndex({ wFileLoc, longFuncs, coupling, bootKB }) {
  const rWFile = Math.max(0.2, wFileLoc / COMPLEXITY_BASE.wFileLoc);
  const rFuncs = Math.max(0.2, Math.max(1, longFuncs) / COMPLEXITY_BASE.longFuncs);
  const rEdges = Math.max(0.2, Math.max(1, coupling) / COMPLEXITY_BASE.coupling);
  const rBoot = Math.max(0.2, Math.max(1, bootKB) / COMPLEXITY_BASE.bootKB);
  return Number(Math.pow(rWFile * rFuncs * rEdges * rBoot, 0.25).toFixed(2));
}
