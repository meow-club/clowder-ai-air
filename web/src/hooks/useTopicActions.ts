import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  isCompanionDailyTopic,
  type Project,
  type Topic,
  type Work,
  type WorkVersion,
} from "../lib/api";
import { NEW_TOPIC_DRAFT_KEY, deleteTopicDraft, insertDraftInlineTokens } from "../lib/draftStore";
import { tr } from "../lib/i18n";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import {
  beginReorderAttempt,
  createReorderRollbackTracker,
  restoreTopicSortOrders,
  settleReorderFailure,
  settleReorderSuccess,
} from "../lib/sidebarView";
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
  removeTopicApprovals?: (topicId: string) => void;
  openTopicById: (id: string) => void;
  removeTopicWorkbenchState: (topicId: string) => void;
  onFocusComposer: () => void;
  onStartNewTopicDraft: () => void;
  onCloseInboxAndSettings: () => void;
}

function useTopicProjectActions(params: {
  activeTopic: Topic | null;
  refreshProjects: () => Promise<void>;
  refreshTopics: () => Promise<void>;
  updateKnownTopic: (updated: Topic) => void;
}) {
  const { activeTopic, refreshProjects, refreshTopics, updateKnownTopic } = params;

  const handleRegisterProjectPath = useCallback(
    async (dirPath: string): Promise<Project> => {
      const p = await api.createProject({ path: dirPath });
      await refreshProjects();
      return p;
    },
    [refreshProjects],
  );

  const handleDeleteProject = useCallback(
    async (project: Project): Promise<void> => {
      await api.deleteProject(project.id);
      await Promise.all([refreshProjects(), refreshTopics()]);
    },
    [refreshProjects, refreshTopics],
  );

  const handleAttachRefProject = async (projectId: string) => {
    if (!activeTopic || activeTopic.projects.some((p) => p.id === projectId)) return;
    const nextIds = [...activeTopic.projects.map((p) => p.id), projectId];
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: nextIds }));
  };

  const handleAttachRefPath = async (dirPath: string) => {
    if (!activeTopic) return;
    const p = await handleRegisterProjectPath(dirPath);
    if (activeTopic.projects.some((x) => x.id === p.id)) return;
    const nextIds = [...activeTopic.projects.map((x) => x.id), p.id];
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: nextIds }));
  };

  const handleRemoveProject = async (projectId: string) => {
    if (!activeTopic) return;
    const nextIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: nextIds }));
  };

  const handleSetPrimaryProject = async (projectId: string) => {
    if (!activeTopic || activeTopic.projects[0]?.id === projectId) return;
    const restIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    updateKnownTopic(await api.setTopicProjects(activeTopic.id, { projectIds: [projectId, ...restIds] }));
  };

  return {
    handleRegisterProjectPath,
    handleDeleteProject,
    handleAttachRefProject,
    handleAttachRefPath,
    handleRemoveProject,
    handleSetPrimaryProject,
  };
}

interface TopicLifecycleActionsParams {
  activeTopicId: string | null;
  topics: Topic[];
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  updateKnownTopic: (updated: Topic) => void;
  refreshTopics: () => Promise<void>;
  removeTopicApprovals?: (topicId: string) => void;
  openTopicById: (id: string) => void;
  removeTopicWorkbenchState: (topicId: string) => void;
  showArchiveToast: (topicIds: string[], label: string) => void;
  setArchiveToast: React.Dispatch<React.SetStateAction<{ topicIds: string[]; label: string } | null>>;
}

function formatArchiveToastLabel(title: string, extraCount: number): string {
  if (extraCount <= 0) return tr(`已归档「${title}」`, `Archived "${title}"`);
  return tr(
    `已归档「${title}」及 ${extraCount} 个子话题`,
    `Archived "${title}" and ${extraCount} ${extraCount === 1 ? "subtopic" : "subtopics"}`,
  );
}

export function purgeDeletedTopicLocalCaches(topicId: string) {
  deleteCached(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`);
  deleteCached(`${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`);
  deleteTopicScrollSnapshot(topicId);
  deleteTopicDraft(topicId);
}

function useTopicLifecycleActions(params: TopicLifecycleActionsParams) {
  const {
    activeTopicId, topics, setTopics, setExternalTopic, setActiveTopicId,
    updateKnownTopic, refreshTopics, removeTopicApprovals, openTopicById, removeTopicWorkbenchState,
    showArchiveToast, setArchiveToast,
  } = params;

  const handleArchiveTopic = async (topic: Topic) => {
    const res = await api.archiveTopicSubtree(topic.id);
    const archivedSet = new Set(res.archivedIds.length > 0 ? res.archivedIds : [topic.id]);
    const remaining = topics.filter((t) => !archivedSet.has(t.id));
    if (activeTopicId && archivedSet.has(activeTopicId)) {
      setExternalTopic(null);
      setActiveTopicId(remaining[0]?.id ?? null);
    }
    showArchiveToast(Array.from(archivedSet), formatArchiveToastLabel(topic.title, Math.max(0, archivedSet.size - 1)));
    await refreshTopics();
  };

  const handleUnarchiveTopic = async (topicId: string, selectAfter = false) => {
    const restored = await api.updateTopic(topicId, { archived: false });
    updateKnownTopic(restored);
    setArchiveToast((prev) => (prev?.topicIds.includes(topicId) ? null : prev));
    if (selectAfter) openTopicById(restored.id);
    await refreshTopics();
  };

  const handleUnarchiveTopicsBatch = async (topicIds: string[], selectFirst = false) => {
    if (topicIds.length === 0) {
      setArchiveToast(null);
      return;
    }
    const restored = await api.unarchiveTopicsBatch(topicIds);
    for (const tp of restored) updateKnownTopic(tp);
    setArchiveToast(null);
    if (selectFirst && restored.length > 0) openTopicById(restored[0].id);
    await refreshTopics();
  };

  const handleSpawnSubtopic = async (
    sourceTopic: Topic,
    opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string },
  ) => {
    const parent = opts?.parentTopic ?? sourceTopic;
    if (isCompanionDailyTopic(parent)) return;
    const title = opts?.title?.trim() || tr("新子话题", "New subtopic");
    const res = await api.spawnSubtopic(parent.id, {
      title, autoTitle: true, sourceMessageId: opts?.sourceMessageId,
    });
    updateKnownTopic(res.topic);
    await refreshTopics();
    openTopicById(res.topic.id);
  };

  const handleDetachTopic = async (topic: Topic) => {
    updateKnownTopic(await api.setTopicParent(topic.id, ""));
    await refreshTopics();
  };

  const handleDeleteTopicPermanently = async (topicId: string) => {
    await api.deleteTopic(topicId);
    purgeDeletedTopicLocalCaches(topicId);
    removeTopicWorkbenchState(topicId);
    removeTopicApprovals?.(topicId);
    setArchiveToast((prev) => (prev?.topicIds.includes(topicId) ? null : prev));
    setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
    setTopics((prev) => {
      const next = prev.filter((t) => t.id !== topicId);
      setActiveTopicId((curr) => (curr === topicId ? next[0]?.id ?? null : curr));
      return next;
    });
    await refreshTopics();
  };

  return {
    handleArchiveTopic, handleUnarchiveTopic, handleUnarchiveTopicsBatch,
    handleSpawnSubtopic, handleDetachTopic, handleDeleteTopicPermanently,
  };
}

function useTopicFeedbackAndQuoteActions({
  openTopicById,
  onFocusComposer,
  onStartNewTopicDraft,
  onCloseInboxAndSettings,
  updateKnownTopic,
  refreshTopics,
}: Pick<
  UseTopicActionsOptions,
  | "openTopicById"
  | "onFocusComposer"
  | "onStartNewTopicDraft"
  | "onCloseInboxAndSettings"
  | "updateKnownTopic"
  | "refreshTopics"
>) {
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
    async ({ agentId, title, prompt }: { agentId: string; title: string; prompt: string }) => {
      const created = await api.createTopic({ title, pinned: false, leadAgentId: agentId, preferredAgentIds: [agentId] });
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

  return { handleQuoteWork, handleFeedbackOpenTopic, handleFeedbackCreateAnalysisTopic };
}

export function useTopicActions(options: UseTopicActionsOptions) {
  const {
    activeTopic, activeTopicId, topics, topicsRef, knownTopicsRef,
    setTopics, setExternalTopic, setActiveTopicId, updateKnownTopic,
    refreshTopics, refreshProjects, removeTopicApprovals, openTopicById, removeTopicWorkbenchState,
  } = options;
  const [archiveToast, setArchiveToast] = useState<{ topicIds: string[]; label: string } | null>(null);
  const archiveToastTimerRef = useRef<number | null>(null);
  const reorderTrackerRef = useRef(createReorderRollbackTracker());

  const showArchiveToast = useCallback((topicIds: string[], label: string) => {
    if (archiveToastTimerRef.current !== null) window.clearTimeout(archiveToastTimerRef.current);
    setArchiveToast({ topicIds, label });
    archiveToastTimerRef.current = window.setTimeout(() => {
      setArchiveToast(null);
      archiveToastTimerRef.current = null;
    }, 5500);
  }, []);

  useEffect(() => {
    return () => {
      if (archiveToastTimerRef.current !== null) window.clearTimeout(archiveToastTimerRef.current);
    };
  }, []);

  const handleReorderTopics = useCallback(
    async (reorderedMainIds: string[]): Promise<boolean> => {
      const tracker = reorderTrackerRef.current;
      const seq = beginReorderAttempt(tracker, topicsRef.current);
      const fullOrder = applyManualTopicOrder(topicsRef.current, reorderedMainIds);
      const rankMap = new Map(fullOrder.map((id, idx) => [id, idx + 1]));
      setTopics((prev) =>
        [...prev]
          .map((t) => (rankMap.has(t.id) ? { ...t, sortOrder: rankMap.get(t.id)! } : t))
          .sort(compareTopics),
      );
      try {
        const saved = await api.reorderTopics(fullOrder);
        if (!settleReorderSuccess(tracker, seq, saved)) return true;
        for (const t of saved) knownTopicsRef.current.set(t.id, t);
        setTopics(saved);
        return true;
      } catch {
        const rollback = settleReorderFailure(tracker, seq);
        if (!rollback) return true;
        setTopics((prev) => restoreTopicSortOrders(prev, rollback));
        void refreshTopics();
        return false;
      }
    },
    [refreshTopics, topicsRef, knownTopicsRef, setTopics],
  );

  const feedbackAndQuote = useTopicFeedbackAndQuoteActions(options);
  const projectActions = useTopicProjectActions({
    activeTopic, refreshProjects, refreshTopics, updateKnownTopic,
  });
  const lifecycleActions = useTopicLifecycleActions({
    activeTopicId, topics, setTopics, setExternalTopic, setActiveTopicId,
    updateKnownTopic, refreshTopics, removeTopicApprovals, openTopicById, removeTopicWorkbenchState,
    showArchiveToast, setArchiveToast,
  });

  return {
    archiveToast,
    handleReorderTopics,
    ...feedbackAndQuote,
    ...projectActions,
    ...lifecycleActions,
  };
}
