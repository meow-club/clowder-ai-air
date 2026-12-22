import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  canTakeoverSkillVariant,
  collectFailedSkillAgents,
  collectUnmanagedSkillAgents,
  filterDiscoveredSkillGroups,
  formatSkillSize,
  safeSkillVariantAgents,
} from "../src/components/library/skillsDedupHelpers.ts";

test("safeSkillVariantAgents handles null and undefined gracefully", () => {
  assert.deepEqual(safeSkillVariantAgents(undefined), []);
  assert.deepEqual(safeSkillVariantAgents(null), []);
  assert.deepEqual(safeSkillVariantAgents({ agents: null as unknown as string[] }), []);
  assert.deepEqual(safeSkillVariantAgents({ agents: ["claude", "codex"] }), ["claude", "codex"]);
});

test("canTakeoverSkillVariant blocks zero selection, read-only library, incomplete compare, and busy", () => {
  const extGroup = { inLibrary: false, agents: ["claude", "codex"] };
  const okVar = { compareIncomplete: false, sameAsLibrary: false };
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, ["claude"], false), true);
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, [], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, ["unknown"], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, okVar, ["claude"], true), false);
  assert.equal(canTakeoverSkillVariant({ ...extGroup, inLibrary: true }, okVar, ["claude"], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, { compareIncomplete: true }, ["claude"], false), false);
  assert.equal(canTakeoverSkillVariant(extGroup, { sameAsLibrary: true }, ["claude"], false), false);
});

test("collectFailedSkillAgents matches skill item name and path", () => {
  const targets = [
    { id: "claude", name: "Claude Code", installed: true, canInstructions: true, canMcp: true, canSkills: true },
    { id: "codex", name: "Codex", installed: true, canInstructions: true, canMcp: true, canSkills: true },
  ];
  const problems = [
    { scope: "claude", kind: "skill", item: "demo-skill", error: "perm" },
    { scope: "codex", kind: "skill", path: "C:\\Users\\a\\.codex\\skills\\other-skill", error: "busy" },
    { scope: "codex", kind: "mcp", item: "demo-skill", error: "wrong kind" },
  ];
  assert.deepEqual([...collectFailedSkillAgents(problems, targets, "demo-skill")], ["claude"]);
  assert.deepEqual([...collectFailedSkillAgents(problems, targets, "other-skill")], ["codex"]);
  assert.deepEqual([...collectFailedSkillAgents(problems, targets, "demo-skill", ["codex"])], []);
});

test("formatSkillSize formats bytes cleanly", () => {
  assert.equal(formatSkillSize(0), "0 B");
  assert.equal(formatSkillSize(512), "512 B");
  assert.equal(formatSkillSize(2048), "2.0 KB");
  assert.equal(formatSkillSize(2 * 1024 * 1024), "2.0 MB");
});

test("filterDiscoveredSkillGroups filters by query and agent while excluding library diffs", () => {
  const groups = [
    { name: "visual-design", agents: ["claude", "codex"], variants: [{ id: "v1", agents: ["claude", "codex"], description: "UI layout rules", hasSkillMd: true, fileCount: 2, totalBytes: 120 }] },
    { name: "db-tools", agents: ["codex"], variants: [{ id: "v2", agents: ["codex"], description: "SQLite helper", hasSkillMd: true, fileCount: 1, totalBytes: 60 }] },
    { name: "in-lib-diff", inLibrary: true, agents: ["claude"], variants: [{ id: "v3", agents: ["claude"], description: "visual-design mirror", hasSkillMd: true, fileCount: 1, totalBytes: 40 }] },
  ];
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "visual-design", "all").map((g) => g.name), ["visual-design"]);
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "sqlite", "all").map((g) => g.name), ["db-tools"]);
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "", "claude").map((g) => g.name), ["visual-design"]);
  assert.deepEqual(filterDiscoveredSkillGroups(groups, "", "codex").map((g) => g.name), ["visual-design", "db-tools"]);
});

test("DiscoveredSkillsSection uses preview.hasSkillMd matching API contract", () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "../src/components/library/DiscoveredSkillsSection.tsx"),
    "utf8",
  );
  assert.equal(src.includes("preview.hasSkillMD"), false);
  assert.equal(src.includes("preview.hasSkillMd"), true);
});

test("collectUnmanagedSkillAgents isolates skill_unmanaged problems for takeover retry", () => {
  const targets = [
    { id: "claude", name: "Claude Code", installed: true, canInstructions: true, canMcp: true, canSkills: true },
    { id: "codex", name: "Codex", installed: true, canInstructions: true, canMcp: true, canSkills: true },
  ];
  const problems = [
    { scope: "codex", kind: "skill", code: "skill_unmanaged", item: "demo-skill", error: "locked" },
    { scope: "claude", kind: "skill", code: "sync_io", item: "demo-skill", error: "temp io" },
  ];
  assert.deepEqual([...collectUnmanagedSkillAgents(problems, targets, "demo-skill")], ["codex"]);
  assert.deepEqual([...collectUnmanagedSkillAgents(problems, targets, "other-skill")], []);
});

test("SkillsTab destructures onRetrySync and routes unmanaged retry to takeoverLibrarySkill", () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "../src/components/library/SkillsTab.tsx"),
    "utf8",
  );
  const fnMatch = src.match(/function SkillRow\(\{([\s\S]*?)\}: \{/);
  assert.ok(fnMatch, "SkillRow function header should exist");
  assert.equal(/\bonRetrySync\b/.test(fnMatch[1]), true, "SkillRow must destructure onRetrySync");
  assert.equal(src.includes("api.takeoverLibrarySkill(name, unmanaged)"), true);
  assert.equal(src.includes("api.syncLibrary()"), true);
});

test("DiscoveredSkillsSection keeps banner retry synced with latest selection and cleans up on unmount", () => {
  const src = fs.readFileSync(
    path.join(import.meta.dirname, "../src/components/library/DiscoveredSkillsSection.tsx"),
    "utf8",
  );
  assert.equal(src.includes("handleTakeoverRef.current()"), true);
  assert.equal(src.includes("ownsRetryNoticeRef"), true);
  assert.equal(src.includes("[canSubmit, failedMessage, selectionKey]"), true);
});
