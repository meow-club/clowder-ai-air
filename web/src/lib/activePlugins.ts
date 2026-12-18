import type { PluginInfo } from "./api.ts";

export interface ActivePluginSlot { key: string; pluginId: string; entry: string; title: string }

let activePlugins: PluginInfo[] = [];
const listeners = new Set<() => void>();

export function syncActivePlugins(list: PluginInfo[]) {
  activePlugins = list.filter((p) => p.enabled && p.status === "active" && p.kind === "extension");
  for (const cb of [...listeners]) cb();
}

export const getActivePlugins = () => activePlugins;

export function subscribeActivePlugins(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function slotOf(p: PluginInfo, entry: string, title?: string): ActivePluginSlot {
  return { key: p.id + ":" + entry, pluginId: p.id, entry, title: title?.trim() || p.name };
}

export function findContentProvider(plugins: PluginInfo[], fileName?: string): ActivePluginSlot | null {
  const lower = fileName?.toLowerCase();
  if (!lower) return null;
  for (const p of plugins) {
    for (const cp of p.contentProviders ?? []) {
      if (!cp?.entry?.trim() || !Array.isArray(cp.extensions)) continue;
      const matches = cp.extensions.some((raw) => {
        if (typeof raw !== "string" || raw.trim().length <= 1) return false;
        return lower.endsWith((raw.startsWith(".") ? raw : "." + raw).toLowerCase());
      });
      if (matches) return slotOf(p, cp.entry, cp.title);
    }
  }
  return null;
}
