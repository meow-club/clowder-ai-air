import assert from "node:assert/strict";
import test from "node:test";
import { preprocessMarkdown } from "../src/components/markdown/preprocess.ts";

function joinedText(raw: string, streaming = false): string {
  return preprocessMarkdown(raw, streaming)
    .segments.filter((s) => s.kind === "markdown")
    .map((s) => s.text)
    .join("\n");
}

test("preprocessMarkdown preserves inline and fenced clowder-action text verbatim", () => {
  const samples = [
    "1. **当前话题接力**\n" +
      "   - 跑 `clowder handoff`（或在回复里提到 ```clowder-action` 字样）。\n" +
      "2. **后台私聊唤醒**\n" +
      "   - 跑 `clowder peer send`。\n" +
      "3. 也可以说明 `<clowder-action>` 标签。",
    "历史示例：\n```clowder-action\n{\"action\":\"done\",\"title\":\"普通代码块\"}\n```\n\n正文收尾。",
    "半截示例：\n```clowder-action\n{\"action\":\"done\"",
  ];

  for (const raw of samples) {
    for (const streaming of [false, true]) {
      const out = joinedText(raw, streaming);
      assert.equal(out, raw, `streaming=${streaming}: markdown prose must never be stripped`);
    }
  }
});
