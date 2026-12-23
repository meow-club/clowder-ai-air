import type { StorageEntry, StorageSnapshot, WorktreeCleanupResult } from "./api";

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

export function isOpenPRWorktree(e: StorageEntry) {
  return e.group === "worktrees" && e.pr?.state === "OPEN";
}

export function isCleanableEntry(e: StorageEntry, snap?: StorageSnapshot) {
  return Boolean(e.cleanKind && e.cleanTargetId && !e.singleOnly && !isOpenPRWorktree(e) && !isEntryCached(e, snap));
}

export function isReviewEntry(e: StorageEntry, snap?: StorageSnapshot) {
  return Boolean(e.cleanKind && e.cleanTargetId && e.singleOnly && !isOpenPRWorktree(e) && !isEntryCached(e, snap));
}

export function cleanableStorageCount(entries: StorageEntry[], snap?: StorageSnapshot) {
  return entries.filter(e => isCleanableEntry(e, snap)).length;
}

export const activeCleanableStorageCount = cleanableStorageCount;

export function reviewStorageCount(entries: StorageEntry[], snap?: StorageSnapshot) {
  return entries.filter(e => isReviewEntry(e, snap)).length;
}

export function buildCleanupReceipt(targets: StorageEntry[], results: WorktreeCleanupResult[], total = targets.length, uncertain = false) {
  const names = new Map(targets.map(e => [e.cleanTargetId, e]));
  const kept = results.filter(r => r.removed && r.branchStatus === "kept")
    .map(r => ({ name: names.get(r.targetId)?.name ?? "", result: r }));
  const skipped = results.filter(r => !r.removed).map(r => ({
    ...r, path: names.get(r.targetId)?.path ?? "", bytes: names.get(r.targetId)?.bytes ?? 0,
  }));
  return { total, uncertain, removed: results.length - skipped.length, skipped, kept, remaining: total - results.length };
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

export function storageRows(entries: StorageEntry[], group: string, query: string, only: boolean | "review", snap?: StorageSnapshot) {
  const term = query.trim().toLowerCase();
  return entries.filter(e => (!group || e.group === group) && (!only || (only === "review" ? isReviewEntry(e, snap) : isCleanableEntry(e, snap)))
    && (!term || [e.name, e.path, e.category].some(text => text.toLowerCase().includes(term))
      || ((e.category === "memory" || e.category === "config") && e.topChildren?.some(c => c.name.toLowerCase().includes(term)))))
    .sort((a, b) => b.bytes - a.bytes);
}

export function mergedWorktrees(rows: StorageEntry[], snap?: StorageSnapshot) {
  return rows.filter(e => e.group === "worktrees" && isCleanableEntry(e, snap) && e.projectId);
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
  if (next.cleanup && !next.entries?.length) return prev;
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
  if (next.cleanup && !next.entries?.length) return state;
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

export function createCleanupStore() {
  type Receipt = ReturnType<typeof buildCleanupReceipt>;
  let current: StorageSnapshot["cleanup"];
  let latest: StorageSnapshot | undefined;
  let task: { targets: StorageEntry[]; total: number; recovered?: boolean } | undefined;
  let receipt: Receipt | undefined;
  let failures = new Map<string, Receipt["skipped"][number]>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(fn => fn());

  function settle(results: WorktreeCleanupResult[]) {
    if (!task || !results.length || results.length > task.total) return notify();
    const ids = new Set(task.targets.map(e => e.cleanTargetId));
    if (!results.every(r => r.targetId && ids.delete(r.targetId))) return notify();
    receipt = buildCleanupReceipt(task.targets, results, task.total);
    failures = new Map(failures);
    for (const r of receipt.skipped) failures.set(r.path, r);
    task = current = undefined;
    notify();
  }

  return {
    get: () => current,
    busy: () => !!current,
    receipt: () => receipt,
    failures: () => failures,
    settle,
    begin(targets: StorageEntry[]) {
      task = { targets, total: targets.length };
      receipt = undefined;
      current = { phase: "checking", total: targets.length, completed: 0, removed: 0, skipped: 0, currentPath: targets[0].path };
      notify();
    },
    update(snapshot: StorageSnapshot) {
      const { cleanup, cleanupResults, entries, status } = snapshot;
      if (receipt?.uncertain && !cleanupResults?.length) {
        if (status !== "done" || snapshot.cached || cleanup || !entries) return;
        // Reconnecting can replay the same completed scan without verifying anything.
        if (latest?.scannedAt && !(Date.parse(snapshot.scannedAt ?? "") > Date.parse(latest.scannedAt))) return;
        latest = snapshot;
        return this.reset();
      }
      if (entries?.length || (!cleanup && entries)) latest = snapshot;
      if (cleanupResults?.length) return settle(cleanupResults);
      if (cleanup) {
        current = cleanup;
        if (!task || (task.recovered && entries?.length)) {
          task = { targets: latest?.entries ?? [], total: cleanup.total, recovered: true };
          receipt = undefined;
        }
      } else if (task?.recovered && (entries || status)) {
        return this.disconnected();
      }
      notify();
    },
    disconnected() {
      if (!task) return;
      current = undefined;
      receipt = buildCleanupReceipt(task.targets, [], task.total, true);
      notify();
    },
    dismiss(path?: string) {
      if (!path && receipt?.uncertain) return;
      if (path) {
        failures = new Map(failures);
        failures.delete(path);
      }
      if (!path || receipt?.skipped.some(r => r.path === path)) {
        current = receipt = task = undefined;
      }
      notify();
    },
    reset() {
      task = current = receipt = undefined;
      failures = new Map();
      notify();
    },
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
}
