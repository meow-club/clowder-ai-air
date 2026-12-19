import type { StorageEntry } from "./api";

export function storageRows(entries: StorageEntry[], group: string, query: string, only: boolean) {
  const term = query.trim().toLowerCase();
  return entries.filter(e => (!group || e.group === group) && (!only || e.cleanTargetId)
    && [e.name, e.path, e.category].some(text => text.toLowerCase().includes(term)))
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
