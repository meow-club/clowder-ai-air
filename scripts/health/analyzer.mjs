/**
 * Shared static anti-rot & AI system-complexity analyzer (single source of truth).
 * Used by both `collect.mjs` (historical monitor page) and `check.mjs` (ratchet guard + Agent hotspot CLI).
 */

export const BOOT_DOCS = new Set(["AGENTS.md", "DESIGN.md", "CONTRIBUTING.md"]);

export const COMPLEXITY_BASE = {
  wFileLoc: 600,
  longFuncs: 80,
  coupling: 60,
  bootKB: 24,
};

export const DEBT_MARKER_RE = /(TODO|FIXME|HACK|@ts-ignore|@ts-expect-error|eslint-disable|t\.Skip)/g;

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
      const reImp = /"[^"]+\/internal\/([^"/]+)/g;
      let m;
      const seen = new Set();
      while ((m = reImp.exec(text)) !== null) {
        const dstPkg = `internal/${m[1]}`;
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

  return { bytes, loc, longFuncs, edges, states, effects, debtCount, goFuncDetails };
}

export function computeComplexityIndex({ wFileLoc, longFuncs, coupling, bootKB }) {
  const rWFile = Math.max(0.2, wFileLoc / COMPLEXITY_BASE.wFileLoc);
  const rFuncs = Math.max(0.2, Math.max(1, longFuncs) / COMPLEXITY_BASE.longFuncs);
  const rEdges = Math.max(0.2, Math.max(1, coupling) / COMPLEXITY_BASE.coupling);
  const rBoot = Math.max(0.2, Math.max(1, bootKB) / COMPLEXITY_BASE.bootKB);
  return Number(Math.pow(rWFile * rFuncs * rEdges * rBoot, 0.25).toFixed(2));
}
