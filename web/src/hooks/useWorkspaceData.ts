import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  api,
  type Agent,
  type Approval,
  type GroupResult,
  type PaseoSchedulePreview,
  type Project,
  type Schedule,
  type Topic,
  type Work,
} from "../lib/api";
import type { FocusContext } from "../lib/notifications";
import { collectActiveScheduleTopicIds } from "../lib/scheduleTopics";
import { upsertActiveTopic } from "../lib/topicFilter";

export interface UseWorkspaceDataOptions {
  activeTopicId: string | null;
  creatingNewTopic: boolean;
  activeTopicIdRef: React.RefObject<string | null>;
  creatingNewTopicRef: React.RefObject<boolean>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>;
  getCurrentFocusContext: () => FocusContext;
}

function useTopicReadState(params: {
  activeTopicIdRef: React.RefObject<string | null>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  getCurrentFocusContext: () => FocusContext;
}) {
  const { activeTopicIdRef, setTopics, getCurrentFocusContext } = params;
  const [manuallyUnreadTopicId, setManuallyUnreadTopicId] = useState<string | null>(null);
  const manuallyUnreadTopicIdRef = useRef<string | null>(null);

  const handleMarkTopicUnread = useCallback(
    async (t: Topic) => {
      if (t.id === activeTopicIdRef.current) {
        manuallyUnreadTopicIdRef.current = t.id;
        setManuallyUnreadTopicId(t.id);
      }
      try {
        const updated = await api.markTopicUnread(t.id);
        setTopics((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      } catch {
        if (manuallyUnreadTopicIdRef.current === t.id) {
          manuallyUnreadTopicIdRef.current = null;
          setManuallyUnreadTopicId(null);
        }
      }
    },
    [activeTopicIdRef, setTopics],
  );

  const handleMarkTopicRead = useCallback(async (t: Topic) => {
    if (manuallyUnreadTopicIdRef.current === t.id) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
    try {
      const updated = await api.markTopicRead(t.id);
      setTopics((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch {
      // ignore transient read-sync errors
    }
  }, [setTopics]);

  const markReadIfVisible = useCallback(
    (topicId: string, upToSeq?: number) => {
      if (manuallyUnreadTopicIdRef.current === topicId) return;
      const ctx = getCurrentFocusContext();
      if (!ctx.windowFocused || ctx.viewedTopicId !== topicId) return;
      void api
        .markTopicRead(topicId, upToSeq)
        .then((updated) => {
          setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
        })
        .catch(() => {
          // ignore transient read-sync errors
        });
    },
    [getCurrentFocusContext, setTopics],
  );

  const clearManualUnread = useCallback(() => {
    if (manuallyUnreadTopicIdRef.current !== null) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
  }, []);

  return {
    manuallyUnreadTopicId,
    clearManualUnread,
    handleMarkTopicUnread,
    handleMarkTopicRead,
    markReadIfVisible,
  };
}

function useExternalTopicAndTitles(params: {
  activeTopicId: string | null;
  creatingNewTopic: boolean;
  topics: Topic[];
  archivedTopics: Topic[];
  topicsLoaded: boolean;
  topicsRef: React.RefObject<Topic[]>;
  externalTopic: Topic | null;
  externalTopicRef: React.RefObject<Topic | null>;
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
}) {
  const {
    activeTopicId, creatingNewTopic, topics, archivedTopics, topicsLoaded,
    topicsRef, externalTopic, externalTopicRef, setTopics, setExternalTopic, setActiveTopicId,
  } = params;
  const [extraTopicTitles, setExtraTopicTitles] = useState<Record<string, string>>({});
  const fetchedTopicTitleIdsRef = useRef<Set<string>>(new Set());

  // Load topic metadata directly when viewing an archived topic (not in active sidebar list).
  useEffect(() => {
    if (!activeTopicId || creatingNewTopic || !topicsLoaded) return;
    if (topics.some((t) => t.id === activeTopicId)) {
      setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
      return;
    }
    if (externalTopicRef.current?.id === activeTopicId) return;
    let cancelled = false;
    void api
      .getTopic(activeTopicId)
      .then((res) => {
        if (cancelled) return;
        if (res.topic.archived) {
          setExternalTopic(res.topic);
        } else {
          setExternalTopic(null);
          setTopics((prev) => upsertActiveTopic(prev, res.topic));
        }
      })
      .catch((err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 404) {
          setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
          setActiveTopicId((curr) =>
            curr !== activeTopicId ? curr : (topicsRef.current.find((t) => t.id !== activeTopicId)?.id ?? null),
          );
        }
      });
    return () => { cancelled = true; };
  }, [activeTopicId, creatingNewTopic, topics, topicsLoaded, setActiveTopicId, setExternalTopic, setTopics, externalTopicRef, topicsRef]);

  const topicTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, title] of Object.entries(extraTopicTitles)) if (title) map.set(id, title);
    for (const t of archivedTopics) if (t.title) map.set(t.id, t.title);
    for (const t of topics) if (t.title) map.set(t.id, t.title);
    if (externalTopic?.title) map.set(externalTopic.id, externalTopic.title);
    return map;
  }, [extraTopicTitles, archivedTopics, topics, externalTopic]);

  const ensureTopicTitles = useCallback((ids: readonly string[]) => {
    for (const rawId of ids) {
      const id = rawId.trim();
      if (!id || fetchedTopicTitleIdsRef.current.has(id)) continue;
      fetchedTopicTitleIdsRef.current.add(id);
      void api
        .getTopic(id)
        .then((res) => {
          const title = res.topic?.title?.trim();
          if (title) setExtraTopicTitles((prev) => (prev[id] === title ? prev : { ...prev, [id]: title }));
        })
        .catch(() => {
          // keep marked as attempted so missing/deleted topic IDs never refetch in a loop
        });
    }
  }, []);

  return { topicTitles, ensureTopicTitles };
}

function useWorkspaceSecondaryResources(
  setActiveWorkId: React.Dispatch<React.SetStateAction<string | null>>,
) {
  const [works, setWorks] = useState<Work[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<Approval[]>([]);
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [paseoAvailable, setPaseoAvailable] = useState<PaseoSchedulePreview[]>([]);
  const [schedulesRevision, setSchedulesRevision] = useState(0);

  const refreshWorks = useCallback(async () => {
    setWorks((await api.listWorks()).works ?? []);
  }, []);

  const refreshSchedules = useCallback(async () => {
    try {
      const res = await api.listSchedules();
      setSchedules(res.schedules ?? []);
      setPaseoAvailable(res.paseoAvailable ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshInbox = useCallback(async () => {
    try {
      const snap = await api.getInbox();
      setPendingApprovals(snap.pendingApprovals ?? []);
      setHandledApprovals(snap.handledApprovals ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const upsertApproval = useCallback((a: Approval) => {
    if (a.status === "pending") {
      setPendingApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)]);
      setHandledApprovals((prev) => prev.filter((item) => item.id !== a.id));
    } else {
      setPendingApprovals((prev) => prev.filter((item) => item.id !== a.id));
      setHandledApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)].slice(0, 100));
    }
  }, []);

  const upsertWork = useCallback((w: Work) => {
    setWorks((prev) => [w, ...prev.filter((item) => item.id !== w.id)]);
  }, []);

  const removeWork = useCallback(
    (workId: string) => {
      setWorks((prev) => prev.filter((item) => item.id !== workId));
      setActiveWorkId((curr) => (curr === workId ? null : curr));
    },
    [setActiveWorkId],
  );

  const schedulesActiveCount = useMemo(() => schedules.filter((s) => s.enabled).length, [schedules]);
  const schedulesRunning = useMemo(() => schedules.some((s) => s.lastStatus === "running"), [schedules]);
  const activeScheduleTopicIds = useMemo(() => collectActiveScheduleTopicIds(schedules), [schedules]);

  return {
    works, refreshWorks, upsertWork, removeWork,
    pendingApprovals, handledApprovals, refreshInbox, upsertApproval,
    schedules, paseoAvailable, schedulesRevision, setSchedulesRevision,
    refreshSchedules, schedulesActiveCount, schedulesRunning, activeScheduleTopicIds,
  };
}

function applyProjectGroupToTopics(
  list: Topic[],
  project: Project,
  changes: Map<string, string | undefined>,
): Topic[] {
  return list.map((t) =>
    t.projects[0]?.id === project.id
      ? { ...t, projects: [project, ...t.projects.slice(1)], groupName: changes.get(t.id) ?? t.groupName }
      : t,
  );
}

function indexKnownTopicsAndPingNotes(
  list: Topic[],
  lastPingNoteByTopic: Map<string, string>,
): Map<string, Topic> {
  const map = new Map<string, Topic>();
  for (const t of list) {
    map.set(t.id, t);
    if (t.needsReplyNote) lastPingNoteByTopic.set(t.id, t.needsReplyNote.trim());
    else lastPingNoteByTopic.delete(t.id);
  }
  return map;
}

export function useWorkspaceData({
  activeTopicId,
  creatingNewTopic,
  activeTopicIdRef,
  creatingNewTopicRef,
  setActiveTopicId,
  setActiveWorkId,
  getCurrentFocusContext,
}: UseWorkspaceDataOptions) {
  const [agents, setAgents] = useState<Agent[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [topicsLoaded, setTopicsLoaded] = useState(false);
  const [externalTopic, setExternalTopic] = useState<Topic | null>(null);

  const externalTopicRef = useRef<Topic | null>(externalTopic);
  externalTopicRef.current = externalTopic;
  const topicsRef = useRef<Topic[]>(topics);
  topicsRef.current = topics;
  const knownTopicsRef = useRef<Map<string, Topic>>(new Map());
  const initialTopicsSeededRef = useRef(false);
  const suppressedStopUntilRef = useRef<Map<string, number>>(new Map());
  const lastPingNoteByTopicRef = useRef<Map<string, string>>(new Map());

  const refreshAgents = useCallback(async (nextAgents?: Agent[]) => {
    setAgents(nextAgents ?? (await api.listAgents()));
  }, []);

  const applyGroups = useCallback((result: Project | GroupResult) => {
    const project = "project" in result ? result.project : result;
    const changes = new Map(
      ("updatedTopics" in result ? result.updatedTopics : []).map((t) => [t.topicId, t.groupName]),
    );
    setProjects((prev) => prev.map((p) => (p.id === project.id ? { ...project, autoGroupEnabled: p.autoGroupEnabled } : p)));
    setTopics((prev) => applyProjectGroupToTopics(prev, project, changes));
    setArchivedTopics((prev) => applyProjectGroupToTopics(prev, project, changes));
  }, []);

  const refreshProjects = useCallback(async () => {
    setProjects(await api.listProjects());
  }, []);

  const refreshTopics = useCallback(async (onFailure?: (error: unknown) => void) => {
    try {
      const [list, archivedList] = await Promise.all([
        api.listTopics(),
        api.listTopics({ archived: "only" }).catch(() => [] as Topic[]),
      ]);
      knownTopicsRef.current = indexKnownTopicsAndPingNotes(list, lastPingNoteByTopicRef.current);
      initialTopicsSeededRef.current = true;
      setTopics(list);
      setArchivedTopics(archivedList);
      setActiveTopicId((prev) => (prev || creatingNewTopicRef.current ? prev : (list[0]?.id ?? null)));
      setTopicsLoaded(true);
    } catch (error) {
      onFailure?.(error);
      // Keep topicsLoaded unchanged on transient startup/restart errors.
    }
  }, [creatingNewTopicRef, setActiveTopicId]);

  const updateKnownTopic = useCallback((updated: Topic) => {
    knownTopicsRef.current.set(updated.id, updated);
    if (!(updated.needsReplyNote ?? "").trim()) lastPingNoteByTopicRef.current.delete(updated.id);
    if (updated.archived) {
      setTopics((prev) => prev.filter((t) => t.id !== updated.id));
      setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
    } else {
      setTopics((prev) => upsertActiveTopic(prev, updated));
      setExternalTopic((prev) => (prev?.id === updated.id ? null : prev));
    }
  }, []);

  const secondary = useWorkspaceSecondaryResources(setActiveWorkId);
  const { topicTitles, ensureTopicTitles } = useExternalTopicAndTitles({
    activeTopicId, creatingNewTopic, topics, archivedTopics, topicsLoaded,
    topicsRef, externalTopic, externalTopicRef, setTopics, setExternalTopic, setActiveTopicId,
  });
  const readState = useTopicReadState({ activeTopicIdRef, setTopics, getCurrentFocusContext });

  return {
    agents, setAgents, refreshAgents, projects, setProjects, refreshProjects, applyGroups,
    topics, setTopics, archivedTopics, setArchivedTopics, topicsLoaded, externalTopic,
    setExternalTopic, externalTopicRef, topicsRef, knownTopicsRef, initialTopicsSeededRef,
    suppressedStopUntilRef, lastPingNoteByTopicRef, refreshTopics, updateKnownTopic,
    ...secondary, topicTitles, ensureTopicTitles, ...readState,
  };
}
