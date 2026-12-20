import { useMemo } from "react";
import {
  isAgentReady,
  type Agent,
  type DetectedHarness,
  type RoutingDecision,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  clearMentionsInDraft,
  inspectDraftMentions,
  toggleAgentMentionInDraft,
  toggleAllMentionInDraft,
} from "../../lib/mentionDraft";
import type { TopicDraft } from "../../lib/draftStore";
import { computeDraftRoutingPreview, summarizeRoutingPreview } from "../../lib/routingPreview";
import {
  formatEffortShort,
  resolveEffortTier,
  type EffortTier,
} from "../../lib/topicEffort";
import { useUIStyle } from "../../lib/uiStyle";
import {
  buildEffortCapableAgents,
  buildEffortMetaMap,
} from "./useMobileComposerAttachments";

export interface PrimaryEffortDisplay {
  label: string;
  overridden: boolean;
  tier: EffortTier | null;
  isPersistent: boolean;
}

export function useMobileComposerRouting({
  draftText,
  agents,
  activeAgents,
  isWorking,
  leadAgentId,
  fallbackAgentId,
  harnesses,
  agentEfforts,
  effortTabId,
  onDraftChange,
}: {
  draftText: string;
  agents: Agent[];
  activeAgents: string[];
  isWorking: boolean;
  leadAgentId: string;
  fallbackAgentId: string;
  harnesses: DetectedHarness[];
  agentEfforts: Record<string, string>;
  effortTabId: string;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
}) {
  const { L } = useI18n();
  const { presets } = useUIStyle();

  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  const activeAgentItems = useMemo<Agent[]>(() => {
    const byId = new Map(agents.map((a) => [a.id, a]));
    const seen = new Set<string>();
    const out: Agent[] = [];
    for (const rawId of activeAgents) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const found = byId.get(id);
      if (found) out.push(found);
    }
    return out;
  }, [activeAgents, agents]);

  const draftRouting = useMemo<RoutingDecision>(
    () =>
      computeDraftRoutingPreview(
        draftText,
        readyAgents,
        leadAgentId || fallbackAgentId,
        presets,
      ),
    [draftText, readyAgents, leadAgentId, fallbackAgentId, presets],
  );

  const routingSummary = useMemo(
    () => summarizeRoutingPreview(draftRouting, readyAgents),
    [draftRouting, readyAgents],
  );

  const mentionState = useMemo(
    () => inspectDraftMentions(draftText, readyAgents, presets),
    [draftText, readyAgents, presets],
  );
  const { mentionedAll, mentionedAgentIds } = mentionState;
  const explicitMentionedAgents = useMemo(
    () => readyAgents.filter((a) => mentionedAgentIds.has(a.id)),
    [readyAgents, mentionedAgentIds],
  );
  const hasExplicitMention = mentionedAll || explicitMentionedAgents.length > 0;

  const displayTargetAgents = useMemo(() => {
    if (mentionedAll) return readyAgents;
    if (explicitMentionedAgents.length > 0) return explicitMentionedAgents;
    if (isWorking && activeAgentItems.length > 0) return activeAgentItems;
    if (routingSummary.targets.length > 0) return routingSummary.targets;
    return readyAgents.slice(0, 1);
  }, [
    mentionedAll,
    explicitMentionedAgents,
    isWorking,
    activeAgentItems,
    routingSummary.targets,
    readyAgents,
  ]);

  const effortMetaById = useMemo(
    () => buildEffortMetaMap(readyAgents, harnesses),
    [readyAgents, harnesses],
  );

  const effortCapableAgents = useMemo(
    () => buildEffortCapableAgents(displayTargetAgents, readyAgents, effortMetaById, agentEfforts),
    [displayTargetAgents, readyAgents, effortMetaById, agentEfforts],
  );

  const primaryEffortAgent = effortCapableAgents[0] ?? null;
  const primaryEffortDisplay = useMemo<PrimaryEffortDisplay | null>(() => {
    if (!primaryEffortAgent) return null;
    const ov = (agentEfforts[primaryEffortAgent.id] ?? "").trim();
    const global = (primaryEffortAgent.reasoningEffort ?? "").trim();
    const meta = effortMetaById.get(primaryEffortAgent.id) ?? { efforts: [], defaultEffort: "" };
    const effective = ov || global || meta.defaultEffort;
    const tier = resolveEffortTier(effective, meta.efforts);
    const label = ov
      ? formatEffortShort(ov)
      : global
        ? formatEffortShort(global)
        : effective
          ? formatEffortShort(effective)
          : L("默认", "Default");
    return { label, overridden: Boolean(ov), tier, isPersistent: effective === "persistent" };
  }, [primaryEffortAgent, agentEfforts, effortMetaById, L]);

  const activeEffortAgent = useMemo(() => {
    if (effortCapableAgents.length === 0) return null;
    return effortCapableAgents.find((a) => a.id === effortTabId) ?? effortCapableAgents[0];
  }, [effortCapableAgents, effortTabId]);

  const stackAgents = displayTargetAgents.slice(0, 3);
  const stackOverflow = Math.max(0, displayTargetAgents.length - 3);
  const routingShortLabel = mentionedAll
    ? L("全员", "All")
    : explicitMentionedAgents.length === 1
      ? `@${explicitMentionedAgents[0].displayName}`
      : explicitMentionedAgents.length > 1
        ? L(`${explicitMentionedAgents.length} 位`, `${explicitMentionedAgents.length}`)
        : isWorking && activeAgentItems.length > 0
          ? L("插话", "Steer")
          : routingSummary.shortTag || "";

  const toggleMentionAgent = (agent: Agent) => {
    onDraftChange((prev) => ({
      ...prev,
      text: toggleAgentMentionInDraft(prev.text, agent, readyAgents, presets),
    }));
  };

  const toggleMentionAll = () => {
    onDraftChange((prev) => ({
      ...prev,
      text: toggleAllMentionInDraft(prev.text, readyAgents, presets),
    }));
  };

  const clearAllMentions = () => {
    onDraftChange((prev) => ({
      ...prev,
      text: clearMentionsInDraft(prev.text, readyAgents, presets),
    }));
  };

  return {
    readyAgents,
    activeAgentItems,
    routingSummary,
    mentionedAll,
    mentionedAgentIds,
    hasExplicitMention,
    effortMetaById,
    effortCapableAgents,
    primaryEffortAgent,
    primaryEffortDisplay,
    activeEffortAgent,
    stackAgents,
    stackOverflow,
    routingShortLabel,
    toggleMentionAgent,
    toggleMentionAll,
    clearAllMentions,
  };
}
