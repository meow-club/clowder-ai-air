import assert from "node:assert/strict";
import test from "node:test";
import { partitionReconcileSnapshot, type BrowserState } from "../src/lib/desktopBrowserBridge.ts";

function tab(tabId: string, owner?: string, title = tabId): BrowserState {
  return {
    tabId,
    owner,
    title,
    url: `https://example.com/${tabId}`,
    navigationId: 1,
    loading: false,
    canBack: false,
    canForward: false,
  };
}

test("unrelated tab updates never drop the host list reconciliation snapshot", () => {
  const tabEventSeq = new Map<string, number>();
  const startEventSeq = 0;

  // During in-flight `list`, an unrelated user tab updates its title.
  tabEventSeq.set("user-other", 1);

  const hostTabs = [tab("agent-2", "s1", "New managed tab")];
  const { upsertTabs, aliveManaged, isFresh } = partitionReconcileSnapshot(hostTabs, tabEventSeq, startEventSeq);

  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-2"]);
  assert.equal(aliveManaged.has("agent-2"), true);
  assert.equal(aliveManaged.has("agent-1"), false);
  // Stale managed tab `agent-1` was not touched during `list`, so it is eligible for removal.
  assert.equal(isFresh("agent-1"), true);
  // Unrelated user tab is marked dirty and skipped from snapshot overwrite.
  assert.equal(isFresh("user-other"), false);
});

test("late list snapshot skips tabs closed or created during the request", () => {
  const tabEventSeq = new Map<string, number>();
  const startEventSeq = 3;

  // `agent-closed` received `browser_closed` during the request; `agent-new` received `browser_state`.
  tabEventSeq.set("agent-closed", 4);
  tabEventSeq.set("agent-new", 5);

  const hostTabs = [tab("agent-closed", "s1"), tab("agent-keep", "s1")];
  const { upsertTabs, aliveManaged, isFresh } = partitionReconcileSnapshot(hostTabs, tabEventSeq, startEventSeq);

  assert.deepEqual(upsertTabs.map((t) => t.tabId), ["agent-keep"]);
  assert.equal(isFresh("agent-closed"), false);
  assert.equal(isFresh("agent-new"), false);
  assert.equal(aliveManaged.has("agent-keep"), true);
});

test("empty list snapshot marks untouched stale managed tabs for cleanup", () => {
  const { upsertTabs, aliveManaged, isFresh } = partitionReconcileSnapshot([], new Map(), 0);
  assert.deepEqual(upsertTabs, []);
  assert.equal(aliveManaged.size, 0);
  assert.equal(isFresh("agent-stale"), true);
});
