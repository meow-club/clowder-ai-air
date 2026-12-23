import type { StorageEntry, StorageSnapshot } from "./api";

type StorageRow = StorageEntry & { canReveal?: boolean };

export function canRevealStorage(e: StorageRow, cached?: boolean) {
  if (cached || e.pathExists === false) return false;
  if (e.group === "cli" && e.sizeState === "unmeasured") return false;
  return e.canReveal ?? (!e.unreadableCount || !!e.dirs);
}

export function isEntryCached(e: StorageEntry, snapshot?: StorageSnapshot): boolean {
  if (typeof e.cached === "boolean") return e.cached;
  const groupCached = snapshot?.groups?.[e.group]?.cached;
  if (typeof groupCached === "boolean") return groupCached;
  return Boolean(snapshot?.cached);
}

export function isGroupCached(group: string, items: StorageEntry[], snapshot?: StorageSnapshot): boolean {
  const meta = snapshot?.groups?.[group];
  if (meta && typeof meta.cached === "boolean") return meta.cached;
  if (items.length) return items.every(e => isEntryCached(e, snapshot));
  return Boolean(snapshot?.cached);
}

export function aggregateStorage(entries: StorageEntry[]) {
  const rows: StorageRow[] = [];
  const groups = new Map<string, StorageRow>();
  for (const e of entries) {
    if (e.group !== "clowder" || (e.category !== "memory" && e.category !== "config")) {
      rows.push(e);
      continue;
    }
    let row = groups.get(e.category);
    if (!row) {
      row = { ...e, canReveal: false, bytes: 0, files: 0, skippedCount: 0, unreadableCount: 0, topChildren: [],
        cleanKind: "", cleanTargetId: "", sizeState: "complete" };
      groups.set(e.category, row);
      rows.push(row);
    }
    const incomplete = e.sizeState === "partial" || e.sizeState === "unmeasured";
    if (!e.skippedCount && !e.unreadableCount && (!row.canReveal || incomplete)) {
      row.path = e.path;
      row.canReveal = true;
    }
    if (e.cached === false) row.cached = false;
    row.bytes += e.bytes;
    if (row.sizeState === "unmeasured" && row.bytes) row.sizeState = "partial";
    row.files += e.files;
    row.skippedCount += e.skippedCount;
    row.unreadableCount += e.unreadableCount;
    if (incomplete) {
      row.sizeState = row.bytes ? "partial" : e.sizeState;
    }
    row.topChildren?.push({ name: e.path.split(/[\\/]/).pop() || e.path, bytes: e.bytes, sizeState: e.sizeState });
  }
  return rows;
}

export function cleanableStorageCount(entries: StorageEntry[]) {
  return entries.filter(e => Boolean(e.cleanKind) && e.cleanKind !== "force_worktree").length;
}

export function activeCleanableStorageCount(entries: StorageEntry[], snapshot?: StorageSnapshot): number {
  return entries.filter(e => Boolean(e.cleanTargetId) && !e.singleOnly && !isEntryCached(e, snapshot)).length;
}

export function shellCleanupCounts(entries: StorageEntry[], snapshot?: StorageSnapshot): { removable: number; cached: number } {
  let removable = 0;
  let cached = 0;
  for (const e of entries) {
    if (e.cleanKind !== "untracked_shell") continue;
    if (isEntryCached(e, snapshot)) cached++;
    else if (e.cleanTargetId) removable++;
  }
  return { removable, cached };
}

export function storageRows(entries: StorageEntry[], group: string, query: string, only: boolean | "review", retained?: ReadonlyMap<string, number>) {
  const term = query.trim().toLowerCase();
  return entries.filter(e => (!group || e.group === group) && (!only || retained?.has(e.path) || (only === "review" ? e.cleanKind === "force_worktree" : e.cleanKind !== "force_worktree" && Boolean(e.cleanKind || e.cleanTargetId)))
    && (!term || [e.name, e.path, e.category].some(text => text.toLowerCase().includes(term))
      || ((e.category === "memory" || e.category === "config") && e.topChildren?.some(c => c.name.toLowerCase().includes(term)))))
    .sort((a, b) => (retained?.get(b.path) ?? b.bytes) - (retained?.get(a.path) ?? a.bytes));
}

export function mergedWorktrees(rows: StorageEntry[]) {
  return rows.filter(e => e.group === "worktrees" && (e.cleanKind === "merged_worktree" || (e.cleanKind === "keep_branch_worktree" && !e.singleOnly)) && e.cleanTargetId && e.projectId);
}

export function storageSize(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return Number(bytes.toFixed(1)) + " " + units[index];
}

export function storageRepos(items: StorageEntry[]) {
  const repos = new Map<string, StorageEntry[]>();
  for (const item of items) {
    const key = item.repoPath || "";
    const list = repos.get(key);
    if (list) list.push(item);
    else repos.set(key, [item]);
  }
  return repos;
}

export function canPrioritize(e: StorageEntry) {
  return e.pathExists !== false && !e.orphan && e.group !== "cli" && (e.sizeState === "unmeasured" || e.sizeState === "partial");
}

export function groupSize(entries: StorageEntry[], bytes: number, unknown: string) {
  if (entries.length && entries.every(e => e.sizeState === "unmeasured")) return unknown;
  return (entries.some(e => e.sizeState === "partial" || e.sizeState === "unmeasured") ? "≥ " : "") + storageSize(bytes);
}

export function cleanupReason(code?: string) {
  return code === "cleaning_busy" || code === "scanning_busy" || code === "stale_target" ? code : "check_failed";
}

export function storageUpdate(prev: StorageSnapshot | undefined, next: StorageSnapshot) {
  if (next.cleanup && !next.entries) return prev;
  if (
    next.status === "scanning" &&
    prev?.entries?.length &&
    (!next.entries || prev.scannedAt || prev.cached || prev.status === "done" || prev.entries.some(e => e.cleanTargetId))
  ) {
    const scan = next.scan ?? (next.files || next.bytes || next.current ? { current: next.current, files: next.files, bytes: next.bytes } : prev.scan);
    return { ...prev, status: "scanning" as const, error: "", current: next.current || prev.current, scan };
  }
  return next;
}

export function applyStorageScanEvent(
  state: { revision: number; snapshot?: StorageSnapshot },
  next: StorageSnapshot,
  onProgress?: (next: StorageSnapshot) => void,
) {
  if (next.cleanup && !next.entries) return state;
  // Lightweight scanning progress events never carry full entries and must NOT
  // bump revision; otherwise an in-flight auto-scan HTTP response with the cached
  // snapshot would be discarded and leave the initial screen empty.
  if (next.status === "scanning" && !next.entries) {
    onProgress?.(next);
    return state;
  }
  if (next.status === "scanning" && next.scan) onProgress?.(next);
  return { revision: state.revision + 1, snapshot: storageUpdate(state.snapshot, next) };
}

export function storageErrorKey(snapshot?: StorageSnapshot): string {
  return snapshot?.error ? `${snapshot.status}:${snapshot.error}` : "";
}

export function isStorageErrorVisible(hasSummary: boolean, snapshot: StorageSnapshot | undefined, dismissedError: string): boolean {
  return Boolean(hasSummary && snapshot?.status === "error" && storageErrorKey(snapshot) !== dismissedError);
}

export function worktreeLabel(e: StorageEntry, fallback: string, L: (zh: string, en: string) => string) {
  if (e.prNumber) return L("已合入 #", "Merged #") + e.prNumber;
  const pr = e.pr;
  if (!pr) return fallback;
  const state = { OPEN: L("进行中", "Open"), MERGED: L("已合入", "Merged"), CLOSED: L("已关闭", "Closed") }[pr.state];
  const detail = pr.different ? L("当前提交不同", "Different HEAD") :
    pr.state === "MERGED" && e.lifecycle === "unmerged" ? L("当前主线未核实", "Unverified on main") : "";
  return [e.lifecycle === "dirty" && fallback, state + " #" + pr.number, detail].filter(Boolean).join(" · ");
}
