import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, DetectedHarness } from "../src/lib/api.ts";
import {
  areSameModelId,
  computeNextAgentEfforts,
  formatAgentRuntimeParts,
  formatEffortShort,
  resolveAgentEffortMeta,
  resolveAgentRuntimeDisplay,
  resolveEffortTier,
  resolveMessageRuntimeMeta,
  shortenModelLabel,
} from "../src/lib/topicEffort.ts";

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: overrides.id ?? "codex",
    name: overrides.name ?? "砚砚",
    displayName: overrides.displayName ?? "砚砚",
    avatar: overrides.avatar ?? "",
    color: overrides.color ?? "#171715",
    adapter: overrides.adapter ?? "codex",
    model: overrides.model ?? "gpt-6.3-astra",
    reasoningEffort: overrides.reasoningEffort ?? "",
    aliases: overrides.aliases ?? [],
    available: overrides.available ?? true,
    createdAt: overrides.createdAt ?? "2026-12-15T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-12-15T00:00:00Z",
  };
}

const HARNESSES: DetectedHarness[] = [
  {
    id: "codex",
    label: "Codex",
    binary: "codex",
    installed: true,
    models: ["gpt-6.3-astra", "gpt-6.2-astra"],
    defaultModel: "gpt-6.3-astra",
    defaultEffort: "medium",
    defaultEffortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
    modelOptions: [
      {
        id: "gpt-6.3-astra",
        label: "GPT-6.3 Astra",
        defaultEffort: "medium",
        effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      },
      {
        id: "gpt-6.2-astra",
        label: "GPT-6.2 Astra",
        defaultEffort: "low",
        effortLevels: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
    ],
  },
];

test("resolveAgentEffortMeta prefers selected model levels and falls back to harness default", () => {
  const astra = makeAgent({ model: "gpt-6.3-astra" });
  const astraMeta = resolveAgentEffortMeta(astra, HARNESSES);
  assert.ok(astraMeta.efforts.includes("persistent"));
  assert.equal(astraMeta.defaultEffort, "medium");

  const v62 = makeAgent({ model: "gpt-6.2-astra" });
  const v62Meta = resolveAgentEffortMeta(v62, HARNESSES);
  assert.ok(!v62Meta.efforts.includes("persistent"));
  assert.equal(v62Meta.defaultEffort, "low");

  const cliDefault = makeAgent({ model: "" });
  const defMeta = resolveAgentEffortMeta(cliDefault, HARNESSES);
  assert.ok(defMeta.efforts.includes("persistent"));
  assert.equal(defMeta.defaultEffort, "medium");
});

test("computeNextAgentEfforts stores overrides, removes matches with global default, and clears cleanly", () => {
  const a1 = makeAgent({ id: "codex", reasoningEffort: "high" });
  const m1 = computeNextAgentEfforts({}, a1, "persistent");
  assert.deepEqual(m1, { codex: "persistent" });

  // Setting to agent's explicit global reasoningEffort removes the override.
  const m2 = computeNextAgentEfforts(m1, a1, "high");
  assert.deepEqual(m2, {});

  // Preserves other agents' overrides while clearing target.
  const a2 = makeAgent({ id: "claude", reasoningEffort: "" });
  const m3 = computeNextAgentEfforts({ codex: "persistent", claude: "max" }, a2, "");
  assert.deepEqual(m3, { codex: "persistent" });
});

test("formatEffortShort maps off, minimal, persistent and preserves unknown values", () => {
  assert.equal(formatEffortShort("off"), "关闭");
  assert.equal(formatEffortShort("minimal"), "最低");
  assert.equal(formatEffortShort("persistent"), "持续");
  assert.equal(formatEffortShort("ultra"), "Ultra");
  assert.equal(formatEffortShort("custom"), "custom");
});

test("resolveEffortTier keeps consistent semantic heat tiers across 3-to-7-level harnesses and interpolates unknown labels", () => {
  assert.equal(resolveEffortTier(""), null);
  assert.equal(resolveEffortTier("off"), 0);
  assert.equal(resolveEffortTier("none"), 0);
  assert.equal(resolveEffortTier("minimal"), 0);
  assert.equal(resolveEffortTier("low"), 1);
  assert.equal(resolveEffortTier("medium"), 2);
  assert.equal(resolveEffortTier("high"), 3);
  assert.equal(resolveEffortTier("xhigh"), 4);
  assert.equal(resolveEffortTier("max"), 4);
  assert.equal(resolveEffortTier("ultra"), 5);
  assert.equal(resolveEffortTier("persistent"), 5);

  // Same effort word maps to the exact same tier regardless of harness ladder size
  const devin3 = ["medium", "high", "max"];
  const codex7 = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
  assert.equal(resolveEffortTier("high", devin3), resolveEffortTier("high", codex7));
  assert.equal(resolveEffortTier("max", devin3), resolveEffortTier("max", codex7));

  // Unknown custom effort labels interpolate monotonically across availableLevels
  const custom = ["eco", "balanced", "deep", "turbo"];
  assert.equal(resolveEffortTier("eco", custom), 1);
  assert.equal(resolveEffortTier("turbo", custom), 5);
  assert.ok((resolveEffortTier("balanced", custom) ?? 0) < (resolveEffortTier("deep", custom) ?? 0));
  assert.equal(resolveEffortTier("mystery"), 2);
});

test("resolveAgentRuntimeDisplay resolves live CLI default model & effort when agent uses defaults", () => {
  const harnesses: DetectedHarness[] = [
    ...HARNESSES,
    {
      id: "devin",
      label: "Devin",
      binary: "devin",
      installed: true,
      models: ["swe-2-high"],
      defaultModel: "swe-2-high",
      defaultModelLabel: "SWE-2 High",
      defaultEffort: "high",
      defaultEffortLevels: ["medium", "high", "max"],
      modelOptions: [
        {
          id: "swe-2-high",
          label: "SWE-2 High",
          isDefault: true,
          defaultEffort: "high",
          effortLevels: ["medium", "high", "max"],
        },
      ],
    },
    {
      id: "deepseek",
      label: "DeepSeek (DSH)",
      binary: "dsh",
      installed: true,
      models: ['["deepseek-account","deepseek-flash"]'],
      defaultModel: '["deepseek-account","deepseek-flash"]',
      defaultModelLabel: "DeepSeek Account · DeepSeek-V4.1-Flash",
      defaultEffort: "high",
      defaultEffortLevels: ["off", "low", "high", "max"],
      modelOptions: [
        {
          id: '["deepseek-account","deepseek-flash"]',
          label: "DeepSeek Account · DeepSeek-V4.1-Flash",
          isDefault: true,
          defaultEffort: "high",
          effortLevels: ["off", "low", "high", "max"],
        },
      ],
    },
    {
      id: "kimi",
      label: "Kimi Code",
      binary: "kimi",
      installed: true,
      models: ["kimi-k2-thinking"],
      modelsSource: "fallback",
      defaultModel: "",
      defaultModelLabel: "",
      defaultEffort: "",
    },
  ];

  // Devin default model + default effort
  const devinAgent = makeAgent({ id: "devin", adapter: "devin", model: "", reasoningEffort: "" });
  const devinDisp = resolveAgentRuntimeDisplay(devinAgent, harnesses);
  assert.equal(devinDisp.isDefaultModel, true);
  assert.equal(devinDisp.modelLabel, "SWE-2 High");
  assert.equal(devinDisp.effort, "high");
  assert.equal(devinDisp.effortSource, "default");
  const devinFmt = formatAgentRuntimeParts("Devin", devinDisp);
  assert.equal(devinFmt.modelPart, "Devin × SWE-2 High");
  assert.equal(devinFmt.effortPart, "高");
  assert.equal(devinFmt.fullText, "Devin × SWE-2 High · 高");

  // DeepSeek tuple ID resolves to human-readable defaultModelLabel and compact short label
  const dshAgent = makeAgent({ id: "deepseek", adapter: "deepseek", model: "", reasoningEffort: "" });
  const dshFmt = formatAgentRuntimeParts(
    "DeepSeek (DSH)",
    resolveAgentRuntimeDisplay(dshAgent, harnesses),
  );
  assert.equal(dshFmt.fullText, "DeepSeek (DSH) × DeepSeek Account · DeepSeek-V4.1-Flash · 高");
  assert.equal(dshFmt.modelShortLabel, "DeepSeek-V4.1-Flash");
  assert.equal(dshFmt.shortModelPart, "DeepSeek (DSH) × DeepSeek-V4.1-Flash");

  // shortenModelLabel strips redundant account prefixes and trailing channel tags
  assert.equal(shortenModelLabel("DeepSeek Account · DeepSeek-V4.1-Flash"), "DeepSeek-V4.1-Flash");
  assert.equal(
    shortenModelLabel("Magpie · DeepSeek V4.1 Flash 1214 · routing group"),
    "DeepSeek V4.1 Flash 1214",
  );
  assert.equal(shortenModelLabel("Fable · routing group"), "Fable");
  assert.equal(shortenModelLabel("Adaptive · Devin"), "Adaptive");
  assert.equal(shortenModelLabel("GPT-6.1 Sol · ChatGPT"), "GPT-6.1 Sol");
  assert.equal(shortenModelLabel("Gemini 4 Neon"), "Gemini 4 Neon");
  assert.equal(shortenModelLabel("devin/swe-2-1[1m]"), "devin/swe-2-1[1m]");

  // Topic override beats agent global effort and harness default
  const codexAgent = makeAgent({
    id: "codex",
    adapter: "codex",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
  });
  const codexAgentFmt = formatAgentRuntimeParts(
    "Codex",
    resolveAgentRuntimeDisplay(codexAgent, harnesses),
  );
  assert.equal(codexAgentFmt.fullText, "Codex × GPT-6.3 Astra · 高");
  assert.equal(codexAgentFmt.effortSource, "agent");

  const codexTopicFmt = formatAgentRuntimeParts(
    "Codex",
    resolveAgentRuntimeDisplay(codexAgent, harnesses, "persistent"),
  );
  assert.equal(codexTopicFmt.fullText, "Codex × GPT-6.3 Astra · 持续");
  assert.equal(codexTopicFmt.effortSource, "topic");

  // Fallback harness with no probed defaultModel degrades cleanly to 默认模型
  const kimiAgent = makeAgent({ id: "kimi", adapter: "kimi", model: "", reasoningEffort: "" });
  const kimiFmt = formatAgentRuntimeParts(
    "Kimi Code",
    resolveAgentRuntimeDisplay(kimiAgent, harnesses),
  );
  assert.equal(kimiFmt.modelPart, "Kimi Code · 默认模型");
  assert.equal(kimiFmt.effortPart, "");
  assert.equal(kimiFmt.fullText, "Kimi Code · 默认模型");
});

test("resolveAgentRuntimeDisplay omits default effort when selected model explicitly disables effort", () => {
  const harnesses: DetectedHarness[] = [
    {
      id: "claude",
      label: "Claude Code",
      binary: "claude",
      installed: true,
      models: ["fast-no-effort"],
      defaultModel: "opus",
      defaultEffort: "high",
      defaultEffortLevels: ["low", "medium", "high"],
      modelOptions: [
        {
          id: "fast-no-effort",
          label: "Fast",
          effortLevels: [],
        },
      ],
    },
  ];
  const agent = makeAgent({
    id: "claude",
    adapter: "claude",
    model: "fast-no-effort",
    reasoningEffort: "",
  });
  const disp = resolveAgentRuntimeDisplay(agent, harnesses);
  assert.equal(disp.effort, "");
  assert.equal(disp.effortSource, "none");
  assert.equal(formatAgentRuntimeParts("Claude Code", disp).fullText, "Claude Code × Fast");
});

test("areSameModelId ignores provider prefix and dated snapshot suffixes while catching real reroutes", () => {
  assert.equal(areSameModelId("gpt-6.3-astra", "gpt-6.3-astra"), true);
  assert.equal(areSameModelId("openai/gpt-6.3-astra", "gpt-6.3-astra"), true);
  assert.equal(areSameModelId("claude-opus-4-6", "claude-opus-4-6-20260514"), true);
  assert.equal(areSameModelId("gpt-6.3-astra", "gpt-6-luna"), false);
  assert.equal(areSameModelId("gpt-5.5", "gpt-5.3-codex"), false);
});

test("resolveMessageRuntimeMeta shows actual rerouted model and preserves per-message snapshot", () => {
  const harnesses: DetectedHarness[] = [
    {
      id: "codex",
      label: "Codex",
      binary: "codex",
      installed: true,
      models: ["gpt-6.3-astra", "gpt-6-luna"],
      defaultModel: "gpt-6.3-astra",
      defaultEffort: "medium",
      defaultEffortLevels: ["low", "medium", "high", "xhigh"],
      modelOptions: [
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3 Astra",
          effortLevels: ["low", "medium", "high", "xhigh"],
          defaultEffort: "medium",
        },
        {
          id: "gpt-6-luna",
          label: "GPT-6 Luna",
          effortLevels: ["low", "medium", "high"],
          defaultEffort: "medium",
        },
      ],
    },
  ];
  // Agent currently configured to gpt-6.3-astra / medium, but this turn was rerouted to gpt-6-luna with topic effort xhigh.
  const agent = makeAgent({ id: "codex", adapter: "codex", model: "gpt-6.3-astra", reasoningEffort: "medium" });
  const rerouted = resolveMessageRuntimeMeta({
    usage: {
      adapter: "codex",
      model: "gpt-6-luna",
      requestedModel: "gpt-6.3-astra",
      reasoningEffort: "xhigh",
      effortSource: "topic",
    },
    agent,
    harnesses,
    harnessLabel: "Codex",
    fallback: {
      line: "Codex × GPT-6.3 Astra · 中",
      modelBadge: "GPT-6.3 Astra",
      effortBadge: "中",
      effortTier: 2,
      effortOverridden: false,
    },
  });
  assert.equal(rerouted.isRerouted, true);
  assert.equal(rerouted.modelBadge, "GPT-6 Luna");
  assert.equal(rerouted.requestedModelLabel, "GPT-6.3 Astra");
  assert.equal(rerouted.effortBadge, "极高");
  assert.equal(rerouted.effortOverridden, true);
  assert.match(rerouted.modelTitle, /GPT-6\.3 Astra.*GPT-6 Luna/);
  assert.equal(rerouted.line, "Codex × GPT-6 Luna · 极高");

  // Same-model dated snapshot must NOT be flagged as rerouted.
  const sameSnapshot = resolveMessageRuntimeMeta({
    usage: {
      adapter: "claude",
      model: "claude-opus-4-6-20260514",
      requestedModel: "claude-opus-4-6",
      reasoningEffort: "high",
      effortSource: "agent",
    },
    harnesses: [],
    harnessLabel: "Claude Code",
  });
  assert.equal(sameSnapshot.isRerouted, false);
  assert.equal(sameSnapshot.effortOverridden, false);

  // Legacy message without usage.model falls back cleanly to live agent runtime meta.
  const legacy = resolveMessageRuntimeMeta({
    usage: { inputTokens: 100, outputTokens: 20 },
    agent,
    harnesses,
    harnessLabel: "Codex",
    fallback: {
      line: "Codex × GPT-6.3 Astra · 中",
      modelBadge: "GPT-6.3 Astra",
      effortBadge: "中",
      effortTier: 2,
      effortOverridden: false,
    },
  });
  assert.equal(legacy.isRerouted, false);
  assert.equal(legacy.modelBadge, "GPT-6.3 Astra");
  assert.equal(legacy.effortBadge, "中");

  // Antigravity effort-suffixed request vs base response is same model; canary variants are flagged.
  assert.equal(areSameModelId("gemini-4-neon-high", "gemini-4-neon"), true);
  assert.equal(areSameModelId("gemini-4-neon-xhigh", "gemini-4-neon"), true);
  assert.equal(areSameModelId("gemini-4-neon-xhigh", "gemini-4-neon-r"), false);
  assert.equal(areSameModelId("gemini-4-neon-medium", "gemini-4-neon-d"), false);
  assert.equal(areSameModelId("gemini-4-hydrogen-high", "gemini-4-hydrogen-tiered-high"), false);
  assert.equal(areSameModelId("gemini-4-neon-xhigh", "gemini-4-neon-low"), false);

  const agyVariant = resolveMessageRuntimeMeta({
    usage: {
      adapter: "antigravity",
      model: "gemini-4-neon-r",
      requestedModel: "gemini-4-neon-xhigh",
      reasoningEffort: "xhigh",
      effortSource: "agent",
    },
    harnesses: [
      {
        id: "antigravity",
        label: "Antigravity",
        binary: "agy",
        installed: true,
        models: ["gemini-4-neon-xhigh"],
        modelOptions: [{ id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" }],
      },
    ],
    harnessLabel: "Antigravity",
  });
  assert.equal(agyVariant.isRerouted, true);
  assert.equal(agyVariant.modelBadge, "gemini-4-neon-r");
  assert.match(agyVariant.modelTitle, /Gemini 4 Neon.*gemini-4-neon-r/);
});
