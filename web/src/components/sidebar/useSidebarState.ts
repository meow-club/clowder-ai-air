import { useCallback, useEffect, useMemo, useState } from "react";
import type { Agent, Project, Topic } from "../../lib/api";
import {
  buildSidebarProjectGroups,
  canDragProjectGroups,
  getPrimaryProjectId,
  NO_PROJECT_GROUP_ID,
  readCollapsedProjectIds,
  readSidebarProjectOrder,
  readSidebarViewPrefs,
  shouldShowPinnedOriginHint,
  splitPinnedTopics,
  writeCollapsedProjectIds,
  writeSidebarProjectOrder,
  writeSidebarViewPrefs,
  type SidebarViewPrefs,
  type TopicGroupBy,
} from "../../lib/sidebarView";
import {
  collectFilterProjects,
  compareTopicsBySort,
  computeTopicStatusCounts,
  EMPTY_TOPIC_FILTER,
  filterTopics,
  hasActiveTopicFilter,
  type TopicFilterState,
  type TopicSortBy,
  type TopicStatusFilter,
} from "../../lib/topicFilter";
import {
  ancestorTopicIdsForTopic,
  buildSidebarTreeRows,
  type SidebarTopUnit,
  type SidebarTreeRow,
} from "../../lib/topicTree";

function useActiveTopicExpansion({
  activeTopicId,
  topics,
  archivedTopics,
  useProjectGroups,
  setCollapsedProjectIds,
  setCollapsedParentIds,
}: {
  activeTopicId: string | null;
  topics: Topic[];
  archivedTopics: Topic[];
  useProjectGroups: boolean;
  setCollapsedProjectIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  setCollapsedParentIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
}) {
  const activeMeta = useMemo(() => {
    if (!activeTopicId) {
      return { pinned: false, projectId: "", groupName: "", ancestorsKey: "" };
    }
    const active =
      topics.find((t) => t.id === activeTopicId) ??
      archivedTopics.find((t) => t.id === activeTopicId);
    if (!active) {
      return { pinned: false, projectId: "", groupName: "", ancestorsKey: "" };
    }
    const ancestors = active.sourceTopicId ? ancestorTopicIdsForTopic(active, topics) : [];
    return {
      pinned: Boolean(active.pinned && !active.archived),
      projectId: getPrimaryProjectId(active),
      groupName: active.groupName ?? "",
      ancestorsKey: ancestors.join(","),
    };
  }, [activeTopicId, topics, archivedTopics]);

  useEffect(() => {
    if (!activeTopicId || activeMeta.pinned || !activeMeta.projectId) return;

    if (useProjectGroups) {
      const pid = activeMeta.projectId;
      const key = pid + "::" + activeMeta.groupName;
      setCollapsedProjectIds((prev) => {
        if (!prev[pid] && !prev[key]) return prev;
        const next = { ...prev, [pid]: false, [key]: false };
        writeCollapsedProjectIds(next);
        return next;
      });
    }

    if (!activeMeta.ancestorsKey) return;
    const toExpand = activeMeta.ancestorsKey.split(",").filter(Boolean);
    if (toExpand.length === 0) return;
    setCollapsedParentIds((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of toExpand) {
        if (next[id]) {
          next[id] = false;
          changed = true;
        }
      }
      if (!changed) return prev;
      try {
        window.localStorage.setItem("clowder.collapsedParentIds.v1", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, [
    activeTopicId,
    activeMeta.pinned,
    activeMeta.projectId,
    activeMeta.groupName,
    activeMeta.ancestorsKey,
    useProjectGroups,
    setCollapsedProjectIds,
    setCollapsedParentIds,
  ]);

  return activeMeta.pinned;
}

export function useSidebarState({
  projects,
  topics,
  archivedTopics,
  agents,
  activeTopicId,
  companionTopicId,
}: {
  projects: Project[];
  topics: Topic[];
  archivedTopics: Topic[];
  agents: Agent[];
  activeTopicId: string | null;
  companionTopicId: string;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TopicFilterState>(EMPTY_TOPIC_FILTER);
  const [viewPrefs, setViewPrefs] = useState<SidebarViewPrefs>(() => readSidebarViewPrefs());
  const [projectOrder, setProjectOrder] = useState<string[]>(() => readSidebarProjectOrder());
  const [collapsedProjectIds, setCollapsedProjectIds] = useState<Record<string, boolean>>(() =>
    readCollapsedProjectIds(),
  );
  const [collapsedParentIds, setCollapsedParentIds] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem("clowder.collapsedParentIds.v1");
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });

  const handleChangeGroupBy = useCallback((groupBy: TopicGroupBy) => {
    setViewPrefs((prev) => {
      if (prev.groupBy === groupBy) return prev;
      const next = { ...prev, groupBy };
      writeSidebarViewPrefs(next);
      return next;
    });
  }, []);

  const handleChangeSortBy = useCallback((sortBy: TopicSortBy) => {
    setViewPrefs((prev) => {
      if (prev.sortBy === sortBy) return prev;
      const next = { ...prev, sortBy };
      writeSidebarViewPrefs(next);
      return next;
    });
  }, []);

  const toggleProjectCollapsed = useCallback((projectId: string) => {
    setCollapsedProjectIds((prev) => {
      const next = { ...prev, [projectId]: !prev[projectId] };
      writeCollapsedProjectIds(next);
      return next;
    });
  }, []);

  const expandProjectSection = useCallback((projectId: string, sectionName: string) => {
    setCollapsedProjectIds((prev) => {
      const next = { ...prev, [projectId]: false, [projectId + "::" + sectionName]: false };
      writeCollapsedProjectIds(next);
      return next;
    });
  }, []);

  const toggleParentCollapsed = useCallback((parentId: string) => {
    setCollapsedParentIds((prev) => {
      const next = { ...prev, [parentId]: !prev[parentId] };
      try {
        window.localStorage.setItem("clowder.collapsedParentIds.v1", JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }, []);

  const filterActive = hasActiveTopicFilter(filter);
  const archivedOnly = filter.status === "archived";
  const pinnedOnly = filter.status === "pinned";
  const dragGuard = useMemo(
    () => ({ filterActive, query, archivedOnly }),
    [filterActive, query, archivedOnly],
  );

  const { pool, items: filteredItems } = useMemo(
    () => filterTopics(topics, archivedTopics, query, filter, companionTopicId),
    [topics, archivedTopics, query, filter, companionTopicId],
  );

  const mainList = useMemo(
    () => [...filteredItems].sort((a, b) => compareTopicsBySort(a, b, viewPrefs.sortBy)),
    [filteredItems, viewPrefs.sortBy],
  );

  const { pinnedItems, regularItems } = useMemo(() => {
    if (archivedOnly) {
      return { pinnedItems: [] as Topic[], regularItems: mainList };
    }
    return splitPinnedTopics(mainList, viewPrefs.sortBy, { alreadySorted: true });
  }, [archivedOnly, mainList, viewPrefs.sortBy]);

  const showPinnedOrigin = useMemo(
    () => shouldShowPinnedOriginHint(pinnedItems),
    [pinnedItems],
  );

  const useProjectGroups = viewPrefs.groupBy === "project" && !pinnedOnly && !archivedOnly;
  const projectGroups = useMemo(() => {
    if (!useProjectGroups) return [];
    return buildSidebarProjectGroups(regularItems, {
      projects,
      pinnedTopics: pinnedItems,
      hideEmpty: filterActive || !!query.trim(),
      sortBy: viewPrefs.sortBy,
      projectOrder,
      collapsedProjectIds,
      collapsedParentIds,
      activeTopicId,
    });
  }, [
    useProjectGroups,
    projects,
    pinnedItems,
    filterActive,
    query,
    regularItems,
    viewPrefs.sortBy,
    projectOrder,
    collapsedProjectIds,
    collapsedParentIds,
    activeTopicId,
  ]);

  const useTopicTree = !useProjectGroups && !filterActive && !query.trim() && !pinnedOnly && !archivedOnly;
  const builtTree = useMemo(() => {
    if (!useTopicTree) {
      return {
        hasTreeBranches: false,
        units: [] as SidebarTopUnit[],
        rows: [] as SidebarTreeRow[],
      };
    }
    return buildSidebarTreeRows(regularItems, collapsedParentIds, activeTopicId, {
      sortBy: viewPrefs.sortBy,
    });
  }, [useTopicTree, regularItems, collapsedParentIds, activeTopicId, viewPrefs.sortBy]);

  const activePinned = useActiveTopicExpansion({
    activeTopicId,
    topics,
    archivedTopics,
    useProjectGroups,
    setCollapsedProjectIds,
    setCollapsedParentIds,
  });

  const draggableProjectIds = useMemo(
    () =>
      canDragProjectGroups(viewPrefs, dragGuard)
        ? projectGroups.filter((g) => g.id !== NO_PROJECT_GROUP_ID).map((g) => g.id)
        : [],
    [viewPrefs, dragGuard, projectGroups],
  );
  const canDragProjectsNow = draggableProjectIds.length > 1;

  const statusCounts = useMemo(
    () => computeTopicStatusCounts(topics, archivedTopics),
    [topics, archivedTopics],
  );
  const { projects: filterProjects, unassignedCount } = useMemo(
    () => collectFilterProjects(pool),
    [pool],
  );
  const projectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const topic of topics) {
      for (const p of topic.projects) map.set(p.id, p.name);
    }
    for (const topic of archivedTopics) {
      for (const p of topic.projects) {
        if (!map.has(p.id)) map.set(p.id, p.name);
      }
    }
    return map;
  }, [topics, archivedTopics]);

  const agentById = useMemo(() => new Map(agents.map((ag) => [ag.id, ag])), [agents]);

  const toggleStatus = (next: Exclude<TopicStatusFilter, "">) => {
    setFilter((prev) => ({ ...prev, status: prev.status === next ? "" : next }));
  };
  const toggleProject = (projectId: string) => {
    setFilter((prev) => ({
      ...prev,
      projectIds: prev.projectIds.includes(projectId)
        ? prev.projectIds.filter((id) => id !== projectId)
        : [...prev.projectIds, projectId],
    }));
  };
  const toggleAgent = (agentId: string) => {
    setFilter((prev) => ({
      ...prev,
      agentIds: prev.agentIds.includes(agentId)
        ? prev.agentIds.filter((id) => id !== agentId)
        : [...prev.agentIds, agentId],
    }));
  };
  const resetFilters = () => setFilter(EMPTY_TOPIC_FILTER);

  const resetProjectOrder = useCallback(() => {
    setProjectOrder([]);
    writeSidebarProjectOrder([]);
  }, []);

  const hasCustomProjectOrder = projectOrder.length > 0;

  return {
    query,
    setQuery,
    filter,
    filterActive,
    archivedOnly,
    pinnedOnly,
    dragGuard,
    viewPrefs,
    setProjectOrder,
    resetProjectOrder,
    hasCustomProjectOrder,
    collapsedProjectIds,
    collapsedParentIds,
    handleChangeGroupBy,
    handleChangeSortBy,
    toggleProjectCollapsed,
    expandProjectSection,
    toggleParentCollapsed,
    pool,
    mainList,
    pinnedItems,
    regularItems,
    showPinnedOrigin,
    activePinned,
    useProjectGroups,
    projectGroups,
    useTopicTree,
    builtTree,
    draggableProjectIds,
    canDragProjectsNow,
    statusCounts,
    filterProjects,
    unassignedCount,
    projectNameById,
    agentById,
    toggleStatus,
    toggleProject,
    toggleAgent,
    resetFilters,
  };
}
