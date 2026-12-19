import type { PluginUpdateCheckItem, PluginUpdateResult } from "./api";

type Translate = (zh: string, en: string) => string;

export function availablePluginIds(updates: Record<string, PluginUpdateCheckItem>) {
  return Object.values(updates).filter((item) => item.updateAvailable).map((item) => item.id);
}

export function checkNotice(items: PluginUpdateCheckItem[], L: Translate) {
  const available = items.filter((i) => i.updateAvailable).length;
  const failed = items.filter((i) => i.error);
  const skipped = items.filter((i) => !i.checkable);
  const parts = [];
  if (available) parts.push(L(`${available} 个插件可更新`, `${available} available`));
  if (failed.length) parts.push(L(`${failed.length} 个检查失败`, `${failed.length} checks failed`));
  if (skipped.length) parts.push(L(`${skipped.length} 个无法自动检查`, `${skipped.length} cannot be checked automatically`));
  return {
    kind: failed.length || skipped.length ? "err" as const : "ok" as const,
    text: parts.join(" · ") || L("已是最新", "Up to date"),
    target: failed[0]?.id ?? skipped[0]?.id,
  };
}

export function updateNotice(results: PluginUpdateResult[], L: Translate) {
  const changed = results.filter((r) => r.status === "updated");
  const failed = results.filter((r) => r.status === "failed");
  const names = changed.map((r) => r.changeType === "content"
    ? L(`${r.name} 内容已更新，仍为 v${r.currentVersion}`, `${r.name} content updated, still v${r.currentVersion}`)
    : `${r.name} v${r.currentVersion} → v${r.latestVersion}`);
  const summary = failed.length
    ? L(`已更新 ${changed.length} 个，${failed.length} 个失败`, `${changed.length} updated, ${failed.length} failed`)
    : changed.length ? L(`已更新 ${changed.length} 个`, `${changed.length} updated`) : L("已是最新", "Up to date");
  return {
    kind: failed.length ? "err" as const : "ok" as const,
    text: [summary, ...names].join(" · "),
    target: failed[0]?.id,
  };
}
