import assert from "node:assert/strict";
import test from "node:test";
import { acceptBrowserRev, partitionHostSnapshot, type BrowserState } from "../src/lib/desktopBrowserBridge.ts";

function tab(tabId: string, owner?: string, rev = 1, title = tabId): BrowserState {
  return {
    tabId,
    owner,
    rev,
    title,
    url: `https://example.com/${tabId}`,
    navigationId: 1,
    loading: false,
    canBack: false,
    canForward: false,
  };
}

test("unrelated tab updates never drop the host list reconciliation snapshot", () => {
  const lastRevByTab = new Map<string, number>();
  // An unrelated user tab received a newer event while `list` (rev=5) was in flight.
  assert.equal(acceptBrowserRev(lastRevByTab, "user-other", 6), true);

  const hostTabs = [tab("agent-2", "s1", 5, "New managed tab")];
  const { upsertTabs, aliveManaged, isFresh } = partitionHostSnapshot(hostTabs, 5, lastRevByTab);

  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-2"]);
  assert.equal(aliveManaged.has("agent-2"), true);
  assert.equal(aliveManaged.has("agent-1"), false);
  // Stale managed tab `agent-1` has no newer rev, so it is eligible for removal.
  assert.equal(isFresh("agent-1"), true);
  // Unrelated user tab at rev 6 is skipped from rev 5 snapshot overwrite.
  assert.equal(isFresh("user-other"), false);
});

test("late list snapshot never resurrects closed tabs or overwrites newer state", () => {
  const lastRevByTab = new Map<string, number>();
  // `agent-closed` received `browser_closed` at rev=4; `agent-new` received `browser_state` at rev=5.
  assert.equal(acceptBrowserRev(lastRevByTab, "agent-closed", 4), true);
  assert.equal(acceptBrowserRev(lastRevByTab, "agent-new", 5), true);

  const hostTabs = [tab("agent-closed", "s1", 2), tab("agent-keep", "s1", 3)];
  const { upsertTabs, aliveManaged, isFresh } = partitionHostSnapshot(hostTabs, 3, lastRevByTab);

  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-keep"]);
  assert.equal(isFresh("agent-closed"), false);
  assert.equal(isFresh("agent-new"), false);
  assert.equal(aliveManaged.has("agent-keep"), true);
  assert.equal(lastRevByTab.get("agent-keep"), 3);
});

test("acceptBrowserRev drops older command responses and accepts equal or newer rev", () => {
  const lastRevByTab = new Map<string, number>();
  assert.equal(acceptBrowserRev(lastRevByTab, "tab-1", 10), true);
  // Older response arriving late must be ignored.
  assert.equal(acceptBrowserRev(lastRevByTab, "tab-1", 9), false);
  assert.equal(lastRevByTab.get("tab-1"), 10);
  // Same rev is idempotent; newer rev advances cursor.
  assert.equal(acceptBrowserRev(lastRevByTab, "tab-1", 10), true);
  assert.equal(acceptBrowserRev(lastRevByTab, "tab-1", 11), true);
  assert.equal(lastRevByTab.get("tab-1"), 11);
  // Missing rev (e.g. legacy mock) still passes without poisoning the cursor.
  assert.equal(acceptBrowserRev(lastRevByTab, "tab-1", undefined), true);
  assert.equal(lastRevByTab.get("tab-1"), 11);
});

test("empty list snapshot cleans untouched stale managed tabs but spares newer tabs", () => {
  const lastRevByTab = new Map<string, number>([
    ["agent-stale", 2],
    ["agent-newer", 8],
  ]);
  const { upsertTabs, aliveManaged, isFresh } = partitionHostSnapshot([], 5, lastRevByTab);
  assert.deepEqual(upsertTabs, []);
  assert.equal(aliveManaged.size, 0);
  assert.equal(isFresh("agent-stale"), true);
  assert.equal(isFresh("agent-newer"), false);
});
