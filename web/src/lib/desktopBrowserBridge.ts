export interface BrowserState {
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
  synced?: () => void;
}

/** Filters a host `list` snapshot by per-tab event sequence so unrelated updates never drop the whole snapshot. */
export function partitionReconcileSnapshot(
  hostTabs: readonly BrowserState[],
  tabEventSeq: ReadonlyMap<string, number>,
  startEventSeq: number,
) {
  const isFresh = (tabId: string) => (tabEventSeq.get(tabId) ?? 0) <= startEventSeq;
  const aliveManaged = new Set(hostTabs.filter((t) => Boolean(t.owner)).map((t) => t.tabId));
  const upsertTabs = hostTabs.filter((t) => isFresh(t.tabId));
  return { upsertTabs, aliveManaged, isFresh };
}
