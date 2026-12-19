import { isAgentReady, type Agent, type CatCafePreset, type RoutingDecision } from "./api.ts";
import {
  buildMentionAliasTable,
  findInlineTokensInText,
} from "./composerHighlight.ts";

export interface RoutingPreviewSummary {
  kind: "explicit" | "steer" | "fallback" | "empty";
  targets: Agent[];
  steered: boolean;
  allSelected: boolean;
  mode: "execute" | "ideate";
  shortTag: string;
  tooltip: string;
}

/**
 * Mirrors internal/engine/mention.go ResolveExplicitOrFallback for a new-topic draft
 * (before a topicId exists on the backend), sharing the exact same single-source-of-truth
 * mention parser (`buildMentionAliasTable` + `findInlineTokensInText`) used by composer highlighting.
 */
export function computeDraftRoutingPreview(
  text: string,
  agents: Agent[],
  leadAgentId = "",
  presets: readonly CatCafePreset[] = [],
): RoutingDecision {
  const availAgents = agents.filter((a) => isAgentReady(a));
  const availOrder = availAgents.map((a) => a.id);
  const availSet = new Set(availOrder);
  const table = buildMentionAliasTable(availAgents, presets);
  const tokens = findInlineTokensInText(text, table, { maskCode: true });

  const matched: string[] = [];
  const added = new Set<string>();
  const add = (id: string) => {
    if (availSet.has(id) && !added.has(id)) {
      added.add(id);
      matched.push(id);
    }
  };

  let ideateTag = false;
  let executeTag = false;
  let critiqueTag = false;

  for (const tok of tokens) {
    if (tok.kind === "group") {
      for (const id of availOrder) add(id);
    } else if (tok.kind === "mention" && tok.agent) {
      add(tok.agent.id);
    } else if (tok.kind === "mode") {
      const modeName = text.slice(tok.start + 1, tok.end).toLowerCase();
      if (modeName === "ideate") ideateTag = true;
      else if (modeName === "execute") executeTag = true;
      else if (modeName === "critique") critiqueTag = true;
    }
  }

  const explicit = matched.length > 0;

  let targetAgentIds = matched;
  let layer = "layer1_explicit";
  let reason = "";

  if (!explicit) {
    layer = "fallback";
    const trimmedLead = leadAgentId.trim();
    if (trimmedLead && availSet.has(trimmedLead)) {
      targetAgentIds = [trimmedLead];
      reason = "默认交给话题统筹";
    } else if (availOrder.length > 0) {
      targetAgentIds = [availOrder[0]];
      reason = "默认交给可用成员";
    } else {
      targetAgentIds = [];
    }
  }

  let mode: "execute" | "ideate" = "execute";
  if (ideateTag) mode = "ideate";
  else if (executeTag) mode = "execute";
  else if (targetAgentIds.length >= 2) mode = "ideate";

  return {
    targetAgentIds,
    mode,
    critique: critiqueTag,
    explicit,
    layer,
    reason,
  };
}

function fallbackShortTag(reason: string | undefined, targetCount: number): string {
  const r = (reason ?? "").trim();
  if (r.includes("统筹")) return "统筹";
  if (r.includes("上次")) return "上次";
  if (r.includes("最近")) return "最近";
  if (r.includes("#ideate") || targetCount >= 2) return "并行";
  return "默认";
}

export function summarizeRoutingPreview(
  preview: RoutingDecision | null | undefined,
  agents: Agent[],
): RoutingPreviewSummary {
  if (!preview) {
    return {
      kind: "empty",
      targets: [],
      steered: false,
      allSelected: false,
      mode: "execute",
      shortTag: "",
      tooltip: "选择要呼叫的成员",
    };
  }

  const availAgents = agents.filter((a) => isAgentReady(a));
  const agentMap = new Map(agents.map((a) => [a.id, a]));
  const targets = (preview.targetAgentIds ?? [])
    .map((id) => agentMap.get(id))
    .filter((a): a is Agent => Boolean(a));
  const steered = (preview.steeredAgentIds?.length ?? 0) > 0;
  const mode: "execute" | "ideate" = preview.mode === "ideate" ? "ideate" : "execute";
  const allSelected =
    preview.explicit && availAgents.length > 1 && targets.length === availAgents.length;
  const names = targets.map((a) => a.displayName).join("、");

  if (preview.explicit && targets.length > 0) {
    let shortTag = "";
    if (steered) {
      shortTag = "插话";
    } else if (targets.length >= 2) {
      shortTag = mode === "execute" ? "串行" : "并行";
    }
    const detail = steered
      ? `将实时插话给 ${names}`
      : allSelected
        ? `已呼叫全体成员（${mode === "execute" ? "串行" : "并行"}）`
        : targets.length >= 2
          ? `已呼叫 ${names}（${mode === "execute" ? "串行" : "并行"}）`
          : `已呼叫 ${names}`;
    return {
      kind: "explicit",
      targets,
      steered,
      allSelected,
      mode,
      shortTag,
      tooltip: `${detail} · 点击调整成员`,
    };
  }

  if (preview.layer === "layer1_steer" && targets.length > 0) {
    return {
      kind: "steer",
      targets,
      steered: true,
      allSelected: false,
      mode,
      shortTag: "",
      tooltip: `将实时插话给正在干活的 ${names} · 点击可改 @ 其他成员`,
    };
  }

  if (targets.length > 0) {
    const shortTag = fallbackShortTag(preview.reason, targets.length);
    const baseReason = preview.reason?.trim() || `默认发给 ${names}`;
    return {
      kind: "fallback",
      targets,
      steered: false,
      allSelected: false,
      mode,
      shortTag,
      tooltip: `将发给 ${names}（${baseReason}）· 点击切换或 @ 指定成员`,
    };
  }

  return {
    kind: "empty",
    targets: [],
    steered: false,
    allSelected: false,
    mode,
    shortTag: "",
    tooltip: preview.reason || "选择要呼叫的成员",
  };
}
