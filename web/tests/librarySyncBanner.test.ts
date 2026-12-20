import assert from "node:assert/strict";
import test from "node:test";
import {
  PROBLEM_CODE_SKILL_UNMANAGED,
  libraryProblemKey,
  pruneDismissedProblemKeys,
} from "../src/components/library/helpers.ts";

test("pruneDismissedProblemKeys drops resolved conflicts while keeping active dismissed ones", () => {
  const a = {
    scope: "claude",
    kind: "skill",
    item: "visual-design",
    code: PROBLEM_CODE_SKILL_UNMANAGED,
    path: "/home/.claude/skills/visual-design",
    error: "unmanaged",
  };
  const b = {
    scope: "codex",
    kind: "skill",
    item: "visual-design",
    code: PROBLEM_CODE_SKILL_UNMANAGED,
    path: "/home/.codex/skills/visual-design",
    error: "unmanaged",
  };

  const dismissed = new Set([libraryProblemKey(a), libraryProblemKey(b)]);

  // When A is resolved and only B remains, A must be pruned so a future recurrence shows up again.
  const r1 = pruneDismissedProblemKeys(dismissed, [b]);
  assert.equal(r1.changed, true);
  assert.equal(r1.next.has(libraryProblemKey(a)), false);
  assert.equal(r1.next.has(libraryProblemKey(b)), true);

  // Calling again with unchanged problems returns changed=false.
  const r2 = pruneDismissedProblemKeys(r1.next, [b]);
  assert.equal(r2.changed, false);
  assert.equal(r2.next.size, 1);
});

test("libraryProblemKey ignores error message text for skill_unmanaged conflicts", () => {
  const p1 = {
    scope: "codex",
    kind: "skill",
    item: "demo",
    code: PROBLEM_CODE_SKILL_UNMANAGED,
    path: "/p",
    error: "existing unmanaged skill",
  };
  const p2 = { ...p1, error: "backup failed: busy" };
  assert.equal(libraryProblemKey(p1), libraryProblemKey(p2));

  const err1 = { scope: "codex", kind: "mcp", item: "m", error: "err A" };
  const err2 = { scope: "codex", kind: "mcp", item: "m", error: "err B" };
  assert.notEqual(libraryProblemKey(err1), libraryProblemKey(err2));
});
