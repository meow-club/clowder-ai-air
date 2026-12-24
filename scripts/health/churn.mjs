/**
 * Shared pure helpers for rolling fix-churn / rework metrics.
 * No IO, no git, no new tables: collect.mjs and rsi_probe.mjs both replay the same
 * commit stream through the same definitions so their numbers cannot drift apart.
 */

export const isFixCommitSubject = (subject) =>
  /^(fix|hotfix|bugfix)(\(|:|\s)/i.test(subject) || subject.includes("修复");

/**
 * Most recent fix-commit ending commits whose subject matches isFixCommitSubject.
 * Used for cooldown escalation decisions; index 0 is the newest commit in the stream.
 */
export function lastFixCommitIndex(commits, windowSize = 100) {
  const recent = commits.slice(-windowSize);
  for (let i = recent.length - 1; i >= 0; i--) {
    if (isFixCommitSubject(recent[i].subject || "")) return i;
  }
  return 0;
}

/**
 * Replay a chronological commit stream ([{subject, files:[[added,deleted,oldPath,newPath], ...]}]).
 * Commit files are normalised so removed paths carry newPath === null; renames carry a
 * distinct oldPath and are replayed forward so per-path history follows the file.
 * Returns { files: Map<path, {fixCount, totalCount}>, reworkCounts: Map<path, number> }.
 */
export function replayFileChurn(commits, { windowSize = 100, reworkWindowSize = 20 } = {}) {
  const files = new Map();
  const seenWindow = [];
  const reworkCounts = new Map();
  for (const commit of commits.slice(-windowSize)) {
    const subject = commit.subject || "";
    const fix = isFixCommitSubject(subject);
    const touched = new Set();
    for (const change of commit.files || []) {
      const oldPath = change[0];
      const newPath = change[1];
      if (oldPath && oldPath !== newPath) {
        if (files.has(oldPath)) {
          const prev = files.get(oldPath);
          const cur = files.get(newPath) || { fixCount: 0, totalCount: 0 };
          files.set(newPath, {
            fixCount: cur.fixCount + prev.fixCount,
            totalCount: cur.totalCount + prev.totalCount,
          });
          files.delete(oldPath);
        }
        if (reworkCounts.has(oldPath)) {
          reworkCounts.set(newPath, (reworkCounts.get(newPath) || 0) + reworkCounts.get(oldPath));
          reworkCounts.delete(oldPath);
        }
      }
      if (oldPath && newPath === null) {
        files.delete(oldPath);
        reworkCounts.delete(oldPath);
        continue;
      }
      const target = newPath || oldPath;
      if (target) touched.add(target);
    }
    if (fix && touched.size > 0) {
      const alreadyTouched = new Set();
      for (const f of touched) {
        if (seenWindow.some((s) => s.has(f))) alreadyTouched.add(f);
      }
      for (const f of alreadyTouched) {
        reworkCounts.set(f, (reworkCounts.get(f) || 0) + 1);
      }
    }
    seenWindow.push(touched);
    if (seenWindow.length > reworkWindowSize) seenWindow.shift();
    for (const f of touched) {
      const entry = files.get(f) || { fixCount: 0, totalCount: 0 };
      entry.totalCount++;
      if (fix) entry.fixCount++;
      files.set(f, entry);
    }
  }
  return { files, reworkCounts };
}

/**
 * Aggregate the trailing `windowSize` commits (default 100) into per-file
 * { fixCount, totalCount, reworkCount }. Unknown/missing fields stay 0.
 */
export function summarizeRecentChurn(commits, { windowSize = 100, reworkWindowSize = 20 } = {}) {
  const { files, reworkCounts } = replayFileChurn(commits || [], { windowSize, reworkWindowSize });
  const out = new Map();
  for (const [path, entry] of files) {
    out.set(path, {
      fixCount: entry.fixCount,
      totalCount: entry.totalCount,
      reworkCount: reworkCounts.get(path) || 0,
    });
  }
  return out;
}

export function churnKey(path, value) {
  // rsi_probe stores a bare fix count per path historically; accept both shapes.
  return typeof value === "number" ? value : value?.fixCount || 0;
}
