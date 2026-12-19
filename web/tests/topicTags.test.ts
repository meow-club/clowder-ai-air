import assert from "node:assert/strict";
import test from "node:test";
import type { Topic } from "../src/lib/api.ts";
import {
  buildSidebarTreeRows,
  computeTopicRelations,
  normalizeTagPath,
} from "../src/lib/topicTags.ts";

function makeTopic(partial: Partial<Topic> & { id: string; title: string }): Topic {
  return {
    status: "idle",
    statusNote: "",
    lastReadSeq: 0,
    unreadCount: 0,
    leadAgentId: "",
    projects: [],
    tags: [],
    preferredAgentIds: [],
    pinned: false,
    archived: false,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...partial,
  };
}

test("normalizeTagPath cleans multi-level flomo tag paths", () => {
  assert.equal(normalizeTagPath("#账号重构 / 后端 / win路径/"), "账号重构/后端/win路径");
  assert.equal(normalizeTagPath("a\\b\\\\c"), "a/b/c");
  assert.equal(normalizeTagPath("  ### / "), "");
});

test("buildSidebarTreeRows auto-merges single direct topic and keeps virtual/multi-sibling groups", () => {
  const root = makeTopic({ id: "t1", title: "重构账号系统", tags: ["账号重构"] });
  const be = makeTopic({ id: "t2", title: "后端保险库", status: "working", tags: ["账号重构/后端"] });
  const dual = makeTopic({
    id: "t3",
    title: "Windows 路径排查",
    status: "needs_reply",
    unreadCount: 2,
    tags: ["账号重构/后端/win路径", "Windows治理/路径"],
  });
  const winRoot = makeTopic({ id: "t4", title: "Windows 跨端治理", tags: ["Windows治理"] });
  const relA = makeTopic({ id: "t5", title: "v0.9 发版说明", tags: ["v0.9"] });
  const relB = makeTopic({ id: "t6", title: "v0.9 交叉编译", tags: ["v0.9"] });
  const solo = makeTopic({ id: "t7", title: "独立话题", tags: [] });

  const built = buildSidebarTreeRows([root, be, dual, winRoot, relA, relB, solo], {});
  assert.equal(built.hasTaggedTopics, true);
  assert.deepEqual(
    built.untaggedTopics.map((t) => t.id),
    ["t7"],
  );

  // Root topic absorbs 账号重构 tag shell cleanly (no extra group row).
  assert.equal(built.rows[0].kind, "topic");
  assert.equal(built.rows[0].topic?.id, "t1");
  assert.equal(built.rows[0].hasChildren, true);
  assert.equal(built.rows[0].descendantWorking, true);
  assert.equal(built.rows[0].descendantUrgent, true);

  // Dual topic appears under both branches.
  const dualRows = built.rows.filter((r) => r.topic?.id === "t3");
  assert.equal(dualRows.length, 2);

  // Multi-sibling tag "v0.9" renders a quiet group row followed by its two topics.
  const v09Group = built.rows.find((r) => r.kind === "group" && r.tagPath === "v0.9");
  assert.ok(v09Group);
  assert.equal(v09Group.descendantCount, 2);
});

test("buildSidebarTreeRows caps visual depth at level 3 for deep nesting", () => {
  const deep = makeTopic({ id: "td", title: "深层验证", tags: ["a/b/c/d/e/f"] });
  const built = buildSidebarTreeRows([deep], {});
  const topicRow = built.rows.find((r) => r.topic?.id === "td");
  assert.equal(topicRow?.depth, 5);
  assert.equal(topicRow?.visualDepth, 3);
});

test("buildSidebarTreeRows unifies pinned zone and floats unpinned branches & untagged topics by latest activity", () => {
  const pinnedTagged = makeTopic({
    id: "p-tag",
    title: "无睡眠流式神经记忆",
    tags: ["stream-lm"],
    pinned: true,
    sortOrder: 1,
    lastActivityAt: "2026-12-10T00:00:00Z",
  });
  const pinnedUntagged1 = makeTopic({
    id: "p-u1",
    title: "增强猫猫对猫咖环境与CLI的感知",
    pinned: true,
    sortOrder: 2,
    lastActivityAt: "2026-12-11T00:00:00Z",
  });
  const pinnedUntagged2 = makeTopic({
    id: "p-u2",
    title: "科研实验总览器设计讨论",
    pinned: true,
    sortOrder: 3,
    lastActivityAt: "2026-12-12T00:00:00Z",
  });
  const unpinnedTaggedParent = makeTopic({
    id: "u-tag-root",
    title: "队列细粒度控制方案设计",
    tags: ["队列"],
    pinned: false,
    lastActivityAt: "2026-12-13T00:00:00Z",
  });
  const unpinnedTaggedChild = makeTopic({
    id: "u-tag-child",
    title: "队列子话题",
    tags: ["队列/实现"],
    pinned: false,
    lastActivityAt: "2026-12-14T00:00:00Z",
  });
  const hotUntagged = makeTopic({
    id: "u-hot",
    title: "排查 Issue #2 风格切换静默失败",
    pinned: false,
    lastActivityAt: "2026-12-17T00:00:00Z",
  });
  const oldUntagged = makeTopic({
    id: "u-old",
    title: "旧普通话题",
    pinned: false,
    lastActivityAt: "2026-12-09T00:00:00Z",
  });

  const built = buildSidebarTreeRows(
    [
      pinnedTagged,
      pinnedUntagged1,
      pinnedUntagged2,
      unpinnedTaggedParent,
      unpinnedTaggedChild,
      hotUntagged,
      oldUntagged,
    ],
    { "队列": true },
  );

  // All pinned units (tagged & untagged) must appear first in sortOrder ASC;
  // then unpinned topics & tag branches interleave strictly by latest activity DESC.
  assert.deepEqual(
    built.units.map((u) => u.key),
    [
      "branch:stream-lm",
      "topic::p-u1",
      "topic::p-u2",
      "topic::u-hot",
      "branch:队列",
      "topic::u-old",
    ],
  );

  // When a nested child subtopic inside the unpinned tag branch gets newer activity,
  // the entire branch floats above hotUntagged (still below all pinned units).
  const activeChild = { ...unpinnedTaggedChild, lastActivityAt: "2026-12-18T00:00:00Z" };
  const builtAfterChildActivity = buildSidebarTreeRows(
    [
      pinnedTagged,
      pinnedUntagged1,
      pinnedUntagged2,
      unpinnedTaggedParent,
      activeChild,
      hotUntagged,
      oldUntagged,
    ],
    { "队列": true },
  );
  assert.deepEqual(
    builtAfterChildActivity.units.map((u) => u.key),
    [
      "branch:stream-lm",
      "topic::p-u1",
      "topic::p-u2",
      "branch:队列",
      "topic::u-hot",
      "topic::u-old",
    ],
  );
});

test("computeTopicRelations resolves parent/child/sibling across multiple mounted tags", () => {
  const root = makeTopic({ id: "t1", title: "账号重构", tags: ["账号重构"] });
  const be = makeTopic({ id: "t2", title: "后端", tags: ["账号重构/后端"] });
  const fe = makeTopic({ id: "t3", title: "前端", tags: ["账号重构/前端"] });
  const win = makeTopic({ id: "t4", title: "Windows治理", tags: ["Windows治理"] });
  const dual = makeTopic({
    id: "t5",
    title: "路径排查",
    tags: ["账号重构/后端/win", "Windows治理/路径"],
  });

  const rels = computeTopicRelations(dual, [root, be, fe, win, dual]);
  const roleMap = Object.fromEntries(rels.map((r) => [r.topic.id, r.role]));
  assert.equal(roleMap.t1, "parent");
  assert.equal(roleMap.t2, "parent");
  assert.equal(roleMap.t4, "parent");
});

test("buildSidebarTreeRows marks descendantActive only when a nested descendant is active", () => {
  const root = makeTopic({ id: "t-root", title: "主线", tags: ["主线"] });
  const child = makeTopic({ id: "t-child", title: "子线", tags: ["主线/子线"] });
  const g1 = makeTopic({ id: "t-g1", title: "分组项1", tags: ["合集"] });
  const g2 = makeTopic({ id: "t-g2", title: "分组项2", tags: ["合集"] });

  const childActive = buildSidebarTreeRows(
    [root, child, g1, g2],
    { "主线": true, "合集": true },
    "t-child",
  );
  const rootRow = childActive.rows.find((r) => r.topic?.id === "t-root");
  const groupRow = childActive.rows.find((r) => r.kind === "group" && r.tagPath === "合集");
  assert.equal(rootRow?.descendantActive, true);
  assert.equal(groupRow?.descendantActive, false);

  // When the merged parent topic itself is active, descendantActive stays false (avoid double badge).
  const rootActive = buildSidebarTreeRows(
    [root, child, g1, g2],
    { "主线": true, "合集": true },
    "t-root",
  );
  const rootRowSelf = rootActive.rows.find((r) => r.topic?.id === "t-root");
  assert.equal(rootRowSelf?.descendantActive, false);

  // When a topic inside a collapsed virtual/multi-sibling group is active, the group marks descendantActive.
  const groupActive = buildSidebarTreeRows(
    [root, child, g1, g2],
    { "主线": true, "合集": true },
    "t-g2",
  );
  const groupRowActive = groupActive.rows.find((r) => r.kind === "group" && r.tagPath === "合集");
  assert.equal(groupRowActive?.descendantActive, true);
});
