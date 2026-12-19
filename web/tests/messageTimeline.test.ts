import assert from "node:assert/strict";
import test from "node:test";
import type { Message } from "../src/lib/api.ts";
import {
  buildMessageTimeline,
  formatStepDuration,
} from "../src/lib/messageTimeline.ts";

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
    status: overrides.status ?? "complete",
    createdAt: overrides.createdAt ?? "2026-12-15T14:40:00Z",
  };
}

test("legacy messages without textOffset render as [steps, text]", () => {
  const blocks = buildMessageTimeline(
    makeMsg({
      thinking: "旧版思考",
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", timestamp: "" },
      ],
      content: "最终回答",
    }),
  );

  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].kind, "steps");
  assert.equal(blocks[0].includeLegacyThinking, true);
  assert.equal(blocks[0].hasTrailingContent, true);
  assert.equal(blocks[0].isLastSteps, true);
  assert.equal(blocks[1].kind, "text");
  if (blocks[1].kind === "text") {
    assert.equal(blocks[1].text, "最终回答");
    assert.equal(blocks[1].isLastText, true);
  }
});

test("interleaves prose segments, tool groups, and steer dividers using UTF-16 offsets", () => {
  // Include surrogate pair emoji ("🚀" has UTF-16 length 2) to verify offset parity with Go utf16CodeUnitLen.
  const seg1 = "🚀 已推送分支。";
  const sep1 = "\n\n";
  const seg2 = "发现 CI 失败，准备修复。";
  const sep2 = "\n\n";
  const seg3 = "已顺便更新 README 并重跑流水线。";
  const content = seg1 + sep1 + seg2 + sep2 + seg3;

  const offsetAfterSeg1 = seg1.length;
  const offsetAfterSeg2 = (seg1 + sep1 + seg2).length;

  const blocks = buildMessageTimeline(
    makeMsg({
      content,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Bash", input: "git push", status: "pending", textOffset: offsetAfterSeg1, timestamp: "" },
        { id: "t1", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", textOffset: offsetAfterSeg1, timestamp: "" },
        { id: "steer-u2", type: "steer", toolName: "Steer", input: "刘政东", output: "顺便更新 README", refMessageId: "u2", textOffset: offsetAfterSeg2, timestamp: "" },
        { id: "t2", type: "tool_use", toolName: "Edit", input: "README.md", status: "pending", textOffset: offsetAfterSeg2, timestamp: "" },
        { id: "t2", type: "tool_result", toolName: "Edit", output: "ok", status: "ok", textOffset: offsetAfterSeg2, timestamp: "" },
      ],
    }),
  );

  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["text", "steps", "text", "steer", "steps", "text"],
  );
  assert.equal(blocks[0].kind === "text" && blocks[0].text, "🚀 已推送分支。");
  assert.equal(blocks[0].kind === "text" && blocks[0].isLastText, false);
  assert.equal(blocks[1].kind === "steps" && blocks[1].events.length, 2);
  assert.equal(blocks[1].kind === "steps" && blocks[1].isLastSteps, false);
  assert.equal(blocks[1].kind === "steps" && blocks[1].hasTrailingContent, true);
  assert.equal(blocks[2].kind === "text" && blocks[2].text, "发现 CI 失败，准备修复。");
  assert.equal(blocks[3].kind === "steer" && blocks[3].refMessageId, "u2");
  assert.equal(blocks[3].kind === "steer" && blocks[3].senderName, "刘政东");
  assert.equal(blocks[3].kind === "steer" && blocks[3].preview, "顺便更新 README");
  assert.equal(blocks[4].kind === "steps" && blocks[4].events.length, 2);
  assert.equal(blocks[4].kind === "steps" && blocks[4].isLastSteps, true);
  assert.equal(blocks[4].kind === "steps" && blocks[4].hasTrailingContent, true);
  assert.equal(blocks[5].kind === "text" && blocks[5].text, "已顺便更新 README 并重跑流水线。");
  assert.equal(blocks[5].kind === "text" && blocks[5].isLastText, true);
});

test("merges consecutive tool groups separated only by whitespace and pairs async tool_result back to owner", () => {
  const content = "  \n\n中间流式文字\n\n最终完成";
  const blocks = buildMessageTimeline(
    makeMsg({
      content,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", textOffset: 0, timestamp: "" },
        { id: "t2", type: "tool_use", toolName: "Read", input: "b.go", status: "pending", textOffset: 4, timestamp: "" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok-b", status: "ok", textOffset: 4, timestamp: "" },
        { id: "t3", type: "tool_use", toolName: "Bash", input: "go test", status: "pending", textOffset: 10, timestamp: "" },
        // t1 result arrives later after "中间流式文字" was emitted -> still pairs with first steps group!
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok-a", status: "ok", textOffset: 10, timestamp: "" },
        { id: "t3", type: "tool_result", toolName: "Bash", output: "pass", status: "ok", textOffset: 10, timestamp: "" },
      ],
    }),
  );

  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["steps", "text", "steps", "text"],
  );
  if (blocks[0].kind === "steps") {
    assert.deepEqual(
      blocks[0].events.map((e) => `${e.type}:${e.id}`),
      ["tool_use:t1", "tool_use:t2", "tool_result:t2", "tool_result:t1"],
    );
  }
  if (blocks[1].kind === "text") {
    assert.equal(blocks[1].text, "中间流式文字");
  }
  if (blocks[2].kind === "steps") {
    assert.deepEqual(
      blocks[2].events.map((e) => `${e.type}:${e.id}`),
      ["tool_use:t3", "tool_result:t3"],
    );
  }
  if (blocks[3].kind === "text") {
    assert.equal(blocks[3].text, "最终完成");
  }
});

test("computes wall-clock elapsedMs for steps including model wait and without double-counting parallel tools", () => {
  const blocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:00:00.000Z",
      content: "完成",
      toolEvents: [
        // 12s TTFT before first thinking, 3s thinking, then 15s model wait before 2 parallel tools
        { id: "think-1", type: "thinking", toolName: "Thinking", output: "分析", status: "ok", durationMs: 3000, textOffset: 0, timestamp: "2026-12-16T01:00:12.000Z" },
        { id: "t1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:30.000Z" },
        { id: "t2", type: "tool_use", toolName: "Read", input: "b.go", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:30.000Z" },
        { id: "t1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 4000, textOffset: 0, timestamp: "2026-12-16T01:00:34.000Z" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 5000, textOffset: 0, timestamp: "2026-12-16T01:00:35.000Z" },
      ],
    }),
  );

  assert.equal(blocks[0].kind, "steps");
  if (blocks[0].kind === "steps") {
    // Wall clock is 01:00:00 -> 01:00:35 = 35s (NOT sum(3+4+5)=12s)
    assert.equal(blocks[0].elapsedMs, 35000);
  }
});

test("chains multi-segment steps wall-clock elapsedMs across prose and steer boundaries", () => {
  const seg1 = "第一阶段完成。";
  const seg2 = "收到插话继续。";
  const blocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:00:00.000Z",
      content: `${seg1}\n\n${seg2}\n\n最终完成`,
      toolEvents: [
        // steps-0: 01:00:00 -> 01:01:00 (60s)
        { id: "t1", type: "tool_use", toolName: "Bash", input: "go test", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:20.000Z" },
        { id: "t1", type: "tool_result", toolName: "Bash", output: "ok", status: "ok", durationMs: 2000, textOffset: 0, timestamp: "2026-12-16T01:01:00.000Z" },
        // steps-1 after seg1: model waited 25s (01:01:00 -> 01:01:25) before a 50ms tool -> 25.05s
        { id: "t2", type: "tool_use", toolName: "Read", input: "x.ts", status: "pending", textOffset: seg1.length, timestamp: "2026-12-16T01:01:25.000Z" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 50, textOffset: seg1.length, timestamp: "2026-12-16T01:01:25.050Z" },
        // steer at 01:02:00 resets anchor for steps-2
        { id: "s1", type: "steer", toolName: "Steer", input: "人类", output: "改一下", textOffset: seg1.length + 2 + seg2.length, timestamp: "2026-12-16T01:02:00.000Z" },
        { id: "t3", type: "tool_use", toolName: "Edit", input: "x.ts", status: "pending", textOffset: seg1.length + 2 + seg2.length, timestamp: "2026-12-16T01:02:10.000Z" },
        { id: "t3", type: "tool_result", toolName: "Edit", output: "ok", status: "ok", durationMs: 100, textOffset: seg1.length + 2 + seg2.length, timestamp: "2026-12-16T01:02:10.100Z" },
      ],
    }),
  );

  const stepBlocks = blocks.filter((b) => b.kind === "steps");
  assert.equal(stepBlocks.length, 3);
  assert.equal(stepBlocks[0].elapsedMs, 60000);
  assert.equal(stepBlocks[1].elapsedMs, 25050);
  assert.equal(stepBlocks[2].elapsedMs, 10100);
});

test("handles overlapping async tool_result without negative elapsedMs and leaves legacy empty timestamps undefined", () => {
  const seg1 = "中间状态";
  const blocks = buildMessageTimeline(
    makeMsg({
      createdAt: "2026-12-16T01:00:00.000Z",
      content: `${seg1}\n\n完成`,
      toolEvents: [
        { id: "t1", type: "tool_use", toolName: "Bash", input: "long", status: "pending", textOffset: 0, timestamp: "2026-12-16T01:00:10.000Z" },
        { id: "t2", type: "tool_use", toolName: "Read", input: "fast", status: "pending", textOffset: seg1.length, timestamp: "2026-12-16T01:00:20.000Z" },
        { id: "t2", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 500, textOffset: seg1.length, timestamp: "2026-12-16T01:00:20.500Z" },
        // t1 finishes AFTER t2 -> owned by steps-0, steps-1 must fall back to its own span (500ms) instead of negative
        { id: "t1", type: "tool_result", toolName: "Bash", output: "done", status: "ok", durationMs: 25000, textOffset: seg1.length, timestamp: "2026-12-16T01:00:35.000Z" },
      ],
    }),
  );

  const stepBlocks = blocks.filter((b) => b.kind === "steps");
  assert.equal(stepBlocks.length, 2);
  assert.equal(stepBlocks[0].elapsedMs, 35000);
  assert.equal(stepBlocks[1].elapsedMs, 500);

  const legacy = buildMessageTimeline(
    makeMsg({
      content: "旧消息",
      toolEvents: [
        { id: "old1", type: "tool_use", toolName: "Read", input: "a.go", status: "pending", timestamp: "" },
        { id: "old1", type: "tool_result", toolName: "Read", output: "ok", status: "ok", durationMs: 42, timestamp: "" },
      ],
    }),
  );
  assert.equal(legacy[0].kind, "steps");
  if (legacy[0].kind === "steps") {
    assert.equal(legacy[0].elapsedMs, undefined);
  }
});

test("formatStepDuration formats ms, seconds, minutes, and hours without 60s rounding glitches", () => {
  assert.equal(formatStepDuration(undefined), "");
  assert.equal(formatStepDuration(0), "");
  assert.equal(formatStepDuration(-5), "");
  assert.equal(formatStepDuration(49), "49ms");
  assert.equal(formatStepDuration(999), "999ms");
  assert.equal(formatStepDuration(1000), "1.0s");
  assert.equal(formatStepDuration(1330), "1.3s");
  assert.equal(formatStepDuration(59949), "59.9s");
  assert.equal(formatStepDuration(59950), "1m0s");
  assert.equal(formatStepDuration(119600), "2m0s");
  assert.equal(formatStepDuration(350450), "5m50s");
  assert.equal(formatStepDuration(3599500), "1h");
  assert.equal(formatStepDuration(3900000), "1h5m");
});

test("preserves tool_result images in their exact chronological step groups across text segments", () => {
  const seg1 = "先看改前截图。";
  const seg2 = "再看改后截图。";
  const blocks = buildMessageTimeline(
    makeMsg({
      content: `${seg1}${seg2}`,
      toolEvents: [
        { id: "r1", type: "tool_use", toolName: "read_file", input: `{"path":"before.png"}`, textOffset: 0, timestamp: "" },
        {
          id: "r1",
          type: "tool_result",
          toolName: "read_file",
          status: "ok",
          textOffset: 0,
          images: [{ url: "/api/v1/topics/t1/attachments/timg_aaa", name: "before.png", path: "before.png", mimeType: "image/png" }],
          timestamp: "",
        },
        { id: "s1", type: "tool_use", toolName: "browser_screenshot", input: "{}", textOffset: seg1.length, timestamp: "" },
        {
          id: "s1",
          type: "tool_result",
          toolName: "browser_screenshot",
          status: "ok",
          textOffset: seg1.length,
          images: [{ url: "/api/v1/topics/t1/attachments/timg_bbb", name: "screenshot.png", mimeType: "image/png" }],
          timestamp: "",
        },
      ],
    }),
  );

  assert.deepEqual(
    blocks.map((b) => b.kind),
    ["steps", "text", "steps", "text"],
  );
  if (blocks[0].kind === "steps") {
    const imgs = blocks[0].events.flatMap((e) => e.images ?? []);
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0].name, "before.png");
  }
  if (blocks[2].kind === "steps") {
    const imgs = blocks[2].events.flatMap((e) => e.images ?? []);
    assert.equal(imgs.length, 1);
    assert.equal(imgs[0].name, "screenshot.png");
  }
});

test("keeps non-trailing steps block marked hasPendingTools while async subagents run after prose", () => {
  const prose = "已派发 2 个并行子代理，等待汇合。";
  const runningBlocks = buildMessageTimeline(
    makeMsg({
      status: "streaming",
      content: prose,
      toolEvents: [
        { id: "sub-1", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 1"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-2", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 2"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-1", type: "tool_result", toolName: "Run invoke_subagent", output: "done 1", status: "ok", textOffset: prose.length, timestamp: "" },
      ],
    }),
  );

  assert.deepEqual(runningBlocks.map((b) => b.kind), ["steps", "text"]);
  if (runningBlocks[0].kind === "steps") {
    assert.equal(runningBlocks[0].hasTrailingContent, true);
    assert.equal(runningBlocks[0].hasPendingTools, true);
  }

  const finishedBlocks = buildMessageTimeline(
    makeMsg({
      status: "streaming",
      content: prose,
      toolEvents: [
        { id: "sub-1", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 1"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-2", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"Slice 2"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "sub-1", type: "tool_result", toolName: "Run invoke_subagent", output: "done 1", status: "ok", textOffset: prose.length, timestamp: "" },
        { id: "sub-2", type: "tool_result", toolName: "Run invoke_subagent", output: "done 2", status: "ok", textOffset: prose.length, timestamp: "" },
      ],
    }),
  );
  if (finishedBlocks[0].kind === "steps") {
    assert.equal(finishedBlocks[0].hasPendingTools, false);
  }

  // Also handles unnamed tool_result fallback consistently with buildProcessTimeline.
  const fallbackBlocks = buildMessageTimeline(
    makeMsg({
      status: "streaming",
      content: prose,
      toolEvents: [
        { id: "sub-a", type: "tool_use", toolName: "Run invoke_subagent", input: '{"Role":"A"}', status: "pending", textOffset: 0, timestamp: "" },
        { id: "", type: "tool_result", toolName: "Run invoke_subagent", output: "done", status: "ok", textOffset: 0, timestamp: "" },
      ],
    }),
  );
  if (fallbackBlocks[0].kind === "steps") {
    assert.equal(fallbackBlocks[0].hasPendingTools, false);
  }
});
