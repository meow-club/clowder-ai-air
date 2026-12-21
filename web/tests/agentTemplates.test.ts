import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProfileFromTemplate,
  createEmptyTeamExecutionState,
  enableA2ACollabPlaybook,
  executeTeamPresetStepwise,
  hasTemplateTargetFields,
  isOnboardingStarterBlank,
  pickUniqueTemplateName,
  planTeamPreset,
  resolveA2ACollabScopeLabels,
  resolveReadyTemplateCLIs,
} from "../src/lib/agentTemplates.ts";
import type { Agent, RoleTemplate, TeamPreset } from "../src/lib/api.ts";

const ROLES: RoleTemplate[] = [
  { id: "general", label: "通用助手", shortLabel: "通用", summary: "s0", strengths: "st0", cautions: "c0", personality: "p0" },
  { id: "pm", label: "产品统筹 (PM)", shortLabel: "PM", summary: "s1", strengths: "st1", cautions: "c1", personality: "p1" },
  { id: "se", label: "系统架构与审查 (SE)", shortLabel: "SE", summary: "s2", strengths: "st2", cautions: "c2", personality: "p2" },
  { id: "ux", label: "体验与交互 (UX)", shortLabel: "UX", summary: "s3", strengths: "st3", cautions: "c3", personality: "p3" },
  { id: "rd", label: "研发实现 (RD)", shortLabel: "RD", summary: "s4", strengths: "st4", cautions: "c4", personality: "p4" },
];

const PAIR: TeamPreset = { id: "pair", label: "双人搭档", description: "d", roleIds: ["pm", "rd"] };
const SQUAD: TeamPreset = { id: "squad", label: "四人研发小队", description: "d", roleIds: ["pm", "se", "ux", "rd"] };

test("pickUniqueTemplateName deduplicates case-insensitively and strips leading @", () => {
  assert.equal(pickUniqueTemplateName("Codex PM", []), "Codex PM");
  assert.equal(pickUniqueTemplateName("Codex PM", ["@codex pm"]), "Codex PM 2");
  assert.equal(pickUniqueTemplateName("Codex PM", ["Codex PM", "codex pm 2"]), "Codex PM 3");
});

test("resolveReadyTemplateCLIs prioritizes logged_in over unknown and includes bound-account CLIs", () => {
  const ready = resolveReadyTemplateCLIs(
    [
      { id: "claude", label: "Claude", installed: true, authStatus: "unknown" },
      { id: "codex", label: "Codex", installed: true, authStatus: "logged_in" },
      { id: "deepseek", label: "DeepSeek", installed: true, authStatus: "logged_out" },
      { id: "grok", label: "Grok", installed: true, authStatus: "logged_out" },
    ],
    [
      { adapter: "deepseek", available: true, runtimeUnavailable: false, accountId: "acct-ds-1", accountLabel: "Key 1" },
      { adapter: "grok", available: true, runtimeUnavailable: true, accountId: "acct-expired" },
    ],
  );
  assert.deepEqual(ready.map((r) => r.id), ["codex", "deepseek", "claude"]);
  assert.equal(ready[1].accountId, "acct-ds-1");
  assert.equal(ready[1].viaBoundAccount, true);
  assert.equal(ready[0].accountId, undefined);
});

test("planTeamPreset handles single CLI clones, bound accountId passthrough, and multi CLI round-robin", () => {
  const single = planTeamPreset({
    preset: SQUAD,
    roles: ROLES,
    readyHarnesses: [{ id: "deepseek", label: "DeepSeek", accountId: "acct-ds-1", viaBoundAccount: true }],
    existingAgents: [{ name: "DeepSeek PM", displayName: "DeepSeek PM" }],
  });
  assert.equal(single.length, 4);
  assert.deepEqual(single.map((m) => m.adapter), ["deepseek", "deepseek", "deepseek", "deepseek"]);
  assert.deepEqual(single.map((m) => m.accountId), ["acct-ds-1", "acct-ds-1", "acct-ds-1", "acct-ds-1"]);
  assert.equal(single[0].displayName, "DeepSeek PM 2");
  assert.equal(single[1].displayName, "DeepSeek SE");

  const multi = planTeamPreset({
    preset: PAIR,
    roles: ROLES,
    readyHarnesses: [
      { id: "codex", label: "Codex" },
      { id: "deepseek", label: "DeepSeek" },
    ],
    existingAgents: [],
  });
  assert.deepEqual(multi.map((m) => m.adapter), ["codex", "deepseek"]);
  assert.deepEqual(multi.map((m) => m.displayName), ["Codex PM", "DeepSeek RD"]);
});

test("executeTeamPresetStepwise retries only remaining members and playbook step", async () => {
  const plan = planTeamPreset({
    preset: PAIR,
    roles: ROLES,
    readyHarnesses: [{ id: "codex", label: "Codex" }],
    existingAgents: [],
  });
  const created: string[] = [];
  let failRd = true;
  let failPlaybook = true;
  let playbookCalls = 0;

  // Attempt 1: PM succeeds, RD fails.
  const r1 = await executeTeamPresetStepwise({
    plan,
    state: createEmptyTeamExecutionState(),
    enablePlaybook: true,
    playbookAlreadyOn: false,
    createMember: async (item) => {
      if (item.role.id === "rd" && failRd) throw new Error("rd boom");
      created.push(item.displayName);
      return { displayName: item.displayName };
    },
    enablePlaybookFn: async () => {
      playbookCalls += 1;
      if (failPlaybook) throw new Error("playbook boom");
      return "enabled";
    },
  });
  assert.equal(r1.error, "rd boom");
  assert.deepEqual(created, ["Codex PM"]);
  assert.equal(r1.state.membersDone, false);

  // Attempt 2: PM is skipped, RD succeeds, playbook fails.
  failRd = false;
  const r2 = await executeTeamPresetStepwise({
    plan,
    state: r1.state,
    enablePlaybook: true,
    playbookAlreadyOn: false,
    createMember: async (item) => {
      created.push(item.displayName);
      return { displayName: item.displayName };
    },
    enablePlaybookFn: async () => {
      playbookCalls += 1;
      if (failPlaybook) throw new Error("playbook boom");
      return "enabled";
    },
  });
  assert.equal(r2.error, "playbook boom");
  assert.deepEqual(created, ["Codex PM", "Codex RD"]);
  assert.equal(r2.state.membersDone, true);
  assert.equal(playbookCalls, 1);

  // Attempt 3: members are skipped completely, only playbook is retried.
  failPlaybook = false;
  const r3 = await executeTeamPresetStepwise({
    plan,
    state: r2.state,
    enablePlaybook: true,
    playbookAlreadyOn: false,
    createMember: async (item) => {
      created.push(`DUP:${item.displayName}`);
      return { displayName: item.displayName };
    },
    enablePlaybookFn: async () => {
      playbookCalls += 1;
      return "enabled";
    },
  });
  assert.equal(r3.error, undefined);
  assert.equal(r3.playbookStatus, "enabled");
  assert.deepEqual(created, ["Codex PM", "Codex RD"]);
  assert.equal(playbookCalls, 2);
});

test("resolveA2ACollabScopeLabels reflects real library targets rather than preset CLIs", () => {
  const labels = resolveA2ACollabScopeLabels({
    instrSets: [{ id: "a2a-collab", on: false, picked: true, agents: ["codex", "deepseek"] }],
    targets: [
      { id: "codex", name: "Codex", installed: true, canInstructions: true },
      { id: "deepseek", name: "DeepSeek", installed: true, canInstructions: true },
      { id: "claude", name: "Claude Code", installed: true, canInstructions: true },
    ],
  });
  assert.deepEqual(labels, ["Codex", "DeepSeek"]);

  const fallback = resolveA2ACollabScopeLabels({
    instrSets: [],
    targets: [
      { id: "codex", name: "Codex", installed: true, canInstructions: true },
      { id: "claude", name: "Claude Code", installed: true, canInstructions: true },
    ],
    globalInstrAgents: ["claude"],
  });
  assert.deepEqual(fallback, ["Claude Code"]);
});

test("hasTemplateTargetFields ignores personality and moments", () => {
  assert.equal(hasTemplateTargetFields(null), false);
  assert.equal(hasTemplateTargetFields({ personality: "warm cat" }), false);
  assert.equal(hasTemplateTargetFields({ summary: "PM" }), true);
  assert.equal(hasTemplateTargetFields({ strengths: "review" }), true);
  assert.equal(hasTemplateTargetFields({ cautions: "verify" }), true);
});

test("isOnboardingStarterBlank detects blank ready roster only", () => {
  const blank = { id: "1", available: true, runtimeUnavailable: false, profile: {} } as Agent;
  const filled = { id: "2", available: true, runtimeUnavailable: false, profile: { summary: "SE" } } as Agent;
  const unready = { id: "3", available: true, runtimeUnavailable: true, profile: {} } as Agent;
  assert.equal(isOnboardingStarterBlank([]), false);
  assert.equal(isOnboardingStarterBlank([unready]), false);
  assert.equal(isOnboardingStarterBlank([blank]), true);
  assert.equal(isOnboardingStarterBlank([blank, filled]), false);
});

test("buildProfileFromTemplate includes only summary, strengths, cautions", () => {
  assert.deepEqual(buildProfileFromTemplate(ROLES[1]), {
    summary: "s1",
    strengths: "st1",
    cautions: "c1",
  });
});

test("enableA2ACollabPlaybook handles missing, disabled, and already-on states", async () => {
  const calls: string[] = [];
  const res1 = await enableA2ACollabPlaybook({
    getLibrary: async () => ({ instrSets: [] }),
    restoreBuiltin: async (id) => { calls.push(`restore:${id}`); },
    updateInstrSet: async (id, body) => { calls.push(`update:${id}:${body.on}`); },
  });
  assert.equal(res1, "restored_and_enabled");
  assert.deepEqual(calls, ["restore:a2a-collab", "update:a2a-collab:true"]);

  const calls2: string[] = [];
  const res2 = await enableA2ACollabPlaybook({
    getLibrary: async () => ({ instrSets: [{ id: "a2a-collab", on: false }] }),
    restoreBuiltin: async (id) => { calls2.push(`restore:${id}`); },
    updateInstrSet: async (id, body) => { calls2.push(`update:${id}:${body.on}`); },
  });
  assert.equal(res2, "enabled");
  assert.deepEqual(calls2, ["update:a2a-collab:true"]);

  const calls3: string[] = [];
  const res3 = await enableA2ACollabPlaybook({
    getLibrary: async () => ({ instrSets: [{ id: "a2a-collab", on: true }] }),
    restoreBuiltin: async (id) => { calls3.push(`restore:${id}`); },
    updateInstrSet: async (id, body) => { calls3.push(`update:${id}:${body.on}`); },
  });
  assert.equal(res3, "already_on");
  assert.deepEqual(calls3, []);
});
