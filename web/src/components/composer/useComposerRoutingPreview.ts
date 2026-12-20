import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Agent, type Message, type RoutingDecision } from "../../lib/api";
import {
  computeDraftRoutingPreview,
  computeTopicRoutingPreview,
  sameRoutingDecision,
} from "../../lib/routingPreview";
import { useUIStyle } from "../../lib/uiStyle";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";

export function useComposerRoutingPreview({
  variant,
  topicId,
  draftText,
  leadAgentId,
  preferredAgentIds,
  participantAgentIds,
  messages,
  routingRefreshKey,
  agents,
  availAgents,
  activeAgents,
}: {
  variant: "chat" | "draft";
  topicId?: string;
  draftText: string;
  leadAgentId: string;
  preferredAgentIds: readonly string[];
  participantAgentIds: readonly string[];
  messages: readonly Message[];
  routingRefreshKey: string;
  agents: Agent[];
  availAgents: Agent[];
  activeAgents: string[];
}) {
  const { presets } = useUIStyle();
  const [remoteRoutingPreview, setRemoteRoutingPreview] = useState<{
    topicId: string;
    draftText: string;
    refreshKey: string;
    decision: RoutingDecision;
  } | null>(null);

  const previewSeqRef = useRef(0);
  const lastPreviewTopicRef = useRef<string | undefined>(undefined);
  const lastPreviewRefreshKeyRef = useRef<string>("");

  const activeAgentItems = useMemo<Agent[]>(() => {
    const byId = new Map(agents.map((a) => [a.id, a]));
    const seen = new Set<string>();
    const list: Agent[] = [];
    for (const rawId of activeAgents) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const found = byId.get(id);
      if (found) {
        list.push(found);
      } else {
        list.push({
          id,
          displayName: id,
          name: id,
          avatar: "",
          color: "#2383e2",
          adapter: "claude",
          model: "",
          reasoningEffort: "",
          aliases: [],
          available: true,
          createdAt: "",
          updatedAt: "",
        });
      }
    }
    return list;
  }, [activeAgents, agents]);

  useEffect(() => {
    if (variant !== "chat" || !topicId) {
      lastPreviewTopicRef.current = undefined;
      setRemoteRoutingPreview(null);
      return;
    }
    const topicChanged = lastPreviewTopicRef.current !== topicId;
    const keyChanged = lastPreviewRefreshKeyRef.current !== routingRefreshKey;
    lastPreviewTopicRef.current = topicId;
    lastPreviewRefreshKeyRef.current = routingRefreshKey;

    const seq = ++previewSeqRef.current;
    const draftSnapshot = draftText;
    const refreshSnapshot = routingRefreshKey;
    const delayMs = topicChanged || keyChanged || draftSnapshot.trim() === "" ? 0 : 150;
    const timer = window.setTimeout(() => {
      void api
        .previewRouting(topicId, draftSnapshot)
        .then((res) => {
          if (previewSeqRef.current !== seq) return;
          setCached(
            `${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`,
            { draftText: draftSnapshot, leadAgentId, decision: res },
            { bucketPrefix: VIEW_CACHE_KEYS.topicRoutingPreviewPrefix, maxBucketEntries: 24 },
          );
          setRemoteRoutingPreview((prev) => {
            if (
              prev &&
              prev.topicId === topicId &&
              prev.draftText === draftSnapshot &&
              prev.refreshKey === refreshSnapshot &&
              sameRoutingDecision(prev.decision, res)
            ) {
              return prev;
            }
            return {
              topicId,
              draftText: draftSnapshot,
              refreshKey: refreshSnapshot,
              decision: res,
            };
          });
        })
        .catch(() => {});
    }, delayMs);

    return () => {
      window.clearTimeout(timer);
    };
  }, [variant, topicId, draftText, leadAgentId, routingRefreshKey]);

  const draftRoutingPreview = useMemo(
    () =>
      variant === "draft"
        ? computeDraftRoutingPreview(draftText, availAgents, leadAgentId, presets)
        : null,
    [variant, draftText, availAgents, leadAgentId, presets],
  );
  const localTopicRoutingPreview = useMemo(
    () =>
      variant === "chat"
        ? computeTopicRoutingPreview({
            text: draftText,
            agents: availAgents,
            leadAgentId,
            preferredAgentIds,
            participantAgentIds,
            messages,
            activeAgents,
            presets,
          })
        : null,
    [
      variant,
      draftText,
      availAgents,
      leadAgentId,
      preferredAgentIds,
      participantAgentIds,
      messages,
      activeAgents,
      presets,
    ],
  );
  const cachedTopicRoutingPreview =
    variant === "chat" && topicId
      ? getCached<{ draftText: string; leadAgentId: string; decision: RoutingDecision }>(
          `${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`,
        )
      : undefined;
  const matchedRemoteRoutingPreview =
    remoteRoutingPreview &&
    remoteRoutingPreview.topicId === topicId &&
    remoteRoutingPreview.draftText === draftText &&
    remoteRoutingPreview.refreshKey === routingRefreshKey
      ? remoteRoutingPreview.decision
      : null;
  const effectiveRoutingPreview =
    variant === "draft"
      ? draftRoutingPreview
      : matchedRemoteRoutingPreview ??
        (activeAgents.length === 0 &&
        draftText.trim() === "" &&
        messages.length === 0 &&
        cachedTopicRoutingPreview &&
        cachedTopicRoutingPreview.draftText === draftText &&
        cachedTopicRoutingPreview.leadAgentId === leadAgentId &&
        cachedTopicRoutingPreview.decision.layer !== "layer1_steer"
          ? cachedTopicRoutingPreview.decision
          : localTopicRoutingPreview);

  return {
    activeAgentItems,
    effectiveRoutingPreview,
  };
}
