import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function readSrc(rel: string): string {
  return fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
}

test("DataView adds Shared Library / Long-term Memory tabs with accessible tab semantics", () => {
  const source = readSrc("components/DataView.tsx");
  assert.match(source, /label: "共享库"/);
  assert.match(source, /label: "长期记忆"/);
  assert.match(source, /role="tablist"/);
  assert.match(source, /aria-label="数据页签"/);
  assert.match(source, /role="tab"/);
  assert.match(source, /aria-selected=/);
  assert.match(source, /aria-controls=/);
  assert.match(source, /<MemoryView/);
  assert.match(source, /agents=\{agents\}/);
  assert.match(source, /projects=\{projects\}/);
  const app = readSrc("App.tsx");
  assert.match(app, /<DataView[\s\S]*?agents=\{agents\}[\s\S]*?projects=\{projects\}/);
});

test("MemoryView exposes search, edit, forget confirmation, dreams and rollback", () => {
  const source = readSrc("components/MemoryView.tsx");
  assert.match(source, /api\.listMemoryItems/);
  assert.match(source, /api\.updateMemoryItem/);
  assert.match(source, /api\.deleteMemoryItem/);
  assert.match(source, /api\.listMemoryDreams/);
  assert.match(source, /api\.rollbackMemoryDream/);
  assert.match(source, /aria-label="搜索长期记忆"/);
  assert.match(source, /保存修改/);
  assert.match(source, /遗忘后不可恢复，确认删除这条记忆/);
  assert.match(source, /确认遗忘/);
  assert.match(source, /做梦日志/);
  assert.match(source, /回滚会撤销本次做梦对记忆的改动且不可恢复/);
  assert.match(source, /确认回滚/);
  assert.match(source, /role="tabpanel"/);
});

test("MemorySettingsDrawer has config, warning, real-ID revocations, MCP JSON and keyboard dialog", () => {
  const source = readSrc("components/MemorySettingsDrawer.tsx");
  assert.match(source, /api\.updateMemoryConfig/);
  assert.match(source, /api\.setMemoryAccess/);
  assert.match(source, /buildMemoryMCPJson/);
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);
  assert.match(source, /e\.key === "Escape"/);
  assert.match(source, /role="switch"/);
  assert.match(source, /非私聊内容送往所选服务商/);
  assert.match(source, /每小时预算/);
  assert.match(source, /每日预算/);
  assert.match(source, /成员 ID：/);
  assert.match(source, /项目路径：/);
  assert.match(source, /<AgentAvatar/);
  assert.match(source, /normalizeMemoryProjectKey\(project\.path\)/);
  assert.match(source, /member|agent\.id/);
  assert.match(source, /revoked: false/);
  assert.match(source, /不会在此展示明文 Key/);
  // Real-ID options must come from project/agent IDs, never hardcoded names.
  assert.doesNotMatch(source, /projectId:\s*"proj-/);
  assert.doesNotMatch(source, /agentId:\s*"agent-/);
});

test("LibraryView parallel built-in Clowder Memory row follows Web Search pattern without CLI subset", () => {
  const source = readSrc("components/LibraryView.tsx");
  const webSearchIdx = source.indexOf("Built-in #2: Clowder Web Search");
  const memoryIdx = source.indexOf("Built-in #3: Clowder Memory");
  assert.ok(webSearchIdx >= 0, "Web Search built-in row should remain");
  assert.ok(memoryIdx > webSearchIdx, "Clowder Memory should be the third built-in row");
  assert.match(source, /clowder-memory/);
  assert.match(source, /api\.enableMemoryMCP\(\)/);
  assert.match(source, /api\.uninstallMemoryMCP\(\)/);
  assert.match(source, /确认卸载/);
  const rowStart = source.lastIndexOf("{/* Built-in #3: Clowder Memory", memoryIdx);
  const rowEnd = source.indexOf("})()}", memoryIdx);
  const memoryRow = source.slice(rowStart, rowEnd);
  assert.doesNotMatch(memoryRow, /\b(codex|claude|gemini|antigravity|kimi|opencode|deepseek)\b/i);
});

test("Memory styles reuse tokens, dark theme and narrow-screen rules", () => {
  const viewCss = readSrc("components/MemoryView.css");
  const drawerCss = readSrc("components/MemorySettingsDrawer.css");
  for (const css of [viewCss, drawerCss]) {
    assert.match(css, /var\(--ink-strong\)/);
    assert.match(css, /var\(--paper\)/);
    assert.match(css, /@media \(max-width:/);
  }
  assert.match(viewCss, /data-theme="dark"/);
  assert.match(drawerCss, /data-theme="dark"/);
  assert.ok(viewCss.split("\n").length <= 1200);
  assert.ok(drawerCss.split("\n").length <= 1200);
});
