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
    autoUpdate: true,
    sources: [],
    updatedAt: "",
  });
  assert.equal(hasAgentProfileContent(norm), false);
});

test("formatAgentProfilePromptPreview matches backend teammate injection format", () => {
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
      autoUpdate: false,
      sources: ["PR #14"],
      updatedAt: "2026-12-19T00:00:00Z",
    },
  );
  assert.match(populated, /\| `codex` \| 砚砚 \| `codex × gpt-6\.3-astra \(low\)` \| 审校\\\|把关手 \|/);
  assert.match(populated, /- \*\*砚砚\*\*（`codex`）：/);
  assert.match(populated, /  - 擅长：擅长边界审查 实验解读/);
  assert.match(populated, /  - 注意：防过度设计/);
});
