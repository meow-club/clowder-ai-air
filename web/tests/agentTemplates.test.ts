import assert from "node:assert/strict";
import test from "node:test";
import {
  buildProfileFromTemplate,
  enableA2ACollabPlaybook,
  hasTemplateTargetFields,
  isOnboardingStarterBlank,
  pickUniqueTemplateName,
  planTeamPreset,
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

test("planTeamPreset handles single CLI clones and multi CLI round-robin without collisions", () => {
  const single = planTeamPreset({
    preset: SQUAD,
    roles: ROLES,
    readyHarnesses: [{ id: "codex", label: "Codex" }],
    existingAgents: [{ name: "Codex PM", displayName: "Codex PM" }],
  });
  assert.equal(single.length, 4);
  assert.deepEqual(single.map((m) => m.adapter), ["codex", "codex", "codex", "codex"]);
  assert.equal(single[0].displayName, "Codex PM 2");
  assert.equal(single[1].displayName, "Codex SE");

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
