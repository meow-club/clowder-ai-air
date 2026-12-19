import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../src/lib/api.ts";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  sortTimelineMessages,
  type TopicStreamEvent,
} from "../src/lib/topicStream.ts";

function makeMsg(overrides: Partial<Message>): Message {
  return {
    id: overrides.id ?? "m1",
    topicId: overrides.topicId ?? "t1",
    seq: overrides.seq ?? 1,
    senderType: overrides.senderType ?? "agent",
    agentId: overrides.agentId ?? "antigravity",
    content: overrides.content ?? "",
    thinking: overrides.thinking,
    toolEvents: overrides.toolEvents,
    status: overrides.status ?? "streaming",
    streamRev: overrides.streamRev,
    createdAt: overrides.createdAt ?? "2026-12-15T12:48:00Z",
  };
}

test("reconcileTopicMessagesSnapshot deduplicates events covered by streamRev and replays newer ones", () => {
  const snapshot: Message[] = [
    makeMsg({ id: "u1", seq: 1, senderType: "user", status: "complete", content: "开始" }),
    makeMsg({
      id: "m1",
      seq: 2,
      status: "streaming",
      streamRev: 3,
      thinking: "先读代码",
      toolEvents: [
        { id: "think-1", type: "thinking", toolName: "Thinking", output: "先读代码", status: "ok", timestamp: "" },
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.ts", status: "pending", timestamp: "" },
      ],
      content: "一半",
    }),
  ];

  const buffered: TopicStreamEvent[] = [
    // Rev 2 & 3 already included in REST snapshot -> must NOT be duplicated.
    {
      type: "tool_event",
      data: {
        messageId: "m1",
        agentId: "antigravity",
        rev: 2,
        event: { id: "t1", type: "tool_use", toolName: "Read", input: "a.ts", status: "pending", timestamp: "" },
      },
    },
    {
      type: "delta",
      delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: "一半", rev: 3 },
    },
    // Rev 4 & 5 arrived after REST snapshot -> must be applied in order.
    {
      type: "tool_event",
      data: {
        messageId: "m1",
        agentId: "antigravity",
        rev: 4,
        event: { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", timestamp: "" },
      },
    },
    {
      type: "delta",
      delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: "，继续输出", rev: 5 },
    },
  ];

  const out = reconcileTopicMessagesSnapshot(snapshot, buffered);
  assert.equal(out.length, 2);
  assert.equal(out[1].content, "一半，继续输出");
  assert.equal(out[1].toolEvents?.length, 3);
  assert.equal(out[1].streamRev, 5);
});

test("reconcileTopicMessagesSnapshot ignores stale buffered deltas if snapshot already finalized", () => {
  const snapshot: Message[] = [
    makeMsg({
      id: "m1",
      seq: 2,
      status: "complete",
      content: "最终回答",
      toolEvents: [],
    }),
  ];

  const buffered: TopicStreamEvent[] = [
    {
      type: "delta",
      delta: { messageId: "m1", agentId: "antigravity", kind: "text", text: "旧增量", rev: 9 },
    },
  ];

  const out = reconcileTopicMessagesSnapshot(snapshot, buffered);
  assert.equal(out[0].status, "complete");
  assert.equal(out[0].content, "最终回答");
});

test("applyTopicStreamEvent appends new message_created and settles with message_done", () => {
  let items: Message[] = [];
  items = applyTopicStreamEvent(items, {
    type: "message_created",
    message: makeMsg({ id: "m2", seq: 2, status: "streaming" }),
  });
  items = applyTopicStreamEvent(items, {
    type: "delta",
    delta: { messageId: "m2", agentId: "antigravity", kind: "thinking", text: "思考", stepId: "think-1", rev: 1 },
  });
  assert.equal(items[0].thinking, "思考");
  assert.equal(items[0].toolEvents?.length, 1);

  items = applyTopicStreamEvent(items, {
    type: "message_done",
    message: makeMsg({ id: "m2", seq: 2, status: "complete", content: "完成" }),
  });
  assert.equal(items[0].status, "complete");
  assert.equal(items[0].content, "完成");
});

test("sortTimelineMessages keeps non-empty streaming segment at its seq and floats only empty streaming placeholders", () => {
  const ordered = sortTimelineMessages([
    makeMsg({ id: "u1", seq: 1, senderType: "user", status: "complete", content: "开始" }),
    makeMsg({ id: "seg1", seq: 2, status: "streaming", content: "已有前半段输出" }),
    makeMsg({ id: "u2", seq: 3, senderType: "user", status: "complete", content: "插话" }),
    makeMsg({ id: "wait-empty", seq: 2, status: "streaming", content: "" }),
  ]);
  assert.deepEqual(
    ordered.map((m) => m.id),
    ["u1", "seg1", "u2", "wait-empty"],
  );
});

test("applyTopicStreamEvent upserts promoted message_created seq and removes message_deleted stubs", () => {
  let items: Message[] = [
    makeMsg({ id: "u1", seq: 1, senderType: "user", status: "complete", content: "开始" }),
    makeMsg({ id: "m1", seq: 2, status: "streaming", content: "" }),
    makeMsg({ id: "u2", seq: 3, senderType: "user", status: "complete", content: "插话" }),
  ];

  // Empty m1 promoted after u2 via message_created upsert.
  items = applyTopicStreamEvent(items, {
    type: "message_created",
    message: makeMsg({ id: "m1", seq: 4, status: "streaming", content: "" }),
  });
  assert.deepEqual(
    items.map((m) => `${m.id}:${m.seq}`),
    ["u1:1", "u2:3", "m1:4"],
  );

  // Unused empty trailing segment deleted cleanly.
  items = applyTopicStreamEvent(items, {
    type: "message_deleted",
    messageId: "m1",
  });
  assert.deepEqual(
    items.map((m) => m.id),
    ["u1", "u2"],
  );
});

test("applyTopicStreamEvent preserves server timestamp and tracks durationMs on streaming thinking deltas", () => {
  let items: Message[] = [
    makeMsg({ id: "m1", seq: 1, status: "streaming", createdAt: "2026-12-16T01:00:00.000Z" }),
  ];

  items = applyTopicStreamEvent(items, {
    type: "delta",
    delta: {
      messageId: "m1",
      agentId: "antigravity",
      kind: "thinking",
      text: "第一步",
      stepId: "think-1",
      rev: 1,
      timestamp: "2026-12-16T01:00:10.000Z",
    },
  });
  items = applyTopicStreamEvent(items, {
    type: "delta",
    delta: {
      messageId: "m1",
      agentId: "antigravity",
      kind: "thinking",
      text: "，第二步",
      stepId: "think-1",
      rev: 2,
      timestamp: "2026-12-16T01:00:14.250Z",
    },
  });

  assert.equal(items[0].toolEvents?.length, 1);
  assert.equal(items[0].toolEvents?.[0].timestamp, "2026-12-16T01:00:10.000Z");
  assert.equal(items[0].toolEvents?.[0].durationMs, 4250);
  assert.equal(items[0].toolEvents?.[0].output, "第一步，第二步");
});

test("applyTopicStreamEvent merges live message_usage_updated reroute metadata onto streaming message", () => {
  let items: Message[] = [
    makeMsg({
      id: "m1",
      seq: 1,
      status: "streaming",
      usage: { model: "gpt-6.3-astra", requestedModel: "gpt-6.3-astra", reasoningEffort: "high" },
    }),
  ];

  items = applyTopicStreamEvent(items, {
    type: "message_usage_updated",
    data: {
      messageId: "m1",
      usage: {
        model: "gpt-6-luna",
        requestedModel: "gpt-6.3-astra",
        reasoningEffort: "high",
        effortSource: "topic",
      },
    },
  });

  assert.equal(items[0].usage?.model, "gpt-6-luna");
  assert.equal(items[0].usage?.requestedModel, "gpt-6.3-astra");
  assert.equal(items[0].usage?.effortSource, "topic");
});

test("applyTopicStreamEvent updates in-flight tool_use output on tool_progress and ignores post-result updates", () => {
  let items: Message[] = [
    makeMsg({
      id: "m1",
      seq: 1,
      status: "streaming",
      streamRev: 1,
      toolEvents: [
        {
          id: "call-1",
          type: "tool_use",
          toolName: "bash",
          input: `{"command":"npm test"}`,
          status: "pending",
          timestamp: "2026-12-19T12:00:00.000Z",
        },
      ],
    }),
  ];

  // Progress replaces live preview on the matching tool_use without duplicating entries.
  items = applyTopicStreamEvent(items, {
    type: "tool_progress",
    data: {
      messageId: "m1",
      agentId: "pi",
      toolUseId: "call-1",
      output: "running test 1\nrunning test 2",
      rev: 2,
      timestamp: "2026-12-19T12:00:03.000Z",
    },
  });
  assert.equal(items[0].toolEvents?.length, 1);
  assert.equal(items[0].toolEvents?.[0].output, "running test 1\nrunning test 2");
  assert.equal(items[0].streamRev, 2);

  // Stale rev is deduplicated.
  items = applyTopicStreamEvent(items, {
    type: "tool_progress",
    data: {
      messageId: "m1",
      agentId: "pi",
      toolUseId: "call-1",
      output: "stale",
      rev: 2,
    },
  });
  assert.equal(items[0].toolEvents?.[0].output, "running test 1\nrunning test 2");

  // Once tool_result arrives, subsequent tool_progress for the same call is ignored.
  items = applyTopicStreamEvent(items, {
    type: "tool_event",
    data: {
      messageId: "m1",
      agentId: "pi",
      rev: 3,
      event: {
        id: "call-1",
        type: "tool_result",
        toolName: "bash",
        output: "all tests passed",
        status: "ok",
        timestamp: "2026-12-19T12:00:05.000Z",
      },
    },
  });
  items = applyTopicStreamEvent(items, {
    type: "tool_progress",
    data: {
      messageId: "m1",
      agentId: "pi",
      toolUseId: "call-1",
      output: "late chunk",
      rev: 4,
    },
  });
  assert.equal(items[0].toolEvents?.length, 2);
  assert.equal(items[0].toolEvents?.[1].output, "all tests passed");
});
