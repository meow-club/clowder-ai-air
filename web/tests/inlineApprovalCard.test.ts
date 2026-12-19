import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Agent, Approval, ApprovalOption } from "../src/lib/api.ts";
import {
  buildDecisionSkipSubmission,
  classifyApprovalState,
  resolveDecisionForm,
} from "../src/lib/approvalCard.ts";

const TEST_OPTIONS: ApprovalOption[] = [
  { id: "opt-1", label: "方案 A（推荐）", recommended: true },
  { id: "opt-2", label: "方案 B" },
];

function makeDecisionApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr-dec-1",
    topicId: "t-1",
    topicTitle: "拍板测试",
    agentId: "pi-pm",
    agentName: "Pi PM",
    kind: "decision",
    actionType: "decision.choice",
    actionLabel: "方案拍板",
    title: "首版方案确认",
    summary: "请选择首版推进路线",
    options: TEST_OPTIONS,
    allowNote: true,
    status: "pending",
    execStatus: "none",
    wakePolicy: "always",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
    ...overrides,
  };
}

function makeActionApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr-act-1",
    topicId: "t-1",
    topicTitle: "审批测试",
    agentId: "pi-pm",
    agentName: "Pi PM",
    kind: "action",
    actionType: "schedule.create",
    actionLabel: "定时任务",
    title: "新建每日巡检",
    allowNote: true,
    status: "rejected",
    decisionReason: "暂不需要",
    execStatus: "none",
    wakePolicy: "on_reject",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:01:00Z",
    ...overrides,
  };
}

const TEST_AGENTS: Agent[] = [
  {
    id: "pi-pm",
    name: "Pi PM",
    displayName: "Pi PM",
    adapter: "pi",
    model: "gemini-4-neon",
    available: true,
  },
];

test("resolveDecisionForm enforces strict mutual exclusion between preset choice and custom reply", () => {
  // 1. Default preset selected submits choose without carrying a note.
  const preset = resolveDecisionForm({
    options: TEST_OPTIONS,
    allowNote: true,
    pickedOptId: "opt-1",
    customNote: "",
  });
  assert.equal(preset.isCustomActive, false);
  assert.equal(preset.hasUnusedCustomDraft, false);
  assert.equal(preset.canSubmit, true);
  assert.deepEqual(preset.submission, { decision: "choose", option: "opt-1" });

  // 2. Custom row active with empty / whitespace-only text blocks submit.
  for (const blank of ["", "   \t  "]) {
    const emptyCustom = resolveDecisionForm({
      options: TEST_OPTIONS,
      allowNote: true,
      pickedOptId: "",
      customNote: blank,
    });
    assert.equal(emptyCustom.isCustomActive, true);
    assert.equal(emptyCustom.hasUnusedCustomDraft, false);
    assert.equal(emptyCustom.canSubmit, false);
    assert.equal(emptyCustom.submission, null);
  }

  // 3. Custom row active with non-blank text trims and submits reject+reason.
  const filledCustom = resolveDecisionForm({
    options: TEST_OPTIONS,
    allowNote: true,
    pickedOptId: "",
    customNote: "  先做只读预检  ",
  });
  assert.equal(filledCustom.isCustomActive, true);
  assert.equal(filledCustom.hasUnusedCustomDraft, false);
  assert.equal(filledCustom.canSubmit, true);
  assert.deepEqual(filledCustom.submission, { decision: "reject", reason: "先做只读预检" });

  // 4. Switching back to preset while draft remains marks unused draft and never silently sends it.
  const backToPreset = resolveDecisionForm({
    options: TEST_OPTIONS,
    allowNote: true,
    pickedOptId: "opt-1",
    customNote: "先做第一步",
  });
  assert.equal(backToPreset.isCustomActive, false);
  assert.equal(backToPreset.hasUnusedCustomDraft, true);
  assert.equal(backToPreset.canSubmit, true);
  assert.deepEqual(backToPreset.submission, { decision: "choose", option: "opt-1" });

  // 5. allowNote=false never enters custom mode even if pickedOptId is empty.
  const noNote = resolveDecisionForm({
    options: TEST_OPTIONS,
    allowNote: false,
    pickedOptId: "",
    customNote: "ignored",
  });
  assert.equal(noNote.isCustomActive, false);
  assert.equal(noNote.hasUnusedCustomDraft, false);
  assert.equal(noNote.canSubmit, true);
  assert.deepEqual(noNote.submission, { decision: "choose", option: "opt-1" });

  // 6. Skip submission is always empty-reason reject.
  assert.deepEqual(buildDecisionSkipSubmission(), { decision: "reject", reason: "" });
});

test("classifyApprovalState distinguishes all 6 approval and decision states", () => {
  assert.equal(classifyApprovalState(makeDecisionApproval({ status: "pending" })), "pending");
  assert.equal(classifyApprovalState(makeDecisionApproval({ status: "approved" })), "approved");
  assert.equal(classifyApprovalState(makeDecisionApproval({ status: "canceled" })), "canceled");
  assert.equal(
    classifyApprovalState(makeDecisionApproval({ status: "rejected", decisionReason: " 改方案 C " })),
    "custom_reply",
  );
  assert.equal(
    classifyApprovalState(makeDecisionApproval({ status: "rejected", decisionReason: "   " })),
    "skipped",
  );
  assert.equal(classifyApprovalState(makeActionApproval({ status: "rejected" })), "rejected");
});

test("InlineApprovalCard renders inline custom row, skip/submit footer, and settled states", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { InlineApprovalCard } = await vite.ssrLoadModule("/src/components/InlineApprovalCard.tsx");

    // Pending decision card with allowNote=true.
    const pendingHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval(),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(pendingHtml, /inline-apr-other/);
    assert.match(pendingHtml, /其他，或自行撰写回复/);
    assert.match(pendingHtml, />跳过</);
    assert.match(pendingHtml, />提交</);
    assert.doesNotMatch(pendingHtml, /都不认可|均不认可/);
    assert.ok(pendingHtml.indexOf("跳过") < pendingHtml.indexOf("提交"));

    // Pending decision card with allowNote=false omits custom row.
    const noNoteHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval({ allowNote: false }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.doesNotMatch(noNoteHtml, /inline-apr-other/);
    assert.doesNotMatch(noNoteHtml, /<input\b/);
    assert.match(noNoteHtml, />跳过</);
    assert.match(noNoteHtml, />提交</);

    // Settled custom reply vs skipped vs rejected action.
    const customReplyHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval({
          status: "rejected",
          chosenOption: "",
          decisionReason: "改成第三种方案",
        }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(customReplyHtml, /已回复/);
    assert.match(customReplyHtml, /自定义回复/);
    assert.match(customReplyHtml, /改成第三种方案/);
    assert.doesNotMatch(customReplyHtml, /inline-apr-opt is-picked/);

    const skippedHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval({ status: "rejected", chosenOption: "", decisionReason: "" }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(skippedHtml, /已跳过/);
    assert.doesNotMatch(skippedHtml, /inline-apr-opt is-picked|自定义回复|已拒绝/);

    const rejectedActionHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeActionApproval(),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(rejectedActionHtml, /已拒绝/);
    assert.match(rejectedActionHtml, /理由：暂不需要/);
    assert.doesNotMatch(rejectedActionHtml, /已回复|已跳过/);
  } finally {
    await vite.close();
  }
});
