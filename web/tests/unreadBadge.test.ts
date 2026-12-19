import assert from "node:assert/strict";
import test from "node:test";
import type { Approval, Topic } from "../src/lib/api.ts";
import {
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
} from "../src/lib/inbox.ts";
import {
  parseDesktopBridgeHash,
  setDesktopBadgeCount,
  setDesktopBridgeForTest,
} from "../src/lib/desktopBridge.ts";

function makeTopic(overrides: Partial<Topic>): Topic {
  return {
    id: "t-1",
    title: "默认话题",
    status: "idle",
    projects: [],
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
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
    createdAt: "2026-12-19T08:10:00Z",
    updatedAt: "2026-12-19T08:10:00Z",
    ...overrides,
  };
}

test("countUnreadBadgeTopics deduplicates unread topics and inbox pending items per topic", () => {
  const approvals = [
    makeApproval({ id: "apr-1", topicId: "t-1" }),
    makeApproval({ id: "apr-2", topicId: "t-1", kind: "decision" }),
    makeApproval({ id: "apr-3", topicId: "t-2", status: "approved" }),
  ];
  const topics = [
    // Has both pending approvals and unread messages -> counts once.
    makeTopic({ id: "t-1", status: "needs_reply", unreadCount: 4 }),
    // Plain unread topic -> counts once.
    makeTopic({ id: "t-2", status: "idle", unreadCount: 3 }),
    // Error topic without unread -> counts once.
    makeTopic({ id: "t-3", status: "error", unreadCount: 0 }),
    // Needs reply topic without unread -> counts once.
    makeTopic({ id: "t-4", status: "needs_reply", unreadCount: 0 }),
    // Archived unread topic -> ignored.
    makeTopic({ id: "t-5", status: "idle", archived: true, unreadCount: 9 }),
    // Clean idle topic -> ignored.
    makeTopic({ id: "t-6", status: "idle", unreadCount: 0 }),
  ];

  assert.equal(countUnreadBadgeTopics(approvals, topics), 4);
});

test("countUnreadBadgeTopics skips plain unread on actively viewed topic but keeps inbox attention", () => {
  const approvals = [makeApproval({ id: "apr-1", topicId: "t-inbox" })];
  const topics = [
    makeTopic({ id: "t-plain", status: "idle", unreadCount: 2 }),
    makeTopic({ id: "t-inbox", status: "needs_reply", unreadCount: 1 }),
  ];

  // When unfocused (activeViewedTopicId = null), both count.
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: null }), 2);

  // When actively viewing t-plain, its transient unread is excluded (no flicker).
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: "t-plain" }), 1);

  // When actively viewing t-inbox, explicit inbox attention still counts until resolved.
  assert.equal(countUnreadBadgeTopics(approvals, topics, { activeViewedTopicId: "t-inbox" }), 2);
});

test("formatDocumentTitleWithBadge formats zero, normal, and capped counts", () => {
  assert.equal(formatDocumentTitleWithBadge(0), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(-2), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(Number.NaN), "Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(1), "(1) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(8), "(8) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(99), "(99) Clowder AI");
  assert.equal(formatDocumentTitleWithBadge(100), "(99+) Clowder AI");
});

test("desktopBridge supportsBadge bootstrap flag and POST /badge payload", async () => {
  const payload = Buffer.from(
    JSON.stringify({
      bridgeUrl: "http://127.0.0.1:49211",
      token: "tok_badge",
      platform: "darwin",
      canOpenSettings: true,
      supportsBadge: true,
    }),
    "utf8",
  )
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const parsed = parseDesktopBridgeHash(`#__clowder_desktop=${payload}`);
  assert.ok(parsed);
  assert.equal(parsed.supportsBadge, true);

  setDesktopBridgeForTest(parsed);
  const calls: Array<{ url: string; method?: string; body?: string; token?: string }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const hdrs = (init?.headers ?? {}) as Record<string, string>;
    calls.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      token: hdrs["X-Clowder-Desktop-Token"],
    });
    return new Response(JSON.stringify({ ok: true, count: 8, label: "8" }), { status: 200 });
  }) as typeof fetch;

  try {
    assert.equal(await setDesktopBadgeCount(8.9), true);
    assert.equal(await setDesktopBadgeCount(-4), true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, "http://127.0.0.1:49211/badge");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].token, "tok_badge");
    assert.equal(calls[0].body, JSON.stringify({ count: 8 }));
    assert.equal(calls[1].body, JSON.stringify({ count: 0 }));
  } finally {
    globalThis.fetch = origFetch;
    setDesktopBridgeForTest(null);
  }
});
