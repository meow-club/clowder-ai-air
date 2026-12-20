import type { StorageEntry } from "./api";

export function aggregateStorage(entries: StorageEntry[]) {
  const rows: StorageEntry[] = [];
  const groups = new Map<string, StorageEntry>();
  for (const e of entries) {
    if (e.group !== "clowder" || (e.category !== "memory" && e.category !== "config")) {
      rows.push(e);
      continue;
    }
    let row = groups.get(e.category);
    if (!row) {
      row = { ...e, bytes: 0, files: 0, skippedCount: 0, unreadableCount: 0, topChildren: [],
        cleanKind: "", cleanTargetId: "", sizeState: "complete" };
      groups.set(e.category, row);
      rows.push(row);
    }
    row.bytes += e.bytes;
    if (row.sizeState === "unmeasured" && row.bytes) row.sizeState = "partial";
    row.files += e.files;
    row.skippedCount += e.skippedCount;
    row.unreadableCount += e.unreadableCount;
    if (e.sizeState === "partial" || e.sizeState === "unmeasured") {
      row.path = e.path;
      row.sizeState = row.bytes ? "partial" : e.sizeState;
    }
    row.topChildren?.push({ name: e.path.split(/[\\/]/).pop() || e.path, bytes: e.bytes, sizeState: e.sizeState });
  }
  return rows;
}

export function storageRows(entries: StorageEntry[], group: string, query: string, only: boolean) {
  const term = query.trim().toLowerCase();
  return entries.filter(e => (!group || e.group === group) && (!only || e.cleanTargetId)
    && (!term || [e.name, e.path, e.category].some(text => text.toLowerCase().includes(term))
      || ((e.category === "memory" || e.category === "config") && e.topChildren?.some(c => c.name.toLowerCase().includes(term)))))
    .sort((a, b) => b.bytes - a.bytes);
}

export function mergedWorktrees(rows: StorageEntry[]) {
  return rows.filter(e => e.group === "worktrees" && e.cleanKind === "merged_worktree" && e.cleanTargetId && e.projectId);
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
  return e.group !== "untracked" && !e.orphan && (e.sizeState === "unmeasured" || e.sizeState === "partial");
}
