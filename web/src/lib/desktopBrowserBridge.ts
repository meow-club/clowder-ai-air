export interface BrowserState {
  rev?: number;
  browserId?: number;
  topicId?: string;
  owner?: string;
  operator?: string;
  operation?: string;
  paused?: boolean;
  front?: boolean;
  managedCount?: number;
  limit?: { tabId: string; title: string; pinned: boolean }[];
  tabs?: BrowserState[];
  tabId: string;
  url: string;
  title: string;
  navigationId: number;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  error?: string;
}

export interface BrowserDownloadEvent {
  tabId: string;
  download: unknown;
}

export interface BrowserEvents {
  browser_state?: (state: BrowserState) => void;
  browser_closed?: (state: BrowserState) => void;
  browser_download?: (data: BrowserDownloadEvent) => void;
  browser_key?: (data: { tabId: string; key: string }) => void;
  browser_open?: (data: { tabId: string; url: string }) => void;
  reconnect?: () => void;
  disconnect?: () => void;
}

/** Accepts a tab update only when its monotonic host rev is not older than the last seen rev. */
export function acceptBrowserRev(
  lastRevByTab: Map<string, number>,
  tabId: string,
  rev: number | undefined,
): boolean {
  if (typeof rev !== "number" || !Number.isFinite(rev)) return true;
  const last = lastRevByTab.get(tabId);
  if (last !== undefined && rev < last) return false;
  lastRevByTab.set(tabId, rev);
  return true;
}

/** Splits a host `list` snapshot using its monotonic `rev`, skipping tabs touched at a newer rev. */
export function partitionHostSnapshot(
  hostTabs: readonly BrowserState[],
  snapshotRev: number | undefined,
  lastRevByTab: Map<string, number>,
) {
  const hasRev = typeof snapshotRev === "number" && Number.isFinite(snapshotRev);
  const isFresh = (tabId: string) => !hasRev || (lastRevByTab.get(tabId) ?? -Infinity) <= snapshotRev;
  const aliveManaged = new Set(hostTabs.filter((t) => Boolean(t.owner)).map((t) => t.tabId));
  const upsertTabs: BrowserState[] = [];
  for (const ht of hostTabs) {
    if (!isFresh(ht.tabId)) continue;
    const rev = hasRev ? Math.max(snapshotRev, ht.rev ?? 0) : ht.rev;
    if (typeof rev === "number" && Number.isFinite(rev)) lastRevByTab.set(ht.tabId, rev);
    upsertTabs.push(ht);
  }
  return { upsertTabs, aliveManaged, isFresh };
}
