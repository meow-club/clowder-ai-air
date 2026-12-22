import assert from "node:assert/strict";
import test from "node:test";
import {
  canTakeoverSkillVariant,
  collectFailedSkillAgents,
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
