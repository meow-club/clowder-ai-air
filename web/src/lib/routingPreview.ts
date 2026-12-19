import { isAgentReady, type Agent, type CatCafePreset, type RoutingDecision } from "./api.ts";
import {
  buildMentionAliasTable,
  findInlineTokensInText,
} from "./composerHighlight.ts";
import { tr } from "./i18n.ts";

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
      reason = tr("默认交给话题统筹", "Default to topic lead");
    } else if (availOrder.length > 0) {
      targetAgentIds = [availOrder[0]];
      reason = tr("默认交给可用成员", "Default to available member");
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
  if (r.includes("统筹") || /\blead\b/i.test(r)) return tr("统筹", "Lead");
  if (r.includes("上次") || /\blast\b/i.test(r)) return tr("上次", "Last");
  if (r.includes("最近") || /\brecent\b/i.test(r)) return tr("最近", "Recent");
  if (r.includes("#ideate") || targetCount >= 2) return tr("并行", "Parallel");
  return tr("默认", "Default");
}

function localizeRoutingReason(reason: string): string {
  switch (reason) {
    case "默认交给话题统筹":
      return tr("默认交给话题统筹", "Default to topic lead");
    case "沿用上次 @ 的首位成员":
      return tr("沿用上次 @ 的首位成员", "Last @-mentioned member");
    case "沿用最近回复的成员":
      return tr("沿用最近回复的成员", "Most recent responder");
    case "默认交给话题偏好成员":
      return tr("默认交给话题偏好成员", "Preferred topic member");
    case "默认交给可用成员":
      return tr("默认交给可用成员", "First available member");
    default:
      return reason;
  }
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
      tooltip: tr("选择要呼叫的成员", "Choose members to call"),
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
  const names = targets.map((a) => a.displayName).join(tr("、", ", "));

  if (preview.explicit && targets.length > 0) {
    let shortTag = "";
    if (steered) {
      shortTag = tr("插话", "Steer");
    } else if (targets.length >= 2) {
      shortTag = mode === "execute" ? tr("串行", "Serial") : tr("并行", "Parallel");
    }
    const modeLabel = mode === "execute" ? tr("串行", "serial") : tr("并行", "parallel");
    const detail = steered
      ? tr(`将实时插话给 ${names}`, `Will steer ${names} live`)
      : allSelected
        ? tr(`已呼叫全体成员（${modeLabel}）`, `Calling all members (${modeLabel})`)
        : targets.length >= 2
          ? tr(`已呼叫 ${names}（${modeLabel}）`, `Calling ${names} (${modeLabel})`)
          : tr(`已呼叫 ${names}`, `Calling ${names}`);
    return {
      kind: "explicit",
      targets,
      steered,
      allSelected,
      mode,
      shortTag,
      tooltip: tr(`${detail} · 点击调整成员`, `${detail} · Click to adjust members`),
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
      tooltip: tr(
        `将实时插话给正在干活的 ${names} · 点击可改 @ 其他成员`,
        `Will steer active ${names} live · Click to @ other members`,
      ),
    };
  }

  if (targets.length > 0) {
    const shortTag = fallbackShortTag(preview.reason, targets.length);
    const rawReason = preview.reason?.trim() ?? "";
    const baseReason = rawReason
      ? localizeRoutingReason(rawReason)
      : tr(`默认发给 ${names}`, `Default to ${names}`);
    return {
      kind: "fallback",
      targets,
      steered: false,
      allSelected: false,
      mode,
      shortTag,
      tooltip: tr(
        `将发给 ${names}（${baseReason}）· 点击切换或 @ 指定成员`,
        `Sending to ${names} (${baseReason}) · Click to switch or @ mention`,
      ),
    };
  }

  return {
    kind: "empty",
    targets: [],
    steered: false,
    allSelected: false,
    mode,
    shortTag: "",
    tooltip: preview.reason ? localizeRoutingReason(preview.reason) : tr("选择要呼叫的成员", "Choose members to call"),
  };
}
