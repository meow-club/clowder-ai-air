import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  countLines,
  extractHttpRoutes,
  isAdrOrRulesDoc,
  isInternalBizGo,
  isNonTestSource,
  subsystemOf,
  topModule,
} from "./analyzer.mjs";

/**
 * Fixed conserved-quantity thresholds for advisory semantic review warnings.
 * Intentionally never persisted into ratchet.json or overridden by ratchet limits.
 */
export const SEMANTIC_REVIEW_THRESHOLDS = Object.freeze({
  netBizLoc: 800,
  newHttpRoutes: 2,
  newStoreTables: 1,
  adrDocsChanged: 1,
});

function tryGit(rootDir, args, opts = {}) {
  try {
    return execFileSync("git", args, {
      cwd: rootDir,
      encoding: "encoding" in opts ? opts.encoding : "utf8",
      input: opts.input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
  } catch {
    return null;
  }
}

function isServerBizGo(rel) {
  return rel.startsWith("internal/server/") && rel.endsWith(".go") && !rel.endsWith("_test.go");
}

/**
 * Resolve the comparison base commit via git merge-base against the workspace HEAD.
 * Returns { ref, commit } or null when not in a git repo or no base ref is available.
 */
export function resolveReviewBase(rootDir, { baseRef = "", env = process.env } = {}) {
  if (baseRef === false || baseRef === "none") return null;
  const head = tryGit(rootDir, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head || !head.trim()) return null;

  const candidates = [];
  if (typeof baseRef === "string" && baseRef.trim()) {
    candidates.push(baseRef.trim());
  } else {
    const ghBase = (env?.GITHUB_BASE_REF || "").trim();
    if (ghBase) {
      candidates.push(`origin/${ghBase}`, ghBase);
    }
    candidates.push("main", "origin/main", "master", "origin/master");
  }

  const seen = new Set();
  for (const cand of candidates) {
    if (!cand || seen.has(cand)) continue;
    seen.add(cand);
    const resolved = tryGit(rootDir, ["rev-parse", "--verify", "--quiet", `${cand}^{commit}`]);
    if (!resolved || !resolved.trim()) continue;
    const mb = tryGit(rootDir, ["merge-base", cand, "HEAD"]);
    if (mb && mb.trim()) {
      return { ref: cand, commit: mb.trim() };
    }
  }
  return null;
}

/**
 * Batch-read git blob contents at <commit>:<path> in a single git cat-file invocation.
 */
function readGitBlobsAtCommit(rootDir, commit, relPaths) {
  const out = new Map();
  if (!relPaths || relPaths.length === 0) return out;
  const input = relPaths.map((p) => `${commit}:${p}`).join("\n") + "\n";
  const buf = tryGit(rootDir, ["cat-file", "--batch"], { encoding: null, input });
  if (!buf || buf.length === 0) return out;

  let pos = 0;
  let idx = 0;
  while (pos < buf.length && idx < relPaths.length) {
    const nl = buf.indexOf(10, pos);
    if (nl < 0) break;
    const header = buf.subarray(pos, nl).toString("utf8").trim();
    pos = nl + 1;
    const rel = relPaths[idx++];
    if (header.endsWith(" missing")) continue;
    const parts = header.split(" ");
    const size = parseInt(parts[parts.length - 1], 10);
    if (!Number.isFinite(size) || size < 0 || pos + size > buf.length) break;
    out.set(rel, buf.subarray(pos, pos + size).toString("utf8"));
    pos += size + 1; // skip trailing LF
  }
  return out;
}

function collectHttpRoutesAtBase(rootDir, baseCommit) {
  const listed = tryGit(rootDir, ["ls-tree", "-r", "-z", "--name-only", baseCommit, "--", "internal/server"]);
  if (!listed) return new Set();
  const rels = listed.split("\0").filter((p) => p && isServerBizGo(p));
  const blobs = readGitBlobsAtCommit(rootDir, baseCommit, rels);
  const routes = new Set();
  for (const txt of blobs.values()) {
    for (const r of extractHttpRoutes(txt)) routes.add(r);
  }
  return routes;
}

function collectSqliteTablesAtBase(rootDir, baseCommit, parseStoreTables) {
  const listed = tryGit(rootDir, ["ls-tree", "-r", "-z", "--name-only", baseCommit, "--", "internal"]);
  if (!listed) return new Set();
  const rels = listed.split("\0").filter((p) => p && isInternalBizGo(p));
  const blobs = readGitBlobsAtCommit(rootDir, baseCommit, rels);
  const tables = new Set();
  for (const [rel, txt] of blobs.entries()) {
    const pkg = topModule(rel);
    for (const t of parseStoreTables(txt)) tables.add(`${pkg}::${t}`);
  }
  return tables;
}

function collectSqliteTablesInWorkspace(rootDir, workspaceFiles, parseStoreTables) {
  const rels = workspaceFiles
    ? workspaceFiles.filter((p) => isInternalBizGo(p.replace(/\\/g, "/")))
    : (tryGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "internal"]) || "")
        .split("\0")
        .filter((p) => p && isInternalBizGo(p));
  const tables = new Set();
  for (const rel of rels) {
    const abs = path.join(rootDir, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const txt = fs.readFileSync(abs, "utf8");
      const pkg = topModule(rel.replace(/\\/g, "/"));
      for (const t of parseStoreTables(txt)) tables.add(`${pkg}::${t}`);
    } catch {
      // Ignore deleted or unreadable files.
    }
  }
  return tables;
}

function collectHttpRoutesInWorkspace(rootDir, workspaceFiles) {
  const rels = workspaceFiles
    ? workspaceFiles.filter((p) => isServerBizGo(p.replace(/\\/g, "/")))
    : (tryGit(rootDir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "internal/server"]) || "")
        .split("\0")
        .filter((p) => p && isServerBizGo(p));
  const routes = new Set();
  for (const rel of rels) {
    const abs = path.join(rootDir, rel);
    try {
      if (!fs.statSync(abs).isFile()) continue;
      const txt = fs.readFileSync(abs, "utf8");
      for (const r of extractHttpRoutes(txt)) routes.add(r);
    } catch {
      // Ignore deleted or unreadable files.
    }
  }
  return routes;
}

/**
 * Scan conserved-quantity delta between resolved git merge-base and current workspace
 * (including committed branch changes, staged, unstaged, and untracked files).
 */
export function scanSemanticReviewDelta(
  rootDir,
  { baseRef = "", env = process.env, workspaceFiles = null, parseStoreTables = null } = {},
) {
  const base = resolveReviewBase(rootDir, { baseRef, env });
  if (!base) return null;

  const numstatRaw = tryGit(rootDir, ["diff", "--no-renames", "--numstat", "-z", base.commit]);
  if (numstatRaw === null) return null;

  const changedFiles = new Set();
  const subsystems = new Map();
  let addedBizLoc = 0;
  let deletedBizLoc = 0;
  let netBizLoc = 0;

  for (const entry of numstatRaw.split("\0")) {
    if (!entry) continue;
    const tab1 = entry.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = entry.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;
    const addStr = entry.slice(0, tab1);
    const delStr = entry.slice(tab1 + 1, tab2);
    const rel = entry.slice(tab2 + 1).replace(/\\/g, "/");
    if (!rel) continue;
    changedFiles.add(rel);
    if (addStr === "-" || delStr === "-") continue;
    if (!isNonTestSource(rel)) continue;
    const added = parseInt(addStr, 10) || 0;
    const deleted = parseInt(delStr, 10) || 0;
    const net = added - deleted;
    addedBizLoc += added;
    deletedBizLoc += deleted;
    netBizLoc += net;
    const sub = subsystemOf(rel);
    subsystems.set(sub, (subsystems.get(sub) || 0) + net);
  }

  const untrackedRaw = tryGit(rootDir, ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (untrackedRaw) {
    for (const rawRel of untrackedRaw.split("\0")) {
      if (!rawRel) continue;
      const rel = rawRel.replace(/\\/g, "/");
      if (changedFiles.has(rel)) continue;
      changedFiles.add(rel);
      if (!isNonTestSource(rel)) continue;
      const abs = path.join(rootDir, rel);
      try {
        if (!fs.statSync(abs).isFile()) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue; // skip binary files
        const loc = countLines(buf.toString("utf8"));
        if (loc <= 0) continue;
        addedBizLoc += loc;
        netBizLoc += loc;
        const sub = subsystemOf(rel);
        subsystems.set(sub, (subsystems.get(sub) || 0) + loc);
      } catch {
        // Ignore vanished untracked files.
      }
    }
  }

  const adrDocs = [...changedFiles].filter((p) => isAdrOrRulesDoc(p)).sort();

  let addedRoutes = [];
  const serverTouched = [...changedFiles].some((p) => isServerBizGo(p));
  if (serverTouched) {
    const baseRoutes = collectHttpRoutesAtBase(rootDir, base.commit);
    const curRoutes = collectHttpRoutesInWorkspace(rootDir, workspaceFiles);
    addedRoutes = [...curRoutes].filter((r) => !baseRoutes.has(r)).sort();
  }

  let addedTables = [];
  const internalGoTouched = [...changedFiles].some((p) => isInternalBizGo(p));
  if (internalGoTouched && typeof parseStoreTables === "function") {
    const baseTables = collectSqliteTablesAtBase(rootDir, base.commit, parseStoreTables);
    const curTables = collectSqliteTablesInWorkspace(rootDir, workspaceFiles, parseStoreTables);
    const baseBareNames = new Set([...baseTables].map((k) => k.split("::")[1]));
    const addedEntries = [...curTables].filter((k) => !baseTables.has(k));
    const addedBareCounts = new Map();
    for (const k of addedEntries) {
      const bare = k.split("::")[1];
      addedBareCounts.set(bare, (addedBareCounts.get(bare) || 0) + 1);
    }
    addedTables = addedEntries
      .map((k) => {
        const [pkg, bare] = k.split("::");
        return baseBareNames.has(bare) || (addedBareCounts.get(bare) || 0) > 1 ? `${pkg}/${bare}` : bare;
      })
      .sort();
  }

  const topSubsystems = [...subsystems.entries()]
    .filter(([, net]) => net > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([name, net]) => ({ name, net }));

  return {
    baseRef: base.ref,
    baseCommit: base.commit,
    changedFileCount: changedFiles.size,
    addedBizLoc,
    deletedBizLoc,
    netBizLoc,
    addedRoutes,
    addedTables,
    adrDocs,
    topSubsystems,
  };
}

/**
 * Evaluate a conserved-quantity delta against fixed semantic review thresholds.
 * Always advisory (non-blocking) and decoupled from how any external system reacts.
 */
export function evaluateSemanticReviewWarning(delta, thresholds = SEMANTIC_REVIEW_THRESHOLDS) {
  if (!delta) return null;
  const reasons = [];

  if (delta.netBizLoc >= thresholds.netBizLoc) {
    reasons.push(`非测试源码净增 +${delta.netBizLoc.toLocaleString("en-US")} 行（≥${thresholds.netBizLoc}）`);
  }
  if (delta.addedRoutes.length >= thresholds.newHttpRoutes) {
    const preview = delta.addedRoutes.slice(0, 4).join(", ");
    const suffix = delta.addedRoutes.length > 4 ? ` 等 ${delta.addedRoutes.length} 条` : "";
    reasons.push(`新增 HTTP 路由 ${delta.addedRoutes.length} 条（≥${thresholds.newHttpRoutes}：${preview}${suffix}）`);
  }
  if (delta.addedTables.length >= thresholds.newStoreTables) {
    reasons.push(`新增 SQLite 表 ${delta.addedTables.length} 张（${delta.addedTables.join(", ")}）`);
  }
  if (delta.adrDocs.length >= thresholds.adrDocsChanged) {
    reasons.push(`改动红线/ADR 文档（${delta.adrDocs.join(", ")}）`);
  }

  if (reasons.length === 0) return null;

  const subNote =
    delta.topSubsystems.length > 0
      ? `；主要增长：${delta.topSubsystems.map((s) => `${s.name} +${s.net}`).join(", ")}`
      : "";

  return {
    rule: "semantic-review-warn",
    target: `${delta.baseRef}...WORKTREE`,
    actual: delta.netBizLoc,
    limit: thresholds.netBizLoc,
    reasons,
    details: {
      baseRef: delta.baseRef,
      baseCommit: delta.baseCommit,
      netBizLoc: delta.netBizLoc,
      addedBizLoc: delta.addedBizLoc,
      deletedBizLoc: delta.deletedBizLoc,
      addedRoutes: delta.addedRoutes,
      addedTables: delta.addedTables,
      adrDocs: delta.adrDocs,
      topSubsystems: delta.topSubsystems,
    },
    message: `相对 ${delta.baseRef} 触达语义审校阈值（${reasons.join("；")}${subNote}），建议做独立语义审校（核查补丁链、常驻复杂度与 ADR/安全边界）`,
  };
}
