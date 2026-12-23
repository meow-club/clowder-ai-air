import { tr } from "./i18n.ts";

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

export interface BrowserBanner {
  kind: "ok" | "neutral";
  text: string;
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

export interface BrowserRevLedger {
  snapshotFloorRev: number;
  lastRevByTab: Map<string, number>;
}

export function createBrowserRevLedger(): BrowserRevLedger {
  return { snapshotFloorRev: -1, lastRevByTab: new Map() };
}

export function isValidBrowserRev(rev: unknown): rev is number {
  return typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0;
}

/**
 * Checks whether a single-tab event or command reply is strictly newer than
 * both the last accepted snapshot floor and that tab's previous revision.
 */
export function acceptBrowserEvent(
  ledger: BrowserRevLedger,
  tabId: string,
  rev: unknown,
): boolean {
  if (!tabId || !isValidBrowserRev(rev)) return false;
  if (rev <= ledger.snapshotFloorRev) return false;
  if (rev <= (ledger.lastRevByTab.get(tabId) ?? -1)) return false;
  ledger.lastRevByTab.set(tabId, rev);
  return true;
}

/**
 * Validates and applies a complete host `list`/`clean_managed` snapshot.
 * Advances `snapshotFloorRev` and reclaims `lastRevByTab` entries at or below `rev`.
 */
export function acceptBrowserSnapshot(
  ledger: BrowserRevLedger,
  rev: unknown,
  hostTabs: readonly BrowserState[],
) {
  if (!isValidBrowserRev(rev) || rev < ledger.snapshotFloorRev) return null;
  const upsertTabs: BrowserState[] = [];
  const aliveManaged = new Set<string>();
  for (const ht of hostTabs) {
    if (!ht.tabId) continue;
    if (ht.owner) aliveManaged.add(ht.tabId);
    if ((ledger.lastRevByTab.get(ht.tabId) ?? -1) <= rev) {
      upsertTabs.push(ht);
    }
  }
  const canClose = (tabId: string) => (ledger.lastRevByTab.get(tabId) ?? -1) <= rev;
  ledger.snapshotFloorRev = rev;
  for (const [id, last] of ledger.lastRevByTab) {
    if (last <= rev) ledger.lastRevByTab.delete(id);
  }
  return { upsertTabs, aliveManaged, canClose };
}

export interface BrowserSyncSnapshot {
  disconnected: boolean;
  reconnecting: boolean;
  managedCount: number;
  limits: Record<string, BrowserState["limit"]>;
  banners: Record<string, BrowserBanner>;
}

export interface BrowserSessionDeps {
  commitState: (ev: BrowserState, opts: { front: boolean }) => void;
  closeManagedNotIn: (aliveManaged: ReadonlySet<string>, canClose: (tabId: string) => boolean) => void;
  closeTabById: (tabId: string) => void;
  getActiveTabId: () => string | undefined;
  command: (action: string, tabId: string, data?: Record<string, unknown>) => Promise<BrowserState>;
  reconnectBridge: () => void;
  onChange?: (snapshot: BrowserSyncSnapshot) => void;
  onError?: (tabId: string, err: Error) => void;
  messages?: {
    reconnected: string;
    reconnectedSynced: string;
    closed: string;
    download: string;
    kept: string;
    cleaned: string;
  };
}

const DEFAULT_MESSAGES = {
  reconnected: tr("已恢复连接", "Reconnected"),
  reconnectedSynced: tr("已恢复连接 · 归属已同步", "Reconnected · ownership synced"),
  closed: tr("该标签页已由宿主或会话关闭", "This tab was closed by the host or session"),
  download: tr("已触发文件下载", "File download started"),
  kept: tr("已转为你的自有标签页，解除自动回收", "Kept as your tab; auto-close disabled"),
  cleaned: tr("已清理未暂停的托管标签页", "Cleaned unpaused managed tabs"),
};

/**
 * Single-source controller for embedded browser host state.
 * Lives strictly inside a workbench hook instance (never module-global).
 */
export function createBrowserSessionController(deps: BrowserSessionDeps) {
  const msg = deps.messages ?? DEFAULT_MESSAGES;
  const ledger = createBrowserRevLedger();
  let alive = true;
  let connEpoch = 0;
  let disconnected = false;
  let reconnecting = false;
  let seenDisconnect = false;
  let listSyncedEpoch = -1;
  let activeConfirmedEpoch = -1;
  let syncedBannerShownForEpoch = -1;
  let managedCount = 0;
  const limits = new Map<string, BrowserState["limit"]>();
  const banners = new Map<string, BrowserBanner>();

  const emitChange = () => {
    if (!alive || !deps.onChange) return;
    deps.onChange({
      disconnected,
      reconnecting,
      managedCount,
      limits: Object.fromEntries(limits),
      banners: Object.fromEntries(banners),
    });
  };

  const setBanner = (tabId: string, banner: BrowserBanner | undefined) => {
    if (!tabId) return;
    if (banner) banners.set(tabId, banner);
    else banners.delete(tabId);
    emitChange();
  };

  const maybeFinishSync = (epoch: number, tabId: string | undefined) => {
    if (!seenDisconnect || disconnected || epoch !== connEpoch) return;
    if (!tabId || tabId !== deps.getActiveTabId()) return;
    if (activeConfirmedEpoch !== epoch) return;
    if (listSyncedEpoch === epoch && syncedBannerShownForEpoch !== epoch) {
      syncedBannerShownForEpoch = epoch;
      seenDisconnect = false;
      setBanner(tabId, { kind: "ok", text: msg.reconnectedSynced });
    } else if (listSyncedEpoch !== epoch) {
      setBanner(tabId, { kind: "ok", text: msg.reconnected });
    }
  };

  const applySingle = (ev: BrowserState, opts: { front: boolean; fromResponse?: boolean; epoch?: number }): boolean => {
    if (!alive) return false;
    if (opts.epoch !== undefined && opts.epoch !== connEpoch) return false;
    if (!ev.tabId) return false;
    if (typeof ev.managedCount === "number") managedCount = ev.managedCount;
    if (ev.limit) {
      limits.set(ev.tabId, ev.limit);
      emitChange();
      return false;
    }
    if (!acceptBrowserEvent(ledger, ev.tabId, ev.rev)) {
      // Same-rev or older duplicate: do not mutate state or trigger front.
      if (opts.fromResponse && isValidBrowserRev(ev.rev) && ev.rev >= ledger.snapshotFloorRev) {
        limits.delete(ev.tabId);
        emitChange();
        return true;
      }
      return false;
    }
    limits.delete(ev.tabId);
    deps.commitState(ev, { front: opts.front });
    emitChange();
    return true;
  };

  const applySnapshot = (res: BrowserState, epoch: number): boolean => {
    if (!alive || epoch !== connEpoch || !Array.isArray(res.tabs)) return false;
    const snap = acceptBrowserSnapshot(ledger, res.rev, res.tabs);
    if (!snap) return false;
    if (typeof res.managedCount === "number") managedCount = res.managedCount;
    for (const ht of snap.upsertTabs) {
      limits.delete(ht.tabId);
      deps.commitState({ ...ht, front: false }, { front: false });
    }
    deps.closeManagedNotIn(snap.aliveManaged, snap.canClose);
    disconnected = false;
    reconnecting = false;
    listSyncedEpoch = epoch;
    const activeId = deps.getActiveTabId();
    if (activeId && snap.upsertTabs.some((t) => t.tabId === activeId)) {
      activeConfirmedEpoch = epoch;
    }
    emitChange();
    maybeFinishSync(epoch, activeId);
    return true;
  };

  const syncList = (epoch = connEpoch) => {
    return deps
      .command("list", "")
      .then((res) => {
        if (!alive || epoch !== connEpoch) return;
        applySnapshot(res, epoch);
      })
      .catch(() => {
        if (!alive || epoch !== connEpoch) return;
        if (activeConfirmedEpoch !== epoch) {
          disconnected = true;
          reconnecting = false;
          emitChange();
        }
      });
  };

  const refreshTab = (
    tab: { id: string; url: string; pinned?: boolean; owner?: string },
    topicId: string,
    epoch = connEpoch,
  ) => {
    if (!alive || !tab.url) return Promise.resolve(undefined);
    const req = tab.owner
      ? deps.command("state", tab.id, { pinned: tab.pinned })
      : deps.command("create", tab.id, { url: tab.url, pinned: tab.pinned, topicId }).then((s) =>
          !alive || epoch !== connEpoch || s.limit
            ? s
            : deps.command("state", tab.id, { pinned: tab.pinned }),
        );
    return req
      .then((s) => {
        if (!alive || epoch !== connEpoch) return undefined;
        if (s.tabId) {
          applySingle(s, { front: false, fromResponse: true, epoch });
          if (s.tabId === deps.getActiveTabId()) {
            activeConfirmedEpoch = epoch;
            disconnected = false;
            reconnecting = false;
            emitChange();
            maybeFinishSync(epoch, s.tabId);
          }
        }
        return s;
      })
      .catch((err: Error) => {
        if (!alive || epoch !== connEpoch) return undefined;
        seenDisconnect = true;
        activeConfirmedEpoch = -1;
        disconnected = true;
        reconnecting = false;
        emitChange();
        deps.onError?.(tab.id, err);
        return undefined;
      });
  };

  const onDisconnect = () => {
    if (!alive) return;
    connEpoch++;
    seenDisconnect = true;
    listSyncedEpoch = -1;
    activeConfirmedEpoch = -1;
    disconnected = true;
    reconnecting = false;
    banners.clear();
    emitChange();
  };

  const onReconnectEvent = (activeTab?: { id: string; url: string; pinned?: boolean; owner?: string }, topicId = "") => {
    if (!alive) return;
    connEpoch++;
    const epoch = connEpoch;
    listSyncedEpoch = -1;
    activeConfirmedEpoch = -1;
    void syncList(epoch);
    if (activeTab?.url) {
      void refreshTab(activeTab, topicId, epoch);
    }
  };

  const onBrowserState = (ev: BrowserState) => {
    applySingle(ev, { front: Boolean(ev.front), epoch: connEpoch });
  };

  const onBrowserClosed = (ev: BrowserState) => {
    if (!alive) return;
    if (!acceptBrowserEvent(ledger, ev.tabId, ev.rev)) return;
    limits.delete(ev.tabId);
    setBanner(ev.tabId, { kind: "neutral", text: msg.closed });
    deps.closeTabById(ev.tabId);
  };

  const onBrowserDownload = (ev: BrowserDownloadEvent) => {
    if (!alive) return;
    setBanner(ev.tabId, { kind: "ok", text: msg.download });
  };

  const runCommand = async (
    action: string,
    tabId: string,
    data: Record<string, unknown> = {},
  ): Promise<BrowserState | undefined> => {
    const epoch = connEpoch;
    const res = await deps.command(action, tabId, data);
    if (!alive || epoch !== connEpoch) return undefined;
    if (res.tabId) applySingle(res, { front: false, fromResponse: true, epoch });
    return res;
  };

  const runControl = async (
    action: "pause" | "resume" | "keep",
    tabId: string,
  ): Promise<BrowserState | undefined> => {
    const epoch = connEpoch;
    const res = await deps.command(action, tabId);
    if (!alive || epoch !== connEpoch) return undefined;
    const applied = res.tabId ? applySingle(res, { front: false, fromResponse: true, epoch }) : false;
    if (action === "keep" && !res.limit && (applied || res.tabId)) {
      setBanner(tabId, { kind: "ok", text: msg.kept });
    }
    return res;
  };

  const cleanManagedTabs = async (tabId: string): Promise<void> => {
    const epoch = connEpoch;
    const res = await deps.command("clean_managed", "");
    if (!alive || epoch !== connEpoch) return;
    applySnapshot(res, epoch);
    if (tabId) setBanner(tabId, { kind: "ok", text: msg.cleaned });
  };

  const cancelKeep = (tabId: string) => {
    if (limits.delete(tabId)) emitChange();
  };

  const reconnect = () => {
    if (!alive) return;
    connEpoch++;
    listSyncedEpoch = -1;
    activeConfirmedEpoch = -1;
    reconnecting = true;
    emitChange();
    deps.reconnectBridge();
  };

  const dispose = () => {
    alive = false;
    connEpoch++;
  };

  return {
    ledger,
    getSnapshot: (): BrowserSyncSnapshot => ({
      disconnected,
      reconnecting,
      managedCount,
      limits: Object.fromEntries(limits),
      banners: Object.fromEntries(banners),
    }),
    getConnEpoch: () => connEpoch,
    syncList,
    refreshTab,
    onDisconnect,
    onReconnectEvent,
    onBrowserState,
    onBrowserClosed,
    onBrowserDownload,
    runCommand,
    runControl,
    cleanManagedTabs,
    cancelKeep,
    dismissBanner: (tabId: string) => setBanner(tabId, undefined),
    reconnect,
    dispose,
  };
}
