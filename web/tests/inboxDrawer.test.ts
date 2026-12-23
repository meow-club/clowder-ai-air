import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Approval, Message, Topic } from "../src/lib/api.ts";
import {
  buildInboxPendingEntries,
  computeInboxPopoverPosition,
  countUnreadBadgeTopics,
  resolveTopicAttentionTargets,
  resolveTopicPrimaryAttentionMessageId,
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

test("buildInboxPendingEntries propagates attentionMessageId and attentionAgentId for ping and error entries", () => {
  const topics = [
    makeTopic({
      id: "t-ping",
      status: "needs_reply",
      leadAgentId: "antigravity",
      needsReplyNote: "砚砚 @了你：确认边界",
      attentionMessageId: "msg-ping-42",
      attentionAgentId: "codex",
      updatedAt: "2026-12-22T10:00:00Z",
    }),
    makeTopic({
      id: "t-err",
      status: "error",
      leadAgentId: "antigravity",
      statusNote: "执行失败",
      attentionMessageId: "msg-err-99",
      attentionAgentId: "claude",
      updatedAt: "2026-12-22T10:05:00Z",
    }),
  ];
  const entries = buildInboxPendingEntries([], topics);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].key, "err:t-err");
  assert.equal(entries[0].focusMessageId, "msg-err-99");
  assert.equal(entries[0].agentId, "claude");
  assert.equal(entries[1].key, "ping:t-ping");
  assert.equal(entries[1].focusMessageId, "msg-ping-42");
  assert.equal(entries[1].agentId, "codex");
});

test("resolveTopicAttentionTargets prioritizes newest pending approvals, attentionMessageId, and falls back to timeline messages", () => {
  const tpNeeds = makeTopic({
    id: "t-1",
    status: "needs_reply",
    needsReplyNote: "待拍板",
    attentionMessageId: "msg-ping-1",
  });
  const pending = [
    makeApproval({ id: "a-old", topicId: "t-1", cardMessageId: "msg-card-old", createdAt: "2026-12-22T09:00:00Z" }),
    makeApproval({ id: "a-new", topicId: "t-1", cardMessageId: "msg-card-new", createdAt: "2026-12-22T10:00:00Z" }),
    makeApproval({ id: "a-other", topicId: "t-other", cardMessageId: "msg-card-other", createdAt: "2026-12-22T11:00:00Z" }),
  ];
  assert.deepEqual(resolveTopicAttentionTargets(tpNeeds, pending), [
    "msg-card-new",
    "msg-card-old",
    "msg-ping-1",
  ]);
  assert.equal(resolveTopicPrimaryAttentionMessageId(tpNeeds, pending), "msg-card-new");

  // Error topic prioritizes error attentionMessageId + error messages and ignores unrelated approvals.
  const tpErr = makeTopic({ id: "t-1", status: "error", attentionMessageId: "msg-err-2" });
  const msgs: Message[] = [
    { id: "msg-err-1", topicId: "t-1", seq: 1, channel: "public", senderType: "agent", content: "", status: "error", createdAt: "2026-12-22T08:00:00Z" },
    { id: "msg-dm-err", topicId: "t-1", seq: 2, channel: "dm", senderType: "agent", content: "", status: "error", createdAt: "2026-12-22T08:30:00Z" },
    { id: "msg-err-2", topicId: "t-1", seq: 3, channel: "public", senderType: "agent", content: "", status: "error", createdAt: "2026-12-22T09:00:00Z" },
  ];
  assert.deepEqual(resolveTopicAttentionTargets(tpErr, pending, msgs), ["msg-err-2", "msg-err-1"]);

  // Needs-reply topic without attentionMessageId falls back to pingReason message in timeline.
  const tpFallback = makeTopic({ id: "t-2", status: "needs_reply", needsReplyNote: "@了你" });
  const fallbackMsgs: Message[] = [
    { id: "m1", topicId: "t-2", seq: 1, channel: "public", senderType: "user", content: "hi", status: "complete", createdAt: "2026-12-22T08:00:00Z" },
    { id: "m2", topicId: "t-2", seq: 2, channel: "public", senderType: "agent", content: "check", pingReason: "请拍板", status: "complete", createdAt: "2026-12-22T08:05:00Z" },
    { id: "m3", topicId: "t-2", seq: 3, channel: "public", senderType: "agent", content: "other", status: "complete", createdAt: "2026-12-22T08:06:00Z" },
  ];
  assert.deepEqual(resolveTopicAttentionTargets(tpFallback, [], fallbackMsgs), ["m2"]);

  // Archived topic yields no attention targets.
  assert.deepEqual(resolveTopicAttentionTargets(makeTopic({ id: "t-1", status: "needs_reply", archived: true }), pending, msgs), []);
});

test("desktop topbar, notifications, and mobile inbox wire focusMessageId cleanly", () => {
  const attentionTagSrc = fs.readFileSync(path.join(SRC_DIR, "components/chat/TopbarAttentionTag.tsx"), "utf8");
  const globalEvSrc = fs.readFileSync(path.join(SRC_DIR, "hooks/useGlobalEventStream.ts"), "utf8");
  const mobileInboxSrc = fs.readFileSync(path.join(SRC_DIR, "components/mobile/MobileInboxSheet.tsx"), "utf8");
  const scrollSrc = fs.readFileSync(path.join(SRC_DIR, "components/chat/useChatTimelineScroll.ts"), "utf8");

  assert.match(attentionTagSrc, /status-tag-jump/, "TopbarAttentionTag must allow clicking status pill body to jump to attention message");
  assert.match(attentionTagSrc, /status-tag-dismiss-btn/, "TopbarAttentionTag must isolate dismiss action on the X button");
  assert.match(globalEvSrc, /resolveTopicPrimaryAttentionMessageId/, "Notification click must resolve attention message ID");
  assert.match(mobileInboxSrc, /onSelectTopic\(entry\.topicId, entry\.hostId, entry\.focusMessageId\)/, "Mobile inbox must pass focusMessageId");
  assert.match(
    scrollSrc,
    /transitionAnchor\(\s*rt\.machine,\s*\{[\s\S]*?anchorId[\s\S]*?anchorOffset[\s\S]*?settleUntil/,
    "executeDomJump must enter explicit anchored state with settleUntil to stabilize jumped target against post-render layout shifts",
  );
});

test("cat-group ping/error stay out of Inbox while structured group approvals remain and sidebar/topbar handle group attention", () => {
  const groupPing = makeTopic({
    id: "t-grp-ping",
    title: "猫猫观察局",
    externalKey: "clowder:group:rg_1",
    status: "needs_reply",
    needsReplyNote: "斑斑 @了你：请确认",
    unreadCount: 0,
    updatedAt: "2026-12-23T02:00:00Z",
  });
  const groupErr = makeTopic({
    id: "t-grp-err",
    title: "报错群",
    externalKey: "clowder:group:rg_2",
    status: "error",
    statusNote: "执行失败",
    unreadCount: 0,
    updatedAt: "2026-12-23T02:01:00Z",
  });
  const regularPing = makeTopic({
    id: "t-regular",
    title: "普通话题",
    status: "needs_reply",
    needsReplyNote: "砚砚 @了你",
    unreadCount: 1,
    updatedAt: "2026-12-23T01:59:00Z",
  });
  const groupApproval = makeApproval({
    id: "apr-grp",
    topicId: groupPing.id,
    topicTitle: groupPing.title,
    kind: "decision",
    title: "是否允许发群",
    createdAt: "2026-12-23T02:02:00Z",
  });

  // Inbox excludes cat-group ping/error, but preserves structured approvals from cat groups.
  const entries = buildInboxPendingEntries([groupApproval], [groupPing, groupErr, regularPing]);
  assert.deepEqual(
    entries.map((e) => e.key),
    ["apr:apr-grp", "ping:t-regular"],
  );

  // App unread badge still counts non-viewed cat-group attention even when unreadCount === 0,
  // and drops it when the user is actively viewing that group topic.
  assert.equal(countUnreadBadgeTopics([], [groupPing, groupErr]), 2);
  assert.equal(
    countUnreadBadgeTopics([], [groupPing, groupErr], { activeViewedTopicId: groupPing.id }),
    1,
  );

  // Structural guards: sidebar cat-group attention badges, group topbar dismiss fallback, and read-sync on view.
  const catGroupsSrc = fs.readFileSync(path.join(SRC_DIR, "components/sidebar/SidebarCatGroups.tsx"), "utf8");
  const topbarSrc = fs.readFileSync(path.join(SRC_DIR, "components/chat/ChatTopbar.tsx"), "utf8");
  const streamSrc = fs.readFileSync(path.join(SRC_DIR, "hooks/useTopicStream.ts"), "utf8");

  assert.match(catGroupsSrc, /sb-group-unread is-attention/);
  assert.match(catGroupsSrc, /sb-group-unread is-error/);
  assert.match(topbarSrc, /groupCtx \? \(\s*<>\s*<TopbarAttentionTag/);
  assert.match(streamSrc, /isGroupTopic\(tp\)/);
});
