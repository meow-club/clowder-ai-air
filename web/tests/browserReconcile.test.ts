import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptBrowserEvent,
  acceptBrowserSnapshot,
  createBrowserRevLedger,
  createBrowserSessionController,
  type BrowserState,
} from "../src/lib/desktopBrowserBridge.ts";

function st(tabId: string, rev: number, patch: Partial<BrowserState> = {}): BrowserState {
  return {
    rev,
    tabId,
    url: `https://example.com/${tabId}`,
    title: tabId,
    navigationId: 1,
    loading: false,
    canBack: false,
    canForward: false,
    ...patch,
  };
}

function makeHarness(initialActiveTabId?: string) {
  let activeTabId = initialActiveTabId;
  const tabs = new Map<string, BrowserState>();
  const closed: string[] = [];
  const committed: BrowserState[] = [];
  let reconnectCalls = 0;
  let handler: (action: string, tabId: string, data?: Record<string, unknown>) => Promise<BrowserState> = () =>
    Promise.resolve(st("", 0));

  const ctrl = createBrowserSessionController({
    commitState: (ev) => {
      committed.push(ev);
      tabs.set(ev.tabId, { ...ev });
    },
    closeManagedNotIn: (aliveManaged, canClose) => {
      for (const [id, t] of tabs) {
        if (t.owner && canClose(id) && !aliveManaged.has(id)) {
          tabs.delete(id);
          closed.push(id);
        }
      }
    },
    closeTabById: (id) => {
      tabs.delete(id);
      closed.push(id);
    },
    getActiveTabId: () => activeTabId,
    command: (action, tabId, data) => handler(action, tabId, data),
    reconnectBridge: () => {
      reconnectCalls++;
    },
  });

  return {
    ctrl,
    tabs,
    closed,
    committed,
    setActiveTabId: (id?: string) => {
      activeTabId = id;
    },
    setCommand: (fn: typeof handler) => {
      handler = fn;
    },
    getReconnectCalls: () => reconnectCalls,
  };
}

test("#1 A@2 -> empty list@5 -> late A@3 never resurrects closed tab", () => {
  const h = makeHarness("A");
  h.ctrl.onBrowserState(st("A", 2, { owner: "s1" }));
  assert.equal(h.tabs.has("A"), true);

  const snap = acceptBrowserSnapshot(h.ctrl.ledger, 5, []);
  assert.ok(snap);
  assert.equal(snap.canClose("A"), true);
  h.tabs.delete("A");
  assert.equal(h.ctrl.ledger.lastRevByTab.has("A"), false);

  h.ctrl.onBrowserState(st("A", 3, { owner: "s1" }));
  assert.equal(h.tabs.has("A"), false);
});

test("#2 A@2 -> late initial empty list@0 keeps A alive", () => {
  const ledger = createBrowserRevLedger();
  assert.equal(acceptBrowserEvent(ledger, "A", 2), true);
  const snap = acceptBrowserSnapshot(ledger, 0, []);
  assert.ok(snap);
  assert.equal(snap.canClose("A"), false);
  assert.equal(ledger.lastRevByTab.get("A"), 2);
});

test("#3 disconnect -> old request resolves late stays disconnected", async () => {
  const h = makeHarness("A");
  let resolveOld!: (v: BrowserState) => void;
  h.setCommand(() => new Promise<BrowserState>((r) => { resolveOld = r; }));

  const pending = h.ctrl.refreshTab({ id: "A", url: "https://example.com/A" }, "t1");
  h.ctrl.onDisconnect();
  assert.equal(h.ctrl.getSnapshot().disconnected, true);

  resolveOld(st("A", 2));
  await pending;

  assert.equal(h.ctrl.getSnapshot().disconnected, true);
  assert.equal(h.ctrl.getSnapshot().banners.A, undefined);
  assert.equal(h.committed.length, 0);
});

test("#4 new connection succeeds -> old request rejects stays connected", async () => {
  const h = makeHarness("A");
  let rejectOld!: (e: Error) => void;
  h.setCommand(() => new Promise<BrowserState>((_, rej) => { rejectOld = rej; }));

  const oldReq = h.ctrl.refreshTab({ id: "A", url: "https://example.com/A" }, "t1");
  h.ctrl.onDisconnect();

  h.setCommand((action) => {
    if (action === "list") return Promise.resolve({ ...st("", 5), tabs: [st("A", 5, { owner: "s1" })] });
    return Promise.resolve(st("A", 5, { owner: "s1" }));
  });
  h.ctrl.onReconnectEvent({ id: "A", url: "https://example.com/A", owner: "s1" }, "t1");
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.ctrl.getSnapshot().disconnected, false);
  assert.equal(h.ctrl.getSnapshot().banners.A?.text, "已恢复连接 · 归属已同步");

  rejectOld(new Error("old network error"));
  await oldReq;

  assert.equal(h.ctrl.getSnapshot().disconnected, false);
  assert.equal(h.tabs.get("A")?.owner, "s1");
});

test("#5 state returning empty tabId never claims ownership synced", async () => {
  const h = makeHarness("A");
  h.ctrl.onDisconnect();
  h.setCommand((action) => {
    if (action === "list") return Promise.resolve({ ...st("", 2), tabs: [] });
    return Promise.resolve(st("", 2));
  });
  h.ctrl.onReconnectEvent({ id: "A", url: "https://example.com/A" }, "t1");
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.ctrl.getSnapshot().banners.A, undefined);
});

test("#6 A@8 -> list@5 containing B keeps A and syncs B", () => {
  const ledger = createBrowserRevLedger();
  assert.equal(acceptBrowserEvent(ledger, "A", 8), true);
  const snap = acceptBrowserSnapshot(ledger, 5, [st("B", 5, { owner: "s1" })]);
  assert.ok(snap);
  assert.equal(snap.canClose("A"), false);
  assert.deepEqual(snap.upsertTabs.map((t) => t.tabId), ["B"]);
  assert.equal(ledger.lastRevByTab.get("A"), 8);
  assert.equal(ledger.lastRevByTab.has("B"), false);
});

test("#7 closed@9 -> list@8 does not resurrect; list@10 reclaims key", () => {
  const ledger = createBrowserRevLedger();
  assert.equal(acceptBrowserEvent(ledger, "A", 9), true);
  const stale = acceptBrowserSnapshot(ledger, 8, [st("A", 8, { owner: "s1" })]);
  assert.ok(stale);
  assert.equal(stale.upsertTabs.length, 0);
  assert.equal(ledger.lastRevByTab.get("A"), 9);

  const newer = acceptBrowserSnapshot(ledger, 10, []);
  assert.ok(newer);
  assert.equal(ledger.lastRevByTab.has("A"), false);
});

test("#8 SSE dropped + keep/pause HTTP reply still updates owner and banner", async () => {
  const h = makeHarness("M");
  h.ctrl.onBrowserState(st("M", 1, { owner: "s1", operator: "agent-a" }));
  assert.equal(h.tabs.get("M")?.owner, "s1");

  h.setCommand((action) => {
    if (action === "pause") return Promise.resolve(st("M", 2, { owner: "s1", paused: true }));
    return Promise.resolve(st("M", 3, { owner: undefined, operator: undefined, paused: true }));
  });
  await h.ctrl.runControl("pause", "M");
  assert.equal(h.tabs.get("M")?.paused, true);
  assert.equal(h.tabs.get("M")?.operator, undefined);

  await h.ctrl.runControl("keep", "M");
  assert.equal(h.tabs.get("M")?.owner, undefined);
  assert.equal(h.ctrl.getSnapshot().banners.M?.text, "已转为你的自有标签页，解除自动回收");
});

test("#9 limit response never clears or overwrites existing owner", async () => {
  const h = makeHarness("M");
  h.ctrl.onBrowserState(st("M", 1, { owner: "s1", operator: "agent-a" }));
  h.setCommand(() =>
    Promise.resolve(st("M", 2, { owner: "s1", limit: [{ tabId: "u1", title: "U1", pinned: false }] })),
  );
  await h.ctrl.runControl("keep", "M");
  assert.equal(h.tabs.get("M")?.owner, "s1");
  assert.equal(h.tabs.get("M")?.operator, "agent-a");
  assert.equal(h.ctrl.getSnapshot().limits.M?.length, 1);

  h.ctrl.cancelKeep("M");
  assert.equal(h.ctrl.getSnapshot().limits.M, undefined);
  assert.equal(h.tabs.get("M")?.owner, "s1");
});

test("reconnect with list 503 and paused state shows real paused state without false sync banner", async () => {
  const h = makeHarness("A");
  h.ctrl.onDisconnect();
  h.setCommand((action) => {
    if (action === "list") return Promise.reject(new Error("503"));
    return Promise.resolve(st("A", 4, { owner: "s1", paused: true }));
  });
  h.ctrl.onReconnectEvent({ id: "A", url: "https://example.com/A", owner: "s1" }, "t1");
  await new Promise((r) => setTimeout(r, 0));

  assert.equal(h.ctrl.getSnapshot().disconnected, false);
  assert.equal(h.tabs.get("A")?.paused, true);
  assert.equal(h.ctrl.getSnapshot().banners.A?.text, "已恢复连接");
});

test("missing or invalid rev is never treated as an authoritative snapshot", () => {
  const ledger = createBrowserRevLedger();
  assert.equal(acceptBrowserEvent(ledger, "A", undefined), false);
  assert.equal(acceptBrowserEvent(ledger, "A", -1), false);
  assert.equal(acceptBrowserSnapshot(ledger, undefined, []), null);
  assert.equal(acceptBrowserSnapshot(ledger, Number.NaN, []), null);
});
