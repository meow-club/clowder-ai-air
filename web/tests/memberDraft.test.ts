import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "../src/lib/api.ts";
import {
  applyAgentOrder,
  buildMemberUpdatePayload,
  deriveMentionHandle,
  hasMemberChanges,
  parseMemberAliases,
  reorderAgentIds,
  supportsFast,
} from "../src/lib/memberDraft.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: overrides.id ?? "claude",
    name: overrides.name ?? "宪宪",
    displayName: overrides.displayName ?? "宪宪",
    avatar: overrides.avatar ?? "",
    color: overrides.color ?? "#d97706",
    adapter: overrides.adapter ?? "claude",
    model: overrides.model ?? "",
    reasoningEffort: overrides.reasoningEffort ?? "",
    aliases: overrides.aliases ?? [],
    available: overrides.available ?? true,
    createdAt: overrides.createdAt ?? "2026-12-15T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00Z",
  };
}

test("deriveMentionHandle and parseMemberAliases normalize whitespace and @ prefixes", () => {
  assert.equal(deriveMentionHandle("  Claude Code  "), "Claude-Code");
  assert.deepEqual(parseMemberAliases("@cc, 宪宝， @claude-helper  "), [
    "cc",
    "宪宝",
    "claude-helper",
  ]);
  assert.deepEqual(parseMemberAliases(" , ， "), []);
});

test("buildMemberUpdatePayload rejects empty name and falls back handle/displayName", () => {
  const empty = buildMemberUpdatePayload(
    makeAgent({ displayName: "   ", name: "  " }),
    "",
  );
  assert.deepEqual(empty, { ok: false, error: "请填写成员名称" });

  const fromDisplay = buildMemberUpdatePayload(
    makeAgent({ displayName: "  New Cat  ", name: "" }),
    "@cat1, cat2",
  );
  assert.equal(fromDisplay.ok, true);
  if (fromDisplay.ok) {
    assert.equal(fromDisplay.payload.displayName, "New Cat");
    assert.equal(fromDisplay.payload.name, "New-Cat");
    assert.deepEqual(fromDisplay.payload.aliases, ["cat1", "cat2"]);
  }

  const fromHandle = buildMemberUpdatePayload(
    makeAgent({ displayName: "  ", name: "codex-pro" }),
    "",
  );
  assert.equal(fromHandle.ok, true);
  if (fromHandle.ok) {
    assert.equal(fromHandle.payload.displayName, "codex-pro");
    assert.equal(fromHandle.payload.name, "codex-pro");
  }
});

test("hasMemberChanges ignores trailing alias separator noise and detects real edits", () => {
  const saved = makeAgent({ aliases: ["cc", "xian"] });
  const sameNormalized = buildMemberUpdatePayload(saved, "cc, xian, ");
  assert.equal(sameNormalized.ok, true);
  if (sameNormalized.ok) {
    assert.equal(hasMemberChanges(sameNormalized.payload, saved), false);
  }

  const modelChanged = buildMemberUpdatePayload(
    makeAgent({ ...saved, model: "claude-opus-4-6", reasoningEffort: "high" }),
    "cc, xian",
  );
  assert.equal(modelChanged.ok, true);
  if (modelChanged.ok) {
    assert.equal(hasMemberChanges(modelChanged.payload, saved), true);
  }

  const availabilityChanged = buildMemberUpdatePayload(
    makeAgent({ ...saved, available: false }),
    "cc, xian",
  );
  assert.equal(availabilityChanged.ok, true);
  if (availabilityChanged.ok) {
    assert.equal(hasMemberChanges(availabilityChanged.payload, saved), true);
  }
});

test("reorderAgentIds and applyAgentOrder move items cleanly and handle edge cases", () => {
  assert.deepEqual(reorderAgentIds(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c", "d"], 3, 1), ["a", "d", "b", "c"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c"], 1, 1), ["a", "b", "c"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c"], -1, 2), ["a", "b", "c"]);
  assert.deepEqual(reorderAgentIds(["a", "b", "c"], 0, 5), ["a", "b", "c"]);

  const items = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(applyAgentOrder(items, null), items);
  assert.deepEqual(
    applyAgentOrder(items, ["c", "missing", "a"]).map((x) => x.id),
    ["c", "a", "b"],
  );
});

test("member speed persists independently, resets explicitly and clears on adapter change", () => {
  const saved = makeAgent({ adapter: "codex" });
  const fast = { ...saved, codexServiceTier: "priority" as const };
  const change = buildMemberUpdatePayload(fast, "", saved);
  assert.ok(change.ok && hasMemberChanges(change.payload, saved));
  assert.equal(change.payload.codexServiceTier, "priority");
  for (const draft of [saved, { ...fast, adapter: "claude" }]) {
    const reset = buildMemberUpdatePayload(draft, "", fast);
    assert.ok(reset.ok && hasMemberChanges(reset.payload, fast));
    assert.equal(reset.payload.codexServiceTier, "");
  }
});

test("missing model tier metadata is distinct from an explicit empty list", () => {
  assert.equal(supportsFast(null), undefined);
  assert.equal(supportsFast({ id: "m" }), undefined);
  assert.equal(supportsFast({ id: "m", serviceTiers: [] }), false);
  for (const tier of ["priority", "fast"]) {
    assert.equal(supportsFast({ id: "m", serviceTiers: [tier] }), true);
  }
});
