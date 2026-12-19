import assert from "node:assert/strict";
import test from "node:test";
import { preprocessMarkdown } from "../src/components/markdown/preprocess.ts";

function joinedText(raw: string, streaming = false): string {
  return preprocessMarkdown(raw, streaming)
    .segments.filter((s) => s.kind === "markdown")
    .map((s) => s.text)
    .join("\n");
}

test("preprocessMarkdown preserves inline clowder-action mentions during streaming and final render", () => {
  const prose =
    "1. **当前话题接力**\n" +
    "   - 跑 `clowder handoff`（或在回复最末尾附 ```clowder-action` JSON 块）。\n" +
    "2. **后台私聊唤醒**\n" +
    "   - 跑 `clowder peer send`。\n" +
    "3. 也可以说明 `<clowder-action>` 标签用法。";

  for (const streaming of [false, true]) {
    const out = joinedText(prose, streaming);
    assert.ok(out.includes("```clowder-action` JSON 块"), `streaming=${streaming}: lost inline mention`);
    assert.ok(out.includes("后台私聊唤醒"), `streaming=${streaming}: truncated following prose`);
    assert.ok(out.includes("`<clowder-action>`"), `streaming=${streaming}: lost inline tag mention`);
  }
});

test("preprocessMarkdown strips trailing complete and streaming partial clowder-action blocks", () => {
  const completeFence =
    "正文结论。\n\n```clowder-action\n{\"action\":\"done\",\"title\":\"测试标题\"}\n```";
  assert.equal(joinedText(completeFence, false), "正文结论。\n");

  const partialFence = "正文结论。\n\n```clowder-action\n{\"action\":\"done\"";
  assert.equal(joinedText(partialFence, true), "正文结论。\n");

  const partialHeader = "正文结论。\n```clowder-act";
  assert.equal(joinedText(partialHeader, true), "正文结论。");

  const completeTag = "正文结论。\n<clowder-action>{\"action\":\"done\"}</clowder-action>";
  assert.equal(joinedText(completeTag, false), "正文结论。");

  const partialTag = "正文结论。\n<clowder-action>{\"action\":\"handoff\"";
  assert.equal(joinedText(partialTag, true), "正文结论。");
});

test("preprocessMarkdown preserves earlier clowder-action doc example while stripping only trailing block", () => {
  const withDocAndTail =
    "示例：\n```clowder-action\n{\"action\":\"handoff\",\"targets\":[\"codex\"]}\n```\n\n中间正文。\n\n```clowder-action\n{\"action\":\"done\",\"title\":\"收尾\"}\n```";
  const out = joinedText(withDocAndTail, false);
  assert.ok(out.includes('"action":"handoff"'), "earlier doc example should stay");
  assert.ok(out.includes("中间正文。"), "middle prose between blocks should stay");
  assert.ok(!out.includes("收尾"), "trailing action block should be stripped");

  const withDocAndOtherCode =
    "示例：\n```clowder-action\n{\"action\":\"handoff\"}\n```\n\n下面看 Go 代码：\n```go\nfmt.Println(\"ok\")\n```";
  for (const streaming of [false, true]) {
    const out2 = joinedText(withDocAndOtherCode, streaming);
    assert.ok(out2.includes('"action":"handoff"'), `streaming=${streaming}: doc example should stay`);
    assert.ok(out2.includes('fmt.Println("ok")'), `streaming=${streaming}: trailing code fence should stay`);
  }
});
