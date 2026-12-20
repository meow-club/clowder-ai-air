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
  writeCollapsedProjectIds,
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
  ancestorTagPathsForTopic,
  buildSidebarTreeRows,
  type SidebarTagRow,
  type SidebarTopUnit,
} from "../../lib/topicTags";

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
  const [collapsedTagPaths, setCollapsedTagPaths] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem("clowder.collapsedTagPaths.v1");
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

  const toggleTagCollapsed = useCallback((tagPath: string) => {
    setCollapsedTagPaths((prev) => {
      const next = { ...prev, [tagPath]: !prev[tagPath] };
      try {
        window.localStorage.setItem("clowder.collapsedTagPaths.v1", JSON.stringify(next));
      } catch {
        // ignore storage quota errors
      }
      return next;
    });
  }, []);

  const filterActive = hasActiveTopicFilter(filter);
  const archivedOnly = filter.status === "archived";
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

  const useProjectGroups = viewPrefs.groupBy === "project";
  const projectGroups = useMemo(() => {
    if (!useProjectGroups) return [];
    return buildSidebarProjectGroups(filteredItems, {
      projects,
      hideEmpty: filterActive || !!query.trim(),
      sortBy: viewPrefs.sortBy,
      projectOrder,
      collapsedProjectIds,
      collapsedTagPaths,
      activeTopicId,
    });
  }, [
    useProjectGroups,
    projects,
    filterActive,
    query,
    filteredItems,
    viewPrefs.sortBy,
    projectOrder,
    collapsedProjectIds,
    collapsedTagPaths,
    activeTopicId,
  ]);

  const useTagTree = !useProjectGroups && !filterActive && !query.trim();
  const builtTree = useMemo(() => {
    if (!useTagTree) {
      return {
        hasTaggedTopics: false,
        units: [] as SidebarTopUnit[],
        rows: [] as SidebarTagRow[],
        untaggedTopics: mainList,
      };
    }
    return buildSidebarTreeRows(filteredItems, collapsedTagPaths, activeTopicId, {
      sortBy: viewPrefs.sortBy,
    });
  }, [useTagTree, filteredItems, mainList, collapsedTagPaths, activeTopicId, viewPrefs.sortBy]);

  useEffect(() => {
    if (!activeTopicId) return;
    const active =
      topics.find((t) => t.id === activeTopicId) ??
      archivedTopics.find((t) => t.id === activeTopicId);
    if (!active) return;

    if (useProjectGroups) {
      const pid = getPrimaryProjectId(active);
      setCollapsedProjectIds((prev) => {
        const key = pid + "::" + (active.groupName ?? "");
        if (!prev[pid] && !prev[key]) return prev;
        const next = { ...prev, [pid]: false, [key]: false };
        writeCollapsedProjectIds(next);
        return next;
      });
    }

    if (!active.tags?.length) return;
    const toExpand = ancestorTagPathsForTopic(active);
    if (toExpand.length === 0) return;
    setCollapsedTagPaths((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const p of toExpand) {
        if (next[p]) {
          next[p] = false;
          changed = true;
        }
      }
      if (!changed) return prev;
      try {
        window.localStorage.setItem("clowder.collapsedTagPaths.v1", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, [activeTopicId, useProjectGroups, topics, archivedTopics]);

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

  return {
    query,
    setQuery,
    filter,
    filterActive,
    archivedOnly,
    dragGuard,
    viewPrefs,
    setProjectOrder,
    collapsedProjectIds,
    handleChangeGroupBy,
    handleChangeSortBy,
    toggleProjectCollapsed,
    expandProjectSection,
    toggleTagCollapsed,
    pool,
    mainList,
    useProjectGroups,
    projectGroups,
    useTagTree,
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
