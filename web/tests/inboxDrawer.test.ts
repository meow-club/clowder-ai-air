import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Approval, Topic } from "../src/lib/api.ts";
import {
  buildInboxPendingEntries,
  computeInboxPopoverPosition,
} from "../src/lib/inbox.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: "t-1",
    title: "默认话题",
    status: "idle",
    projects: [],
    createdAt: "2026-12-17T06:00:00Z",
    updatedAt: "2026-12-17T06:00:00Z",
    ...overrides,
  };
}

function makeApproval(overrides: Partial<Approval>): Approval {
  return {
    id: "apr-1",
    topicId: "t-1",
    topicTitle: "默认话题",
    kind: "action",
    actionType: "schedule.create",
    title: "新建定时任务",
    allowNote: true,
    status: "pending",
    execStatus: "none",
    wakePolicy: "on_reject",
    createdAt: "2026-12-17T06:10:00Z",
    updatedAt: "2026-12-17T06:10:00Z",
    ...overrides,
  };
}

test("buildInboxPendingEntries deduplicates needs_reply topics that already have pending approvals", () => {
  const pending = [
    makeApproval({ id: "apr-1", topicId: "t-1", kind: "action", createdAt: "2026-12-17T06:10:00Z" }),
    makeApproval({ id: "apr-2", topicId: "t-2", kind: "decision", createdAt: "2026-12-17T06:15:00Z" }),
  ];
  const topics = [
    makeTopic({ id: "t-1", status: "needs_reply", needsReplyNote: "待审批", updatedAt: "2026-12-17T06:10:00Z" }),
    makeTopic({ id: "t-2", status: "error", statusNote: "额度耗尽", updatedAt: "2026-12-17T06:20:00Z" }),
    makeTopic({ id: "t-3", status: "needs_reply", needsReplyNote: "@了你：请确认密钥", updatedAt: "2026-12-17T06:12:00Z" }),
    makeTopic({ id: "t-4", status: "needs_reply", archived: true, updatedAt: "2026-12-17T06:25:00Z" }),
  ];

  const entries = buildInboxPendingEntries(pending, topics);
  assert.deepEqual(
    entries.map((e) => e.key),
    ["err:t-2", "apr:apr-2", "ping:t-3", "apr:apr-1"],
  );
  assert.equal(entries[0].kind, "error");
  assert.equal(entries[1].kind, "decision");
  assert.equal(entries[2].kind, "ping");
  assert.equal(entries[3].kind, "action");
});

test("computeInboxPopoverPosition anchors beside sidebar button and clamps to viewport", () => {
  const standard = computeInboxPopoverPosition(
    { top: 96, right: 292, bottom: 130, left: 54 },
    { width: 1440, height: 900 },
  );
  assert.equal(standard.left, 302);
  assert.equal(standard.top, 90);
  assert.equal(standard.width, 352);
  assert.equal(standard.maxHeight, 560);

  // Narrow viewport: clamps left & width within 12px horizontal margins.
  const narrow = computeInboxPopoverPosition(
    { top: 96, right: 260, bottom: 130, left: 40 },
    { width: 420, height: 640 },
  );
  assert.equal(narrow.width, 352);
  assert.equal(narrow.left, 420 - 352 - 12);

  // Short viewport / anchor near bottom: pulls top up to preserve usable height.
  const lowAnchor = computeInboxPopoverPosition(
    { top: 520, right: 260, bottom: 554, left: 40 },
    { width: 1280, height: 600 },
  );
  assert.ok(lowAnchor.top <= 600 - 260 - 12);
  assert.ok(lowAnchor.maxHeight >= 260);
  assert.ok(lowAnchor.top + lowAnchor.maxHeight <= 600);

  // Null anchor falls back cleanly.
  const fallback = computeInboxPopoverPosition(null, { width: 1280, height: 800 });
  assert.equal(fallback.left, 296);
  assert.equal(fallback.top, 56);
});

test("InboxDrawer renders as floating portal popover and App closes it on navigation", () => {
  const drawerSrc = fs.readFileSync(path.join(SRC_DIR, "components/InboxDrawer.tsx"), "utf8");
  const drawerCss = fs.readFileSync(path.join(SRC_DIR, "components/InboxDrawer.css"), "utf8");
  const appSrc = fs.readFileSync(path.join(SRC_DIR, "App.tsx"), "utf8");

  assert.doesNotMatch(drawerSrc, /ApprovalWorks|ApprovalPreview|onPreview/);
  assert.match(drawerSrc, /onSelectEntry\(\{[^}]*topicId: entry.topicId/);
  assert.match(drawerSrc, /onSelectEntry\(\{[^}]*topicId: a.topicId/);
  assert.match(drawerSrc, /createPortal\(/, "InboxDrawer must portal to body so it overlays without shrinking chat");
  assert.match(drawerSrc, /pointerdown/, "InboxDrawer must close on outside pointerdown");
  assert.match(drawerSrc, /e\.key === "Escape"/, "InboxDrawer must close on Escape");
  assert.match(drawerCss, /\.inbox-drawer\s*\{[\s\S]*position:\s*fixed;/, ".inbox-drawer must be fixed-positioned popover");

  for (const fnName of [
    "openTopicById",
    "openWorkLibrary",
    "openLibraryView",
    "openUsageView",
    "openDataView",
    "openSchedulesView",
    "returnToChatView",
  ]) {
    const match = appSrc.match(new RegExp(`const ${fnName} = useCallback\\([\\s\\S]*?\\}, \\[`));
    assert.ok(match, `expected ${fnName} in App.tsx`);
    assert.match(match[0], /setInboxOpen\(false\)/, `${fnName} must close inbox popover`);
  }
});

test("inbox entries keep the attached version from the originating decision", () => {
  const payloadJson = JSON.stringify({ workRefs: [{ workId: "wk_1", version: 1 }] });
  const [entry] = buildInboxPendingEntries([makeApproval({ kind: "decision", payloadJson })], []);
  assert.equal(entry.approval?.payloadJson, payloadJson);
});
