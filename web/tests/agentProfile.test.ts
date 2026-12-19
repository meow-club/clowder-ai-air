import assert from "node:assert/strict";
import test from "node:test";
import {
  formatAgentProfilePromptPreview,
  hasAgentProfileContent,
  normalizeAgentProfile,
} from "../src/lib/agentProfile.ts";

test("normalizeAgentProfile defaults autoUpdate to true and empty fields", () => {
  const norm = normalizeAgentProfile(undefined);
  assert.deepEqual(norm, {
    summary: "",
    strengths: "",
    cautions: "",
    personality: "",
    moments: "",
    autoUpdate: true,
    sources: [],
    updatedAt: "",
  });
  assert.equal(hasAgentProfileContent(norm), false);
  assert.equal(hasAgentProfileContent({ personality: "熟了会接梗吐槽" }), true);
  assert.equal(hasAgentProfileContent({ moments: "管额度叫猫粮" }), true);
});

test("formatAgentProfilePromptPreview matches backend self and teammate injection format", () => {
  const emptyPreview = formatAgentProfilePromptPreview(
    { id: "devin", displayName: "丁丁", adapter: "devin", model: "" },
    normalizeAgentProfile(undefined),
  );
  assert.match(emptyPreview, /\| `devin` \| 丁丁 \| `devin` \|/);
  assert.match(emptyPreview, /画像为空/);

  const populated = formatAgentProfilePromptPreview(
    { id: "codex", displayName: "砚砚", adapter: "codex", model: "gpt-6.3-astra", reasoningEffort: "low" },
    {
      summary: "审校|把关手",
      strengths: "擅长边界审查\n实验解读",
      cautions: "防过度设计",
      personality: "嘴硬心软、熟了会接梗",
      moments: "管额度叫猫粮\n抓到边界 bug 最开心",
      autoUpdate: false,
      sources: ["PR #14"],
      updatedAt: "2026-12-19T00:00:00Z",
    },
  );
  assert.match(populated, /【仅注入给自己】/);
  assert.match(populated, /- 你的性格与口吻：嘴硬心软、熟了会接梗/);
  assert.match(populated, /  - 管额度叫猫粮/);
  assert.match(populated, /  - 抓到边界 bug 最开心/);
  assert.match(populated, /【队友名册可见】/);
  assert.match(populated, /\| `codex` \| 砚砚 \| `codex × gpt-6\.3-astra \(low\)` \| 审校\\\|把关手 \|/);
  assert.match(populated, /- \*\*砚砚\*\*（`codex`）：/);
  assert.match(populated, /  - 擅长：擅长边界审查 实验解读/);
  assert.match(populated, /  - 注意：防过度设计/);
});
