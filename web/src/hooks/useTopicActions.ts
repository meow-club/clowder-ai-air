import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Project, type Topic, type Work, type WorkVersion } from "../lib/api";
import { NEW_TOPIC_DRAFT_KEY, deleteTopicDraft, insertDraftInlineTokens } from "../lib/draftStore";
import { tr } from "../lib/i18n";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import { applyManualTopicOrder, compareTopics } from "../lib/topicFilter";
import { VIEW_CACHE_KEYS, deleteCached } from "../lib/viewCache";
import { workQuote } from "../lib/works";

export interface UseTopicActionsOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  topics: Topic[];
  topicsRef: React.RefObject<Topic[]>;
  knownTopicsRef: React.RefObject<Map<string, Topic>>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  updateKnownTopic: (updated: Topic) => void;
  refreshTopics: () => Promise<void>;
  refreshProjects: () => Promise<void>;
  openTopicById: (id: string) => void;
  removeTopicWorkbenchState: (topicId: string) => void;
  onFocusComposer: () => void;
  onStartNewTopicDraft: () => void;
  onCloseInboxAndSettings: () => void;
}

export function useTopicActions({
  activeTopic,
  activeTopicId,
  topics,
  topicsRef,
  knownTopicsRef,
  setTopics,
  setExternalTopic,
  setActiveTopicId,
  updateKnownTopic,
  refreshTopics,
  refreshProjects,
  openTopicById,
  removeTopicWorkbenchState,
  onFocusComposer,
  onStartNewTopicDraft,
  onCloseInboxAndSettings,
}: UseTopicActionsOptions) {
  const [archiveToast, setArchiveToast] = useState<{ topicIds: string[]; label: string } | null>(
    null,
  );
  const archiveToastTimerRef = useRef<number | null>(null);
  const reorderSeqRef = useRef(0);

  const showArchiveToast = useCallback((topicIds: string[], label: string) => {
    if (archiveToastTimerRef.current !== null) {
      window.clearTimeout(archiveToastTimerRef.current);
    }
    setArchiveToast({ topicIds, label });
    archiveToastTimerRef.current = window.setTimeout(() => {
      setArchiveToast(null);
      archiveToastTimerRef.current = null;
    }, 5500);
  }, []);

  useEffect(() => {
    return () => {
      if (archiveToastTimerRef.current !== null) {
        window.clearTimeout(archiveToastTimerRef.current);
      }
    };
  }, []);

  const handleQuoteWork = useCallback(
    (w: Work, ver: WorkVersion) => {
      const refToken = workQuote(w, ver.version);
      if (!refToken) return;
      if (w.topicId) {
        insertDraftInlineTokens(w.topicId, [refToken]);
        openTopicById(w.topicId);
        onFocusComposer();
      } else {
        insertDraftInlineTokens(NEW_TOPIC_DRAFT_KEY, [refToken]);
        onStartNewTopicDraft();
      }
    },
    [openTopicById, onFocusComposer, onStartNewTopicDraft],
  );

  const handleFeedbackOpenTopic = useCallback(
    (topicId: string) => {
      openTopicById(topicId);
      onCloseInboxAndSettings();
    },
    [openTopicById, onCloseInboxAndSettings],
  );

  const handleFeedbackCreateAnalysisTopic = useCallback(
    async ({
      agentId,
      title,
      prompt,
    }: {
      agentId: string;
      title: string;
      prompt: string;
    }) => {
      const created = await api.createTopic({
        title,
        leadAgentId: agentId,
        preferredAgentIds: [agentId],
      });
      try {
        await api.postMessage(created.id, prompt);
      } catch (e) {
        try {
          await api.deleteTopic(created.id);
        } catch {
          // Best-effort cleanup; surface the original send error.
        }
        throw e;
      }
      updateKnownTopic(created);
      await refreshTopics();
      return { id: created.id, title: created.title };
    },
    [refreshTopics, updateKnownTopic],
  );

  const handleReorderTopics = useCallback(
    async (reorderedMainIds: string[]) => {
      const seq = ++reorderSeqRef.current;
      const fullOrder = applyManualTopicOrder(topicsRef.current, reorderedMainIds);
      const rankMap = new Map(fullOrder.map((id, idx) => [id, idx + 1]));
      setTopics((prev) =>
        [...prev]
          .map((t) => (rankMap.has(t.id) ? { ...t, sortOrder: rankMap.get(t.id)! } : t))
          .sort(compareTopics),
      );
      try {
        const saved = await api.reorderTopics(fullOrder);
        if (reorderSeqRef.current !== seq) return;
        for (const t of saved) {
          knownTopicsRef.current.set(t.id, t);
        }
        setTopics(saved);
      } catch {
        if (reorderSeqRef.current === seq) {
          void refreshTopics();
        }
      }
    },
    [refreshTopics, topicsRef, knownTopicsRef, setTopics],
  );

  const handleRegisterProjectPath = useCallback(
    async (dirPath: string): Promise<Project> => {
      const p = await api.createProject({ path: dirPath });
      await refreshProjects();
      return p;
    },
    [refreshProjects],
  );

  const handleAttachRefProject = async (projectId: string) => {
    if (!activeTopic) return;
    if (activeTopic.projects.some((p) => p.id === projectId)) return;
    const nextIds = [...activeTopic.projects.map((p) => p.id), projectId];
    const updated = await api.setTopicProjects(activeTopic.id, { projectIds: nextIds });
    updateKnownTopic(updated);
  };

  const handleAttachRefPath = async (dirPath: string) => {
    if (!activeTopic) return;
    const p = await handleRegisterProjectPath(dirPath);
    if (activeTopic.projects.some((x) => x.id === p.id)) return;
    const nextIds = [...activeTopic.projects.map((x) => x.id), p.id];
    const updated = await api.setTopicProjects(activeTopic.id, { projectIds: nextIds });
    updateKnownTopic(updated);
  };

  const handleRemoveProject = async (projectId: string) => {
    if (!activeTopic) return;
    const nextIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    const updated = await api.setTopicProjects(activeTopic.id, { projectIds: nextIds });
    updateKnownTopic(updated);
  };

  const handleSetPrimaryProject = async (projectId: string) => {
    if (!activeTopic) return;
    if (activeTopic.projects[0]?.id === projectId) return;
    const restIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    const updated = await api.setTopicProjects(activeTopic.id, {
      projectIds: [projectId, ...restIds],
    });
    updateKnownTopic(updated);
  };

  const handleArchiveTopic = async (topic: Topic) => {
    const res = await api.archiveTopicSubtree(topic.id);
    const archivedSet = new Set(res.archivedIds.length > 0 ? res.archivedIds : [topic.id]);
    const remaining = topics.filter((t) => !archivedSet.has(t.id));
    if (activeTopicId && archivedSet.has(activeTopicId)) {
      setExternalTopic(null);
      setActiveTopicId(remaining[0]?.id ?? null);
    }
    const extraCount = Math.max(0, archivedSet.size - 1);
    const skippedCount = res.skippedIds?.length ?? 0;
    let label = tr(`已归档「${topic.title}」`, `Archived "${topic.title}"`);
    if (extraCount > 0) {
      label = tr(
        `已归档「${topic.title}」及 ${extraCount} 个子话题`,
        `Archived "${topic.title}" and ${extraCount} ${extraCount === 1 ? "subtopic" : "subtopics"}`,
      );
    }
    if (skippedCount > 0) {
      label += tr(
        `（保留 ${skippedCount} 个跨线话题）`,
        ` (kept ${skippedCount} ${skippedCount === 1 ? "cross-tagged topic" : "cross-tagged topics"})`,
      );
    }
    showArchiveToast(Array.from(archivedSet), label);
    await refreshTopics();
  };

  const handleArchiveTagBranch = async (tagPath: string) => {
    const res = await api.archiveTagBranch(tagPath);
    if (res.archivedIds.length === 0) {
      showArchiveToast(
        [],
        tr(
          `「${tagPath}」下均为跨线话题，未归档`,
          `All topics under "${tagPath}" are cross-tagged; nothing archived`,
        ),
      );
      return;
    }
    const archivedSet = new Set(res.archivedIds);
    const remaining = topics.filter((t) => !archivedSet.has(t.id));
    if (activeTopicId && archivedSet.has(activeTopicId)) {
      setExternalTopic(null);
      setActiveTopicId(remaining[0]?.id ?? null);
    }
    const skippedCount = res.skippedIds?.length ?? 0;
    let label = tr(
      `已归档「${tagPath}」下 ${res.archivedIds.length} 个话题`,
      `Archived ${res.archivedIds.length} ${res.archivedIds.length === 1 ? "topic" : "topics"} under "${tagPath}"`,
    );
    if (skippedCount > 0) {
      label += tr(
        `（保留 ${skippedCount} 个跨线话题）`,
        ` (kept ${skippedCount} ${skippedCount === 1 ? "cross-tagged topic" : "cross-tagged topics"})`,
      );
    }
    showArchiveToast(res.archivedIds, label);
    await refreshTopics();
  };

  const handleUnarchiveTopic = async (topicId: string, selectAfter = false) => {
    const restored = await api.updateTopic(topicId, { archived: false });
    updateKnownTopic(restored);
    setArchiveToast((prev) => (prev?.topicIds.includes(topicId) ? null : prev));
    if (selectAfter) {
      openTopicById(restored.id);
    }
    await refreshTopics();
  };

  const handleUnarchiveTopicsBatch = async (topicIds: string[], selectFirst = false) => {
    if (topicIds.length === 0) {
      setArchiveToast(null);
      return;
    }
    const restored = await api.unarchiveTopicsBatch(topicIds);
    for (const tp of restored) {
      updateKnownTopic(tp);
    }
    setArchiveToast(null);
    if (selectFirst && restored.length > 0) {
      openTopicById(restored[0].id);
    }
    await refreshTopics();
  };

  const handleSpawnSubtopic = async (
    sourceTopic: Topic,
    opts?: { title?: string; sourceMessageId?: string; tagPath?: string },
  ) => {
    const title =
      opts?.title?.trim() ||
      tr(`${sourceTopic.title.slice(0, 12)} · 子话题`, `${sourceTopic.title.slice(0, 12)} · Subtopic`);
    const tags = opts?.tagPath ? [`${opts.tagPath}/${title.slice(0, 18)}`] : undefined;
    const res = await api.spawnSubtopic(sourceTopic.id, {
      title,
      sourceMessageId: opts?.sourceMessageId,
      tags,
    });
    if (res.sourceTopic) {
      updateKnownTopic(res.sourceTopic);
    }
    updateKnownTopic(res.topic);
    await refreshTopics();
    openTopicById(res.topic.id);
  };

  const handleNewTopicWithTag = async (tagPath: string) => {
    const seg = tagPath.split("/").pop() || tagPath;
    const created = await api.createTopic({
      title: tr(`${seg} · 新话题`, `${seg} · New Topic`),
      tags: [tagPath],
    });
    updateKnownTopic(created);
    await refreshTopics();
    openTopicById(created.id);
  };

  const handleDeleteTopicPermanently = async (topicId: string) => {
    await api.deleteTopic(topicId);
    deleteCached(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`);
    deleteCached(`${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`);
    deleteTopicScrollSnapshot(topicId);
    deleteTopicDraft(topicId);
    removeTopicWorkbenchState(topicId);
    setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
    setActiveTopicId((curr) =>
      curr === topicId ? topics.find((t) => t.id !== topicId)?.id ?? null : curr,
    );
    await refreshTopics();
  };

  return {
    archiveToast,
    handleQuoteWork,
    handleFeedbackOpenTopic,
    handleFeedbackCreateAnalysisTopic,
    handleReorderTopics,
    handleRegisterProjectPath,
    handleAttachRefProject,
    handleAttachRefPath,
    handleRemoveProject,
    handleSetPrimaryProject,
    handleArchiveTopic,
    handleArchiveTagBranch,
    handleUnarchiveTopic,
    handleUnarchiveTopicsBatch,
    handleSpawnSubtopic,
    handleNewTopicWithTag,
    handleDeleteTopicPermanently,
  };
}
