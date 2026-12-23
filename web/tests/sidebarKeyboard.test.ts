import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Topic } from "../src/lib/api.ts";
import { setActiveLocale } from "../src/lib/i18n.ts";
import {
  computeAnchorMenuPoint,
  computeVerticalFocusIndex,
  isContextMenuShortcut,
  resolveTopicRowKeyAction,
} from "../src/lib/sidebarKeyboard.ts";
import type { SidebarRowContext } from "../src/components/sidebar/SidebarTopicRows.tsx";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

type LocalizeFn = (zh: string, en: string) => string;
const LOCALIZE: LocalizeFn = (zh) => zh;

function makeRowContext(overrides: Partial<SidebarRowContext> = {}): SidebarRowContext {
  return {
    activeTopicId: null,
    isTopicSelectionAllowed: true,
    manuallyUnreadTopicId: null,
    ctxMenuTopicId: null,
    renamingTopicId: null,
    renameDraft: "",
    renameInputRef: { current: null },
    onRenameDraftChange: () => {},
    onCommitRename: () => {},
    onCancelRename: () => {},
    draggingKey: null,
    draggingZone: null,
    draggingProjectId: null,
    draggingSourceGroup: null,
    dropSlot: null,
    dropTargetGroup: null,
    dragStateRef: { current: null },
    suppressClickRef: { current: false },
    startZonePointerDrag: () => {},
    onReorderTopicsRef: { current: undefined },
    viewPrefs: { groupBy: "none", sortBy: "activity" },
    dragGuard: { filterActive: false, query: "", archivedOnly: false },
    onSelectTopic: () => {},
    onOpenContextMenu: () => {},
    onOpenContextMenuAt: () => {},
    onTogglePin: () => {},
    onToggleParentCollapsed: () => {},
    ...overrides,
  };
}

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: "话题",
    status: "idle",
    statusNote: "",
    lastReadSeq: 0,
    unreadCount: 0,
    leadAgentId: "",
    projects: [],
    preferredAgentIds: [],
    pinned: false,
    sortOrder: 0,
    archived: false,
    createdAt: "2026-12-22T00:00:00Z",
    updatedAt: "2026-12-22T00:00:00Z",
    lastActivityAt: "2026-12-22T00:00:00Z",
    ...overrides,
  };
}

test("computeVerticalFocusIndex handles wrapping menus and bounded topic lists", () => {
  assert.equal(computeVerticalFocusIndex(0, 3, "ArrowDown", true), 1);
  assert.equal(computeVerticalFocusIndex(2, 3, "ArrowDown", true), 0);
  assert.equal(computeVerticalFocusIndex(0, 3, "ArrowUp", true), 2);
  assert.equal(computeVerticalFocusIndex(-1, 3, "ArrowDown", true), 0);
  assert.equal(computeVerticalFocusIndex(-1, 3, "ArrowUp", true), 2);

  assert.equal(computeVerticalFocusIndex(2, 3, "ArrowDown", false), 2);
  assert.equal(computeVerticalFocusIndex(0, 3, "ArrowUp", false), 0);
  assert.equal(computeVerticalFocusIndex(1, 3, "Home", false), 0);
  assert.equal(computeVerticalFocusIndex(1, 3, "End", false), 2);
  assert.equal(computeVerticalFocusIndex(0, 0, "ArrowDown", true), null);
});

test("resolveTopicRowKeyAction covers selection, list navigation, tree expand/collapse, menu trigger, and rename safety", () => {
  assert.equal(
    resolveTopicRowKeyAction({ key: "Enter", isSelfTarget: true, isRenaming: false }),
    "select",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: " ", isSelfTarget: true, isRenaming: false }),
    "select",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "ArrowDown", isSelfTarget: true, isRenaming: false }),
    "next",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "ArrowUp", isSelfTarget: true, isRenaming: false }),
    "prev",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Home", isSelfTarget: true, isRenaming: false }),
    "first",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "End", isSelfTarget: true, isRenaming: false }),
    "last",
  );
  assert.equal(
    resolveTopicRowKeyAction({
      key: "ArrowRight",
      isSelfTarget: true,
      isRenaming: false,
      hasChildren: true,
      collapsed: true,
    }),
    "expand",
  );
  assert.equal(
    resolveTopicRowKeyAction({
      key: "ArrowLeft",
      isSelfTarget: true,
      isRenaming: false,
      hasChildren: true,
      collapsed: false,
    }),
    "collapse",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "F10", shiftKey: true, isSelfTarget: true, isRenaming: false }),
    "context-menu",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "ContextMenu", isSelfTarget: true, isRenaming: false }),
    "context-menu",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Escape", isSelfTarget: false, isRenaming: false }),
    "focus-row",
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Enter", isSelfTarget: false, isRenaming: false }),
    null,
  );
  assert.equal(
    resolveTopicRowKeyAction({ key: "Enter", isSelfTarget: true, isRenaming: true }),
    null,
  );
  assert.equal(isContextMenuShortcut({ key: "F10", shiftKey: false }), false);
  assert.equal(isContextMenuShortcut({ key: "F10", shiftKey: true, ctrlKey: true }), false);
});

test("computeAnchorMenuPoint positions menu cleanly from button or row rect", () => {
  const rect = { left: 20, right: 240, top: 100, bottom: 130, width: 220, height: 30 };
  assert.deepEqual(computeAnchorMenuPoint(rect, "button"), { x: 20, y: 134 });
  assert.deepEqual(computeAnchorMenuPoint(rect, "row"), { x: 163, y: 128 });
});

test("createEmptyDraft leaves projectPaths empty when no projects are registered", () => {
  const scheduleUtils = fs.readFileSync(
    path.join(SRC_DIR, "components/schedules/scheduleUtils.ts"),
    "utf8",
  );
  assert.match(scheduleUtils, /projectPaths:\s*projects\[0\]\?\.path\s*\?\s*\[projects\[0\]\.path\]\s*:\s*\[\]/);
});

test("sidebar topic rows stay visually clean by default while remaining keyboard reachable with >=24px hit targets", () => {
  const sidebarCss = fs.readFileSync(path.join(SRC_DIR, "components/Sidebar.css"), "utf8");
  assert.match(sidebarCss, /\.topic-row-actions\s*\{[^}]*display:\s*none;/);
  assert.match(
    sidebarCss,
    /\.topic-row:not\(\.is-renaming\):is\(:hover,\s*:focus-visible,\s*:has\(:focus-visible\),\s*\.is-ctx-open\)\s+\.topic-row-actions\s*\{[^}]*display:\s*flex;/,
  );
  const actRule = sidebarCss.match(/\.sb-row-act\s*\{([^}]*)\}/);
  assert.ok(actRule, "Sidebar.css must define .sb-row-act");
  const w = Number(actRule[1].match(/width:\s*(\d+)px/)?.[1] ?? 0);
  const h = Number(actRule[1].match(/height:\s*(\d+)px/)?.[1] ?? 0);
  assert.ok(w >= 24 && h >= 24, `.sb-row-act hit target must be >= 24x24, got ${w}x${h}`);

  // Prevent hover/focus vertical layout shift: .topic-row-top must reserve >= .sb-row-act height,
  // and compact row vertical padding + action height must fit within its min-height.
  const topRule = sidebarCss.match(/\.topic-row-top\s*\{([^}]*)\}/);
  assert.ok(topRule, "Sidebar.css must define .topic-row-top");
  const topMinH = Number(topRule[1].match(/min-height:\s*(\d+)px/)?.[1] ?? 0);
  assert.ok(
    topMinH >= h,
    `.topic-row-top min-height (${topMinH}px) must be >= .sb-row-act height (${h}px) to prevent hover height jump`,
  );

  const compactRule = sidebarCss.match(/\.topic-row\.is-compact\s*\{([^}]*)\}/);
  assert.ok(compactRule, "Sidebar.css must define .topic-row.is-compact");
  const compactMinH = Number(compactRule[1].match(/min-height:\s*(\d+)px/)?.[1] ?? 0);
  const compactPad = compactRule[1].match(/padding:\s*(\d+)px(?:\s+\d+px)?(?:\s+(\d+)px)?/);
  assert.ok(compactPad, ".topic-row.is-compact must declare explicit vertical padding");
  const padTop = Number(compactPad[1]);
  const padBottom = Number(compactPad[2] ?? compactPad[1]);
  assert.ok(
    padTop + padBottom + h <= compactMinH,
    `.topic-row.is-compact padding (${padTop}+${padBottom}px) + .sb-row-act (${h}px) must fit in min-height (${compactMinH}px)`,
  );

  const topicRowsTsx = fs.readFileSync(path.join(SRC_DIR, "components/sidebar/SidebarTopicRows.tsx"), "utf8");
  const unitsListTsx = fs.readFileSync(path.join(SRC_DIR, "components/sidebar/SidebarUnitsList.tsx"), "utf8");
  assert.match(topicRowsTsx, /tabIndex=\{isRenaming \? -1 : 0\}/);
  assert.match(topicRowsTsx, /handleTopicRowKeyDown/);
  assert.match(unitsListTsx, /tabIndex=\{isRenaming \? -1 : 0\}/);
  assert.match(unitsListTsx, /handleTopicRowKeyDown/);

});

test("CompactTopicRowActions renders exactly pin and more-actions buttons with real aria state", async () => {
  setActiveLocale("zh-CN");
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { CompactTopicRowActions } = await vite.ssrLoadModule(
      "/src/components/sidebar/SidebarTopicRows.tsx",
    );
    const topic = makeTopic({ id: "t-actions" });
    const render = (pinned: boolean, ctxMenuTopicId: string | null) =>
      renderToStaticMarkup(
        createElement(CompactTopicRowActions, {
          topic: { ...topic, pinned },
          ctx: makeRowContext({ ctxMenuTopicId }),
          L: LOCALIZE,
        }),
      );

    const idle = render(false, null);
    assert.equal((idle.match(/<button\b/g) ?? []).length, 2, `expected exactly 2 action buttons, got: ${idle}`);
    assert.match(idle, /aria-label="置顶"[^>]*aria-pressed="false"/);
    assert.match(idle, /aria-label="更多操作"[^>]*aria-haspopup="menu"[^>]*aria-expanded="false"/);

    const pinned = render(true, "t-actions");
    assert.equal((pinned.match(/<button\b/g) ?? []).length, 2);
    assert.match(pinned, /aria-label="取消置顶"[^>]*aria-pressed="true"/);
    assert.match(pinned, /aria-label="更多操作"[^>]*aria-haspopup="menu"[^>]*aria-expanded="true"/);
    assert.match(pinned, /sb-row-act is-active/);

    const openOther = render(false, "t-other");
    assert.match(openOther, /aria-label="更多操作"[^>]*aria-expanded="false"/);
  } finally {
    await vite.close();
  }
});

test("TopicContextMenu allows permanent deletion for active topics with confirmation, workspace-safe notice, companion guard, and keyboard loop", () => {
  const ctxTsx = fs.readFileSync(path.join(SRC_DIR, "ui/TopicContextMenu.tsx"), "utf8");
  assert.match(ctxTsx, /L\("在此下新建子话题", "New subtopic"\)/);
  assert.match(ctxTsx, /L\("归档话题", "Archive topic"\)/);
  assert.doesNotMatch(
    ctxTsx,
    /topic\.archived\s*&&\s*onDeleteTopic/,
    "permanent delete must no longer be restricted to archived topics",
  );
  assert.match(
    ctxTsx,
    /!isCompanionDailyTopic\(topic\)\s*&&\s*onDeleteTopic/,
    "companion daily topic must remain protected from permanent delete",
  );
  assert.match(ctxTsx, /不会删除本地工作区文件/);
  assert.match(ctxTsx, /handleMenuKeyDown/);
  assert.match(ctxTsx, /handleSubMenuKeyDown/);
  assert.match(ctxTsx, /ArrowRight/);
  assert.match(ctxTsx, /ArrowLeft/);
});
