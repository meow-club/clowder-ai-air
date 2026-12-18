import assert from "node:assert/strict";
import test from "node:test";
import {
  EMPTY_TOPIC_WORKBENCH,
  WORKBENCH_STORAGE_KEY,
  WORKBENCH_STORAGE_VERSION,
  closeTab,
  isTabPinned,
  makeWorkCenterTab,
  sanitizeTopicWorkbench,
  readTopicWorkbench,
  readWorkbenchStore,
  removeTopicWorkbench,
  sceneWidthFromRatio,
  sceneWidthRatioFromWidth,
  selectTab,
  setSceneOpen,
  setSceneWidthRatio,
  toggleTabPinned,
  upsertTab,
  writeTopicWorkbench,
  type TopicWorkbench,
  type WorkbenchStorage,
  type WorkbenchTab,
} from "../src/lib/workbenchTabs.ts";

function makeMemoryStorage(initial: Record<string, string> = {}): WorkbenchStorage & {
  data: Map<string, string>;
} {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    data,
    getItem(key) {
      return data.get(key) ?? null;
    },
    setItem(key, value) {
      data.set(key, value);
    },
    removeItem(key) {
      data.delete(key);
    },
  };
}

function fileTab(id: string, title = id, pinned = false): WorkbenchTab {
  return {
    id,
    kind: "file",
    title,
    fileRef: `/repo/${title}`,
    canonicalPath: `/repo/${title}`,
    ...(pinned ? { pinned: true } : {}),
  };
}

function diffTab(id: string, title = "App.tsx"): WorkbenchTab {
  return {
    id,
    kind: "diff",
    title,
    repoPath: "/repo",
    repoName: "repo",
    relPath: `src/${title}`,
    status: "M",
  };
}

function stateWith(tabs: WorkbenchTab[], activeTabId = "chat"): TopicWorkbench {
  return { tabs, activeTabId, sceneOpen: false };
}

test("workbench tabs persist metadata per topic with versioned storage and no cross-topic clobber", () => {
  const mem = makeMemoryStorage();
  const topicA: TopicWorkbench = {
    tabs: [fileTab("file:/repo/a.ts", "a.ts", true), diffTab("diff:/repo::src/App.tsx")],
    activeTabId: "diff:/repo::src/App.tsx",
    sceneOpen: true,
    sceneWidthRatio: 0.25,
  };
  const topicB: TopicWorkbench = {
    tabs: [fileTab("file:/repo/b.ts", "b.ts")],
    activeTabId: "file:/repo/b.ts",
    sceneOpen: false,
  };

  writeTopicWorkbench("topic-a", topicA, mem);
  writeTopicWorkbench("topic-b", topicB, mem);
  assert.deepEqual(readTopicWorkbench("topic-a", mem), topicA);
  assert.deepEqual(readTopicWorkbench("topic-b", mem), topicB);
  assert.equal(readTopicWorkbench("topic-c", mem), EMPTY_TOPIC_WORKBENCH);

  const payload = JSON.parse(mem.data.get(WORKBENCH_STORAGE_KEY) ?? "{}") as {
    version: number;
    topics: Record<string, TopicWorkbench>;
  };
  assert.equal(payload.version, WORKBENCH_STORAGE_VERSION);
  assert.deepEqual(Object.keys(payload.topics).sort(), ["topic-a", "topic-b"]);

  // Another tab writing topic-b directly to storage must survive a topic-a write.
  const nextB: TopicWorkbench = {
    tabs: [fileTab("file:/repo/b2.ts", "b2.ts", true)],
    activeTabId: "chat",
    sceneOpen: true,
  };
  payload.topics["topic-b"] = nextB;
  mem.data.set(WORKBENCH_STORAGE_KEY, JSON.stringify(payload));
  writeTopicWorkbench("topic-a", { ...topicA, sceneOpen: false }, mem);
  assert.deepEqual(readTopicWorkbench("topic-b", mem), nextB);

  // First write on an empty store only creates the acting topic and never fabricates others.
  const fresh = makeMemoryStorage();
  writeTopicWorkbench("topic-x", stateWith([fileTab("file:/repo/x.ts", "x.ts")], "chat"), fresh);
  const freshStore = readWorkbenchStore(fresh);
  assert.deepEqual(Object.keys(freshStore), ["topic-x"]);
});

test("workbench tabs sanitize corrupt/unsupported data, drop non-metadata fields, and fall back safely", () => {
  const corrupt = makeMemoryStorage({ [WORKBENCH_STORAGE_KEY]: "{not-json" });
  assert.deepEqual(readWorkbenchStore(corrupt), {});
  assert.equal(readTopicWorkbench("topic-a", corrupt), EMPTY_TOPIC_WORKBENCH);

  const wrongVersion = makeMemoryStorage({
    [WORKBENCH_STORAGE_KEY]: JSON.stringify({ version: 99, topics: { "topic-a": { tabs: [] } } }),
  });
  assert.deepEqual(readWorkbenchStore(wrongVersion), {});

  const malformed = makeMemoryStorage({
    [WORKBENCH_STORAGE_KEY]: JSON.stringify({
      version: WORKBENCH_STORAGE_VERSION,
      topics: {
        "topic-a": "not-an-object",
        "topic-b": {
          tabs: [
            null,
            { id: "", kind: "file", title: "bad" },
            { id: "file:/repo/a.ts", kind: "file", title: "a.ts", fileRef: "/repo/a.ts", content: "SECRET" },
            { id: "file:/repo/a.ts", kind: "file", title: "dup", fileRef: "/repo/dup.ts" },
            { id: "diff:/repo::x", kind: "diff", title: "x", repoPath: "/repo", repoName: "repo", relPath: "x", status: "M" },
            { id: "diff:/repo::bad", kind: "diff", title: "bad", repoPath: "/repo" },
          ],
          activeTabId: "missing-tab",
          sceneOpen: "yes",
          sceneWidthRatio: 7,
        },
      },
    }),
  });
  const store = readWorkbenchStore(malformed);
  assert.deepEqual(Object.keys(store), ["topic-b"]);
  const topicB = store["topic-b"];
  assert.equal(topicB.tabs.length, 2);
  assert.equal(topicB.tabs[0].id, "file:/repo/a.ts");
  assert.equal(topicB.activeTabId, "chat");
  assert.equal(topicB.sceneOpen, false);
  assert.equal(topicB.sceneWidthRatio, undefined);
  assert.equal("content" in topicB.tabs[0], false);

  // Writing only keeps known metadata fields and preserves a valid active tab id.
  writeTopicWorkbench(
    "topic-w",
    {
      tabs: [{ ...fileTab("file:/repo/w.ts", "w.ts"), content: "SECRET" } as WorkbenchTab],
      activeTabId: "file:/repo/w.ts",
      sceneOpen: true,
      sceneWidthRatio: 0.3,
    },
    malformed,
  );
  const rawStored = malformed.data.get(WORKBENCH_STORAGE_KEY) ?? "";
  assert.equal(rawStored.includes("SECRET"), false);
  assert.equal(readTopicWorkbench("topic-w", malformed).activeTabId, "file:/repo/w.ts");

  // Throwing storage never throws.
  const broken: WorkbenchStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("quota");
    },
  };
  assert.deepEqual(readWorkbenchStore(broken), {});
  assert.doesNotThrow(() => writeTopicWorkbench("topic-x", EMPTY_TOPIC_WORKBENCH, broken));
  assert.doesNotThrow(() => removeTopicWorkbench("topic-x", broken));

  // Removing one topic leaves the others untouched and removes the key when empty.
  const prune = makeMemoryStorage();
  writeTopicWorkbench("topic-a", stateWith([fileTab("file:/repo/a.ts", "a.ts")]), prune);
  writeTopicWorkbench("topic-b", stateWith([fileTab("file:/repo/b.ts", "b.ts")]), prune);
  removeTopicWorkbench("topic-a", prune);
  assert.deepEqual(readWorkbenchStore(prune), {
    "topic-b": stateWith([fileTab("file:/repo/b.ts", "b.ts")]),
  });
  removeTopicWorkbench("topic-b", prune);
  assert.equal(prune.data.has(WORKBENCH_STORAGE_KEY), false);
});

test("pinned tabs resist overwrite and close until unpinned", () => {
  const pinned = fileTab("file:/repo/a.ts", "a.ts", true);
  let state = stateWith([pinned], "file:/repo/a.ts");

  // Reopening/upserting the same id must not overwrite the pinned metadata.
  const rewritten = fileTab("file:/repo/a.ts", "renamed.ts");
  const afterUpsert = upsertTab(state, rewritten);
  assert.equal(afterUpsert.tabs[0].title, "a.ts");
  assert.equal(isTabPinned(afterUpsert.tabs[0]), true);
  assert.equal(afterUpsert.activeTabId, "file:/repo/a.ts");

  // Close is ignored for pinned tabs (including middle-click path).
  assert.equal(closeTab(state, "file:/repo/a.ts"), state);

  // Unpinned new tab appends and becomes active; closing it falls back sensibly.
  state = upsertTab(state, diffTab("diff:/repo::src/App.tsx"));
  assert.equal(state.tabs.length, 2);
  assert.equal(state.activeTabId, "diff:/repo::src/App.tsx");
  const afterClose = closeTab(state, "diff:/repo::src/App.tsx");
  assert.equal(afterClose.tabs.length, 1);
  assert.equal(afterClose.activeTabId, "file:/repo/a.ts");

  // Unpinning restores close and allows metadata overwrite.
  const unpinned = toggleTabPinned(afterUpsert, "file:/repo/a.ts");
  assert.equal(isTabPinned(unpinned.tabs[0]), false);
  assert.equal("pinned" in unpinned.tabs[0], false);
  const closed = closeTab(unpinned, "file:/repo/a.ts");
  assert.deepEqual(closed.tabs, []);
  assert.equal(closed.activeTabId, "chat");

  // Pinning toggles back on and chat selection is always allowed.
  const pinnedAgain = toggleTabPinned(closed, "file:/repo/a.ts");
  assert.equal(pinnedAgain, closed);
  assert.equal(selectTab(afterUpsert, "chat").activeTabId, "chat");
  assert.equal(selectTab(afterUpsert, "unknown-tab"), afterUpsert);
  assert.equal(selectTab(stateWith([fileTab("file:/repo/b.ts", "b.ts")], "file:/repo/b.ts"), "chat").activeTabId, "chat");
});

test("scene open state and width ratio persist per topic and recover after viewport changes", () => {
  let state = stateWith([fileTab("file:/repo/a.ts", "a.ts")]);
  state = setSceneOpen(state, true);
  assert.equal(state.sceneOpen, true);
  assert.equal(setSceneOpen(state, true), state);

  const ratio = sceneWidthRatioFromWidth(400, 1600);
  assert.equal(ratio, 0.25);
  state = setSceneWidthRatio(state, ratio);
  assert.equal(state.sceneWidthRatio, 0.25);
  assert.equal(setSceneWidthRatio(state, Number.NaN), state);
  assert.equal(setSceneWidthRatio(state, 0), state);
  assert.equal(setSceneWidthRatio(state, 1.5), state);

  const mem = makeMemoryStorage();
  writeTopicWorkbench("topic-a", state, mem);
  const restoredA = readTopicWorkbench("topic-a", mem);
  assert.equal(restoredA.sceneOpen, true);
  assert.equal(restoredA.sceneWidthRatio, 0.25);
  assert.equal(readTopicWorkbench("topic-b", mem).sceneOpen, false);

  // Resizing the window scales the saved ratio then applies the existing clamp.
  assert.equal(sceneWidthFromRatio(0.25, 1600, 640), 400);
  assert.equal(sceneWidthFromRatio(0.25, 1280, 500), 320);
  assert.equal(sceneWidthFromRatio(0.25, 800, 640), 240); // minWidth clamp
  assert.equal(sceneWidthFromRatio(0.9, 1600, 404), 404); // effective max clamp
  assert.equal(sceneWidthFromRatio(Number.NaN, 1600, 640), 340);
  assert.equal(sceneWidthFromRatio(2, 1600, 640), 340);

  // Width helpers clamp invalid widths and ratio input.
  assert.equal(sceneWidthRatioFromWidth(Number.NaN, 1600), 340 / 1600);
  assert.equal(sceneWidthRatioFromWidth(20, 1600), 240 / 1600);
});

const board = { id: "wk_board", kind: "html", slug: "board", title: "看板", latestVersion: 2 } as const;

test("work previews keep chat visible, pin across versions and restore only within the topic", () => {
  const storage = makeMemoryStorage();
  const work = makeWorkCenterTab(board, 1);
  let state = upsertTab(stateWith([fileTab("a")], "a"), work);
  assert.equal(state.activeTabId, "chat");
  assert.equal(state.sceneOpen, true);
  assert.equal(state.activePreviewId, work.id);
  state = toggleTabPinned(state, work.id);
  state = upsertTab(state, makeWorkCenterTab(board));
  assert.equal(state.tabs.length, 2);
  assert.deepEqual(state.tabs[1], { ...work, version: 2, pinned: true });
  assert.equal(closeTab(state, work.id), state);
  writeTopicWorkbench("a", state, storage);
  assert.deepEqual(readTopicWorkbench("a", storage), state);
  assert.deepEqual(readTopicWorkbench("b", storage), EMPTY_TOPIC_WORKBENCH);
});

test("closing a tab picks a neighbour from the same pane", () => {
  const one = makeWorkCenterTab(board);
  const two = makeWorkCenterTab({ ...board, id: "wk_other" });
  let state = upsertTab(upsertTab(upsertTab(EMPTY_TOPIC_WORKBENCH, one), diffTab("diff")), two);
  state = closeTab(state, two.id);
  assert.equal(state.activePreviewId, one.id);
  state = closeTab(selectTab(state, "diff"), "diff");
  assert.equal(state.activeTabId, "chat");
  assert.equal(state.activePreviewId, one.id);
  state = closeTab(state, one.id);
  assert.equal(state.activePreviewId, undefined);
  assert.equal(state.sceneOpen, true);
});

test("restore rejects invalid versions, misrouted tabs and transient HTML", () => {
  const tab = makeWorkCenterTab(board);
  for (const version of [0, -1, 1.5, "1", null]) {
    const state = sanitizeTopicWorkbench({ tabs: [{ ...tab, version }], activePreviewId: tab.id });
    assert.equal(state.tabs.length, 0);
    assert.equal(state.activePreviewId, undefined);
  }
  const storage = makeMemoryStorage();
  const state = upsertTab(stateWith([tab], tab.id), {
    kind: "visual", title: "临时预览", id: "visual:a", html: "<p>private</p>",
  });
  writeTopicWorkbench("a", state, storage);
  assert.doesNotMatch(storage.data.get(WORKBENCH_STORAGE_KEY)!, /private/);
  const restored = readTopicWorkbench("a", storage);
  assert.deepEqual(restored.tabs, [tab]);
  assert.equal(restored.activePreviewId, undefined);
  assert.equal(sanitizeTopicWorkbench({ tabs: [tab], activeTabId: tab.id }).activeTabId, "chat");
  assert.equal(sceneWidthFromRatio(sceneWidthRatioFromWidth(980, 1600), 1600, 1000), 980);
});

test("opening a work by id keeps chat visible until metadata can be saved", () => {
  const pending = makeWorkCenterTab(board.id);
  const loading = upsertTab(EMPTY_TOPIC_WORKBENCH, pending);
  assert.equal(loading.sceneOpen, true);
  assert.equal(loading.activeTabId, "chat");
  assert.equal(loading.activePreviewId, pending.id);
  assert.equal(pending.version, undefined);
  assert.deepEqual(sanitizeTopicWorkbench(loading).tabs, []);
  const resolved = upsertTab(toggleTabPinned(loading, pending.id), makeWorkCenterTab(board));
  assert.deepEqual(sanitizeTopicWorkbench(resolved).tabs, [{ ...makeWorkCenterTab(board), pinned: true }]);
  assert.equal(resolved.activePreviewId, pending.id);
});
