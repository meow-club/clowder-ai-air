import { useTopicGroups } from "./TopicGroups";
import {
  Archive,
  ArchiveRestore,
  Bell,
  BellOff,
  ChevronRight,
  Clock,
  Folder,
  Inbox,
  Infinity as InfinityIcon,
  Pin,
  Plus,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { Fragment, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { STATUS_META, type Agent, type CompanionSnapshot, type Topic } from "../lib/api";
import { WorkingIndicator } from "./WorkingIndicator";
import { isImeComposing } from "../lib/ime";
import {
  DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  type NewTopicButtonPosition,
} from "../lib/newTopicPrefs";
import {
  buildSidebarProjectGroups,
  canDragProjectGroups,
  canDragUnitInZone,
  collectReorderedTopicIdsForZone,
  computeSidebarViewMenuPosition,
  getPrimaryProjectId,
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  readCollapsedProjectIds,
  readSidebarProjectOrder,
  readSidebarViewPrefs,
  SIDEBAR_VIEW_MENU_WIDTH,
  writeCollapsedProjectIds,
  writeSidebarProjectOrder,
  writeSidebarViewPrefs,
  type SidebarViewMenuPosition,
  type SidebarViewPrefs,
  type TopicGroupBy,
} from "../lib/sidebarView";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { useI18n } from "../lib/i18n";
import {
  collectFilterProjects,
  compareTopicsBySort,
  computeTopicStatusCounts,
  EMPTY_TOPIC_FILTER,
  filterTopics,
  hasActiveTopicFilter,
  movePinnedUnit,
  NO_PROJECT_FILTER,
  type TopicFilterState,
  type TopicSortBy,
  type TopicStatusFilter,
} from "../lib/topicFilter";
import {
  ancestorTagPathsForTopic,
  buildSidebarTreeRows,
  type SidebarTagRow,
  type SidebarTopUnit,
} from "../lib/topicTags";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { SidebarViewMenu, getSortLabel } from "./SidebarViewMenu";
import {
  TopicContextMenu,
  TopicContextToast,
  type TopicContextMenuState,
} from "./TopicContextMenu";
import "./Sidebar.css";

const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

interface SidebarProps {
  onOpenMemberSettings: () => void;
  onGroupsChanged: (result: import("../lib/api").Project | import("../lib/api").GroupResult) => void;
  projects?: import("../lib/api").Project[];
  topics: Topic[];
  archivedTopics?: Topic[];
  agents?: Agent[];
  activeTopicId: string | null;
  chatViewActive?: boolean;
  newTopicActive?: boolean;
  inboxActive?: boolean;
  inboxPendingCount?: number;
  inboxButtonRef?: RefObject<HTMLButtonElement | null>;
  companion?: CompanionSnapshot | null;
  companionTopic?: Topic | null;
  onOpenCompanion?: () => void;
  topicPendingCounts?: Map<string, number>;
  activeScheduleTopicIds?: Set<string>;
  notificationsMuted?: boolean;
  onToggleMute?: () => void;
  onSelectTopic: (id: string) => void;
  onToggleInbox: () => void;
  onNewTopic: () => void;
  onTogglePin: (t: Topic) => void;
  onRenameTopic?: (t: Topic, nextTitle: string) => void | Promise<void>;
  onInsertTopicRef?: (t: Topic) => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  manuallyUnreadTopicId?: string | null;
  onReorderTopics?: (orderedMainIds: string[]) => void;
  onArchiveTopic: (t: Topic) => void;
  onArchiveTagBranch?: (tagPath: string) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onSpawnSubtopic?: (sourceTopic: Topic, tagPath?: string) => void;
  onNewTopicWithTag?: (tagPath: string) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onOpenSearch: (initialQuery?: string) => void;
  archiveToast?: { topicIds: string[]; label: string } | null;
  onUndoArchive?: (topicIds: string[]) => void;
  hideTopSearchBar?: boolean;
  newTopicButtonPosition?: NewTopicButtonPosition;
  width?: number;
}

function getStatusChipMeta(
  status: Exclude<TopicStatusFilter, "">,
  L: <T>(zh: T, en: T) => T,
): { label: string; dot?: string; icon?: "pin" | "archive" } {
  switch (status) {
    case "working":
      return { label: L("干活中", "Working"), dot: "var(--blue)" };
    case "unread":
      return { label: L("未读", "Unread"), dot: "var(--blue)" };
    case "needs_reply":
      return { label: L("待我回复", "Needs reply"), dot: "var(--amber)" };
    case "pinned":
      return { label: L("已置顶", "Pinned"), icon: "pin" };
    case "archived":
      return { label: L("已归档", "Archived"), icon: "archive" };
  }
}

export function Sidebar({
  onOpenMemberSettings,
  onGroupsChanged,
  projects = [],
  topics,
  archivedTopics = [],
  agents = [],
  activeTopicId,
  chatViewActive = true,
  newTopicActive = false,
  inboxActive = false,
  inboxPendingCount = 0,
  inboxButtonRef,
  companion = null,
  companionTopic = null,
  onOpenCompanion,
  topicPendingCounts,
  activeScheduleTopicIds,
  notificationsMuted = false,
  onToggleMute,
  onSelectTopic,
  onToggleInbox,
  onNewTopic,
  onTogglePin,
  onRenameTopic,
  onInsertTopicRef,
  onMarkTopicUnread,
  onMarkTopicRead,
  manuallyUnreadTopicId = null,
  onReorderTopics,
  onArchiveTopic,
  onArchiveTagBranch,
  onUnarchiveTopic,
  onDeleteTopic,
  onSpawnSubtopic,
  onNewTopicWithTag,
  onNewTopicWithProject,
  onOpenSearch,
  archiveToast = null,
  onUndoArchive,
  hideTopSearchBar = false,
  newTopicButtonPosition = DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  width,
}: SidebarProps) {
  const { uiStyle } = useUIStyle();
  const { resolvedLocale, isEn, t, L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TopicFilterState>(EMPTY_TOPIC_FILTER);
  const [filterOpen, setFilterOpen] = useState(false);
  const [popPos, setPopPos] = useState<SidebarViewMenuPosition | null>(null);
  const [ctxMenu, setCtxMenu] = useState<TopicContextMenuState | null>(null);
  const [ctxToast, setCtxToast] = useState<{ text: string; isError?: boolean } | null>(null);
  const ctxToastTimerRef = useRef<number | null>(null);
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCommittedRef = useRef(false);

  const showCtxToast = useCallback((text: string, isError = false) => {
    if (ctxToastTimerRef.current !== null) {
      window.clearTimeout(ctxToastTimerRef.current);
    }
    setCtxToast({ text, isError });
    ctxToastTimerRef.current = window.setTimeout(() => {
      setCtxToast(null);
      ctxToastTimerRef.current = null;
    }, 2200);
  }, []);

  useEffect(() => {
    return () => {
      if (ctxToastTimerRef.current !== null) {
        window.clearTimeout(ctxToastTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!renamingTopicId) return;
    const el = renameInputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, [renamingTopicId]);

  const openTopicContextMenu = useCallback((e: React.MouseEvent, topic: Topic) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ topic, x: e.clientX, y: e.clientY });
  }, []);

  const closeTopicContextMenu = useCallback(() => {
    setCtxMenu(null);
  }, []);

  const startRenameTopic = useCallback((topic: Topic) => {
    renameCommittedRef.current = false;
    setRenamingTopicId(topic.id);
    setRenameDraft(topic.title);
  }, []);

  const cancelRenameTopic = useCallback(() => {
    renameCommittedRef.current = true;
    setRenamingTopicId(null);
  }, []);

  const commitRenameTopic = useCallback(
    (topic: Topic) => {
      if (renameCommittedRef.current) return;
      renameCommittedRef.current = true;
      const next = renameDraft.trim();
      setRenamingTopicId(null);
      if (next && next !== topic.title && onRenameTopic) {
        void onRenameTopic(topic, next);
      }
    },
    [renameDraft, onRenameTopic],
  );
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

  const sidebarRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [draggingZone, setDraggingZone] = useState<string | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const dragStateRef = useRef<{
    kind: "project" | "unit";
    zoneId: string;
    key: string;
    fromIndex: number;
    groupEnd: number;
    dropSlot: number | null;
    startX: number;
    startY: number;
    lastClientY: number;
    active: boolean;
    onCommit: (reorderedSlot: number) => void;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const autoScrollRafRef = useRef<number | null>(null);

  const filterActive = hasActiveTopicFilter(filter);
  const archivedOnly = filter.status === "archived";
  const dragGuard = useMemo(
    () => ({ filterActive, query, archivedOnly }),
    [filterActive, query, archivedOnly],
  );
  const isTopicSelectionAllowed = !newTopicActive && chatViewActive;

  const companionTopicId = companion?.config.topicId || companionTopic?.id || "";
  const { pool, items: filteredItems } = useMemo(
    () => filterTopics(topics, archivedTopics, query, filter, companionTopicId),
    [topics, archivedTopics, query, filter, companionTopicId],
  );
  const companionMainAgent = useMemo(
    () =>
      agents.find((a) => a.id === companion?.config.mainAgentId) ??
      agents.find((a) => a.id === companionTopic?.leadAgentId) ??
      agents[0] ??
      null,
    [agents, companion?.config.mainAgentId, companionTopic?.leadAgentId],
  );
  const companionActive = Boolean(
    isTopicSelectionAllowed && companionTopicId && activeTopicId === companionTopicId,
  );
  const companionUnread = Boolean((companionTopic?.unreadCount ?? 0) > 0 && !companionActive);
  const companionPendingLoops = companion
    ? companion.loops.filter((l) => l.status !== "done").length
    : 0;
  const companionSubText = companion?.organizing
    ? L("正在整理记忆…", "Organizing memories…")
    : companionPendingLoops > 0
      ? L(`${companionPendingLoops} 条挂念待跟进`, `${companionPendingLoops} follow-ups pending`)
      : companion?.config.lastOrganizeSummary || L("平时聊聊天，我来记住你", "Chat anytime — I'll remember");

  const sortedFlatItems = useMemo(
    () => [...filteredItems].sort((a, b) => compareTopicsBySort(a, b, viewPrefs.sortBy)),
    [filteredItems, viewPrefs.sortBy],
  );
  const mainList = sortedFlatItems;

  const manual = useTopicGroups(mainList, pool, projects, {agents, topics: topics.filter(t => t.id !== companionTopicId), onOpenMemberSettings}, onGroupsChanged, id => onNewTopicWithProject ? onNewTopicWithProject(id) : onNewTopic(), (id, name) => {
    setCollapsedProjectIds(prev => {
      const next = {...prev, [id]: false, [id+"::"+name]: false};
      writeCollapsedProjectIds(next);
      return next;
    });
  });
  const useProjectGroups = viewPrefs.groupBy === "project";
  const projectGroups = useMemo(() => {
    if (!useProjectGroups) return [];
    return buildSidebarProjectGroups(filteredItems, {
      projects, hideEmpty: filterActive || !!query.trim(),
      sortBy: viewPrefs.sortBy,
      projectOrder,
      collapsedProjectIds,
      collapsedTagPaths,
      activeTopicId,
    });
  }, [
    useProjectGroups, projects, filterActive, query,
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

  // Auto-expand ancestor tags and primary project when activeTopicId changes.
  useEffect(() => {
    if (!activeTopicId) return;
    const active = topics.find((t) => t.id === activeTopicId) ?? archivedTopics.find(t => t.id === activeTopicId);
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

  // Keep the selected topic row visible inside the sidebar scroll viewport when switching topics.
  useEffect(() => {
    if (!isTopicSelectionAllowed || !activeTopicId) return;
    const raf = window.requestAnimationFrame(() => {
      const container = listRef.current;
      if (!container) return;
      const selected = container.querySelector<HTMLElement>(".topic-row.is-selected");
      if (selected && typeof selected.scrollIntoView === "function") {
        selected.scrollIntoView({ block: "nearest", behavior: "auto" });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [activeTopicId, isTopicSelectionAllowed, useProjectGroups]);

  const onReorderTopicsRef = useRef(onReorderTopics);
  onReorderTopicsRef.current = onReorderTopics;

  const draggableProjectIds = useMemo(
    () =>
      canDragProjectGroups(viewPrefs, dragGuard)
        ? projectGroups.filter((g) => g.id !== NO_PROJECT_GROUP_ID).map((g) => g.id)
        : [],
    [viewPrefs, dragGuard, projectGroups],
  );
  const canDragProjectsNow = draggableProjectIds.length > 1;

  const computeZoneDropSlot = useCallback(
    (clientY: number, zoneId: string, fromIndex: number): { slot: number | null; groupEnd: number } => {
      const container = listRef.current;
      if (!container) return { slot: null, groupEnd: -1 };

      const allEls = Array.from(container.querySelectorAll<HTMLElement>("[data-drag-zone]"));
      const rows = allEls.filter((el) => el.dataset.dragZone === zoneId);
      const groupEnd = rows.length - 1;
      if (groupEnd <= 0) return { slot: null, groupEnd };

      let slot = groupEnd + 1;
      for (let i = 0; i <= groupEnd; i++) {
        const rect = rows[i].getBoundingClientRect();
        if (clientY < rect.top + rect.height / 2) {
          slot = i;
          break;
        }
      }
      if (slot === fromIndex || slot === fromIndex + 1) {
        return { slot: null, groupEnd };
      }
      return { slot, groupEnd };
    },
    [],
  );

  const startZonePointerDrag = useCallback(
    (
      e: React.PointerEvent<HTMLElement>,
      opts: {
        kind: "project" | "unit";
        zoneId: string;
        key: string;
        fromIndex: number;
        totalInZone: number;
        onCommit: (dropSlot: number) => void;
      },
    ) => {
      if (e.button !== 0 || opts.totalInZone <= 1) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, input, .topic-row-actions")) return;

      dragStateRef.current = {
        kind: opts.kind,
        zoneId: opts.zoneId,
        key: opts.key,
        fromIndex: opts.fromIndex,
        groupEnd: opts.totalInZone - 1,
        dropSlot: null,
        startX: e.clientX,
        startY: e.clientY,
        lastClientY: e.clientY,
        active: false,
        onCommit: opts.onCommit,
      };

      const stopAutoScroll = () => {
        if (autoScrollRafRef.current !== null) {
          cancelAnimationFrame(autoScrollRafRef.current);
          autoScrollRafRef.current = null;
        }
      };

      const stepAutoScroll = () => {
        const cur = dragStateRef.current;
        const container = listRef.current;
        if (!cur || !cur.active || !container) {
          autoScrollRafRef.current = null;
          return;
        }
        const rect = container.getBoundingClientRect();
        const edge = 28;
        let delta = 0;
        if (cur.lastClientY < rect.top + edge) {
          delta = -Math.max(2, Math.round(((rect.top + edge - cur.lastClientY) / edge) * 9));
        } else if (cur.lastClientY > rect.bottom - edge) {
          delta = Math.max(2, Math.round(((cur.lastClientY - (rect.bottom - edge)) / edge) * 9));
        }
        if (delta !== 0) {
          const prevScroll = container.scrollTop;
          container.scrollTop += delta;
          if (container.scrollTop !== prevScroll) {
            const { slot, groupEnd } = computeZoneDropSlot(
              cur.lastClientY,
              cur.zoneId,
              cur.fromIndex,
            );
            cur.groupEnd = groupEnd;
            if (slot !== cur.dropSlot) {
              cur.dropSlot = slot;
              setDropSlot(slot);
            }
          }
          autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
        } else {
          autoScrollRafRef.current = null;
        }
      };

      const onMove = (ev: PointerEvent) => {
        const cur = dragStateRef.current;
        if (!cur) return;
        cur.lastClientY = ev.clientY;
        if (!cur.active) {
          if (Math.hypot(ev.clientX - cur.startX, ev.clientY - cur.startY) < 5) {
            return;
          }
          cur.active = true;
          suppressClickRef.current = true;
          document.body.classList.add("is-dragging-topic");
          window.getSelection()?.removeAllRanges();
          setDraggingKey(cur.key);
          setDraggingZone(cur.zoneId);
        }
        const { slot, groupEnd } = computeZoneDropSlot(ev.clientY, cur.zoneId, cur.fromIndex);
        cur.groupEnd = groupEnd;
        if (slot !== cur.dropSlot) {
          cur.dropSlot = slot;
          setDropSlot(slot);
        }
        const container = listRef.current;
        if (container && autoScrollRafRef.current === null) {
          const rect = container.getBoundingClientRect();
          if (ev.clientY < rect.top + 28 || ev.clientY > rect.bottom - 28) {
            autoScrollRafRef.current = requestAnimationFrame(stepAutoScroll);
          }
        }
      };

      const onUp = (ev: PointerEvent) => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        stopAutoScroll();
        document.body.classList.remove("is-dragging-topic");

        const cur = dragStateRef.current;
        dragStateRef.current = null;
        setDraggingKey(null);
        setDraggingZone(null);
        setDropSlot(null);

        if (cur?.active) {
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 0);
          if (ev.type === "pointerup" && cur.dropSlot !== null) {
            cur.onCommit(cur.dropSlot);
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [computeZoneDropSlot],
  );

  useEffect(() => {
    return () => {
      document.body.classList.remove("is-dragging-topic");
      if (autoScrollRafRef.current !== null) {
        cancelAnimationFrame(autoScrollRafRef.current);
      }
    };
  }, []);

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
    for (const t of topics) {
      for (const p of t.projects) map.set(p.id, p.name);
    }
    for (const t of archivedTopics) {
      for (const p of t.projects) {
        if (!map.has(p.id)) map.set(p.id, p.name);
      }
    }
    return map;
  }, [topics, archivedTopics]);

  const agentById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const ag of agents) map.set(ag.id, ag);
    return map;
  }, [agents]);

  const updatePopoverPosition = useCallback(() => {
    const btn = filterBtnRef.current;
    if (!btn) return;
    const btnRect = btn.getBoundingClientRect();
    const sbRect = sidebarRef.current?.getBoundingClientRect();
    const popWidth = popRef.current?.offsetWidth || SIDEBAR_VIEW_MENU_WIDTH;
    const popHeight = popRef.current?.offsetHeight || 180;
    const next = computeSidebarViewMenuPosition(btnRect, {
      menuWidth: popWidth,
      menuHeight: popHeight,
      sidebarLeft: sbRect?.left ?? null,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setPopPos((prev) =>
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.flipSubLeft === next.flipSubLeft &&
      prev.subBelow === next.subBelow
        ? prev
        : next,
    );
  }, []);

  useLayoutEffect(() => {
    if (!filterOpen) return;
    updatePopoverPosition();
  }, [filterOpen, updatePopoverPosition, width, filter, filterProjects.length, agents.length]);

  useEffect(() => {
    if (!filterOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (filterBtnRef.current?.contains(target)) return;
      if (popRef.current?.contains(target)) return;
      setFilterOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setFilterOpen(false);
        filterBtnRef.current?.focus();
      }
    };
    const onScrollOrResize = () => updatePopoverPosition();
    const listEl = listRef.current;
    const popEl = popRef.current;
    const sbEl = sidebarRef.current;
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => updatePopoverPosition());
      if (popEl) ro.observe(popEl);
      if (sbEl) ro.observe(sbEl);
    }

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    listEl?.addEventListener("scroll", onScrollOrResize, { passive: true });
    return () => {
      ro?.disconnect();
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onScrollOrResize);
      listEl?.removeEventListener("scroll", onScrollOrResize);
    };
  }, [filterOpen, updatePopoverPosition]);

  const toggleStatus = (next: Exclude<TopicStatusFilter, "">) => {
    setFilter((prev) => ({
      ...prev,
      status: prev.status === next ? "" : next,
    }));
  };

  const toggleProject = (projectId: string) => {
    setFilter((prev) => {
      const exists = prev.projectIds.includes(projectId);
      return {
        ...prev,
        projectIds: exists
          ? prev.projectIds.filter((id) => id !== projectId)
          : [...prev.projectIds, projectId],
      };
    });
  };

  const toggleAgent = (agentId: string) => {
    setFilter((prev) => {
      const exists = prev.agentIds.includes(agentId);
      return {
        ...prev,
        agentIds: exists
          ? prev.agentIds.filter((id) => id !== agentId)
          : [...prev.agentIds, agentId],
      };
    });
  };

  const resetFilters = () => {
    setFilter(EMPTY_TOPIC_FILTER);
  };

  const showMainSection =
    filterActive ||
    projectGroups.length > 0 || mainList.length > 0 ||
    topics.length > 0 ||
    archivedTopics.length > 0;
  const hasAnyTopicsInWorkspace = projectGroups.length > 0 || topics.length > 0 || archivedTopics.length > 0;

  const mainSectionTitle =
    archivedOnly
      ? L("已归档话题", "Archived topics")
      : filterActive
        ? L("筛选结果", "Filtered")
        : useProjectGroups
          ? L("项目", "Projects")
          : L("全部话题", "All topics");
  const mainSectionCount = filterActive
    ? `${mainList.length}/${pool.length}`
    : `${mainList.length}`;

  type UnitDragMeta = {
    zoneId: string;
    key: string;
    index: number;
    zoneUnits: SidebarTopUnit[];
    pinnedZone: boolean;
  };

  const renderTopicTitleContent = (t: Topic) => {
    if (renamingTopicId === t.id) {
      return (
        <input
          ref={renameInputRef}
          type="text"
          className="topic-row-rename-input"
          value={renameDraft}
          aria-label={L("重命名话题", "Rename topic")}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.stopPropagation()}
          onChange={(e) => setRenameDraft(e.target.value)}
          onBlur={() => commitRenameTopic(t)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commitRenameTopic(t);
            } else if (e.key === "Escape") {
              e.preventDefault();
              cancelRenameTopic();
            }
          }}
        />
      );
    }
    return <span className="topic-row-title">{t.title}</span>;
  };

  const renderTopicRow = (
    t: Topic,
    urgentStyle: boolean,
    unitDrag?: UnitDragMeta,
    showMultiProjectHint = false,
  ) => {
    const st = STATUS_META[t.status] ?? (urgentStyle ? STATUS_META.needs_reply : STATUS_META.idle);
    const isSelected = isTopicSelectionAllowed && t.id === activeTopicId;
    const unread =
      (!isSelected || t.id === manuallyUnreadTopicId) &&
      !t.archived &&
      (t.unreadCount ?? 0) > 0;
    const isCtxOpen = ctxMenu?.topic.id === t.id;
    const isWorking = t.status === "working";
    const isUrgentStatus = t.status === "needs_reply" || t.status === "error";

    const hasActiveSchedule = Boolean(activeScheduleTopicIds?.has(t.id));
    const isDraggable = Boolean(unitDrag);
    const isDragging =
      isDraggable && draggingZone === unitDrag!.zoneId && draggingKey === unitDrag!.key;
    const dragCur = dragStateRef.current;
    const inActiveZone = isDraggable && draggingZone === unitDrag!.zoneId && dragCur !== null;
    const showDropBefore =
      inActiveZone &&
      dropSlot !== null &&
      dropSlot <= dragCur.groupEnd &&
      dropSlot === unitDrag!.index;
    const showDropAfter =
      inActiveZone &&
      dropSlot !== null &&
      dropSlot === dragCur.groupEnd + 1 &&
      unitDrag!.index === dragCur.groupEnd;
    const extraProjectCount = showMultiProjectHint && t.projects.length > 1 ? t.projects.length - 1 : 0;

    if (urgentStyle && isUrgentStatus) {
      return (
        <div
          key={t.id}
          className={`topic-row${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}`}
          onClick={() => onSelectTopic(t.id)}
          onContextMenu={(e) => openTopicContextMenu(e, t)}
        >
          <div className="topic-row-top">
            <span className="dot" style={{ background: st.color }} />
            {renderTopicTitleContent(t)}
            {t.endlessMode && !t.archived && (
              <InfinityIcon size={12} className="topic-row-endless" aria-label={L("无穷模式", "Endless mode")} />
            )}
            {hasActiveSchedule && (
              <Clock size={11} className="topic-row-clock" aria-label={L("已开启定时任务", "Scheduled task active")} />
            )}
            {t.pinned && (
              <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label={L("已置顶", "Pinned")} />
            )}
            {unread && (
              <span className="topic-row-unread" title={L(`${t.unreadCount} 条未读消息`, `${t.unreadCount} unread messages`)}>
                {t.unreadCount > 99 ? "99+" : t.unreadCount}
              </span>
            )}
            <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className={`icon-btn sb-row-act sb-row-pin${t.pinned ? " is-pinned" : ""}`}
                title={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                aria-label={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                aria-pressed={t.pinned}
                onClick={() => onTogglePin(t)}
              >
                <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
              </button>
              <button
                type="button"
                className="icon-btn sb-row-act"
                title={L("归档话题（隐藏但可搜索）", "Archive topic (hidden but searchable)")}
                aria-label={L("归档话题", "Archive topic")}
                onClick={() => onArchiveTopic(t)}
              >
                <Archive size={12} />
              </button>
            </div>
          </div>
          <div
            className={`topic-row-sub${t.status === "error" ? " is-error" : " is-urgent"}`}
          >
            {t.needsReplyNote || t.statusNote || st.label}
          </div>
        </div>
      );
    }

    return (
      <div
        key={t.id}
        data-drag-zone={isDraggable ? unitDrag!.zoneId : undefined}
        className={`topic-row is-compact${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${unread ? " is-unread" : ""}${t.archived ? " is-archived" : ""}${isDragging ? " is-dragging" : ""}${showDropBefore ? " is-drop-before" : ""}${showDropAfter ? " is-drop-after" : ""}`}
        onPointerDown={
          isDraggable
            ? (e) =>
                startZonePointerDrag(e, {
                  kind: "unit",
                  zoneId: unitDrag!.zoneId,
                  key: unitDrag!.key,
                  fromIndex: unitDrag!.index,
                  totalInZone: unitDrag!.zoneUnits.length,
                  onCommit: (slot) => {
                    const reordered = movePinnedUnit(unitDrag!.zoneUnits, unitDrag!.index, slot);
                    if (!reordered) return;
                    const orderedIds = collectReorderedTopicIdsForZone(
                      reordered,
                      unitDrag!.pinnedZone,
                    );
                    if (orderedIds.length > 0) {
                      onReorderTopicsRef.current?.(orderedIds);
                    }
                  },
                })
            : undefined
        }
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          onSelectTopic(t.id);
        }}
        onContextMenu={(e) => openTopicContextMenu(e, t)}
      >
        <div className="topic-row-top">
          {isWorking && (
            <WorkingIndicator size={13} title={L("干活中", "Working")} />
          )}
          {!isWorking && isUrgentStatus && (
            <span
              className="dot"
              style={{ background: st.color }}
              title={st.label}
              aria-label={st.label}
            />
          )}
          {renderTopicTitleContent(t)}
          {extraProjectCount > 0 && (
            <span
              className="topic-row-multi-proj"
              title={L(
                `关联多个项目（归属主项目下显示）：${t.projects.map((p) => p.name).join(" + ")}`,
                `Linked to multiple projects (shown under primary): ${t.projects.map((p) => p.name).join(" + ")}`,
              )}
            >
              +{extraProjectCount}
            </span>
          )}
          {t.endlessMode && !t.archived && (
            <InfinityIcon
              size={12}
              className="topic-row-endless"
              aria-label={L("无穷模式持续推进中", "Endless mode active")}
            />
          )}
          {hasActiveSchedule && (
            <Clock size={11} className="topic-row-clock" aria-label={L("已开启定时任务", "Scheduled task active")} />
          )}
          {t.archived && (
            <Archive size={11} className="topic-row-archived-ico" aria-label={L("已归档", "Archived")} />
          )}
          {t.pinned && !t.archived && (
            <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label={L("已置顶", "Pinned")} />
          )}
          {!t.archived && (topicPendingCounts?.get(t.id) ?? 0) > 0 && (
            <span
              className="topic-row-pending"
              title={L(
                `${topicPendingCounts?.get(t.id)} 项待审批/拍板`,
                `${topicPendingCounts?.get(t.id)} pending approvals/decisions`,
              )}
            >
              {topicPendingCounts?.get(t.id)}
            </span>
          )}
          {unread && (
            <span className="topic-row-unread" title={L(`${t.unreadCount} 条未读消息`, `${t.unreadCount} unread messages`)}>
              {t.unreadCount > 99 ? "99+" : t.unreadCount}
            </span>
          )}
          <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
            {!t.archived && onSpawnSubtopic && (
              <button
                type="button"
                className="icon-btn sb-row-act"
                title={L("在此下新建子话题", "New subtopic here")}
                aria-label={L("在此下新建子话题", "New subtopic here")}
                onClick={() => onSpawnSubtopic(t)}
              >
                <Plus size={12} />
              </button>
            )}
            {!t.archived && (
              <button
                type="button"
                className={`icon-btn sb-row-act sb-row-pin${t.pinned ? " is-pinned" : ""}`}
                title={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                aria-label={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                aria-pressed={t.pinned}
                onClick={() => onTogglePin(t)}
              >
                <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
              </button>
            )}
            {t.archived ? (
              onUnarchiveTopic && (
                <button
                  type="button"
                  className="icon-btn sb-row-act"
                  title={L("恢复到活跃话题", "Restore to active topics")}
                  aria-label={L("取消归档", "Unarchive")}
                  onClick={() => onUnarchiveTopic(t)}
                >
                  <ArchiveRestore size={12} />
                </button>
              )
            ) : (
              <button
                type="button"
                className="icon-btn sb-row-act"
                title={L("归档话题（隐藏但可搜索）", "Archive topic (hidden but searchable)")}
                aria-label={L("归档话题", "Archive topic")}
                onClick={() => onArchiveTopic(t)}
              >
                <Archive size={12} />
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  const renderUnitsList = (
    units: SidebarTopUnit[],
    hasTaggedTopics: boolean,
    groupId: string,
    showMultiProjectHint: boolean,
  ) => {
    const pinnedZone = units.filter((u) => u.pinned);
    const unpinnedZone = units.filter((u) => !u.pinned);

    return (
      <div className={hasTaggedTopics ? "sb-tag-tree" : "sb-unit-list"}>
        {units.map((unit) => {
          const zoneUnits = unit.pinned ? pinnedZone : unpinnedZone;
          const zoneId = `unit:${groupId}:${unit.pinned ? "pin" : "unpin"}`;
          const zoneDraggable =
            canDragUnitInZone(unit.pinned, viewPrefs, dragGuard) &&
            zoneUnits.length > 1 &&
            Boolean(onReorderTopics);
          const zoneIdx = zoneDraggable ? zoneUnits.findIndex((x) => x.key === unit.key) : -1;
          const unitDrag: UnitDragMeta | undefined =
            zoneIdx >= 0
              ? {
                  zoneId,
                  key: `${groupId}::${unit.key}`,
                  index: zoneIdx,
                  zoneUnits,
                  pinnedZone: unit.pinned,
                }
              : undefined;

          if (unit.kind === "topic" && unit.topic) {
            return renderTopicRow(unit.topic, false, unitDrag, showMultiProjectHint);
          }

          const renderedRows = unit.rows.map((row) => {
            const padLeft = 8 + row.visualDepth * 13;
            const guides: number[] = [];
            for (let g = 1; g <= row.visualDepth; g++) {
              guides.push(8 + (g - 1) * 13 + 6);
            }

            if (row.kind === "group") {
              const hasActiveCollapsed =
                row.collapsed && isTopicSelectionAllowed && row.descendantActive;
              return (
                <div
                  key={`${groupId}:${row.key}`}
                  className={`sb-tag-group-row${hasActiveCollapsed ? " has-active-collapsed" : ""}`}
                  style={{ paddingLeft: `${padLeft}px` }}
                  onClick={() => {
                    if (suppressClickRef.current) {
                      suppressClickRef.current = false;
                      return;
                    }
                    toggleTagCollapsed(row.tagPath);
                  }}
                >
                  {guides.map((left) => (
                    <span
                      key={left}
                      className="sb-tree-guide"
                      style={{ left: `${left}px` }}
                      aria-hidden="true"
                    />
                  ))}
                  <button
                    type="button"
                    className={`sb-tree-twisty${row.collapsed ? "" : " is-open"}`}
                    aria-label={row.collapsed ? L("展开分组", "Expand group") : L("折叠分组", "Collapse group")}
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleTagCollapsed(row.tagPath);
                    }}
                  >
                    <ChevronRight size={11} />
                  </button>
                  <span className="sb-tag-group-name" title={row.tagPath}>
                    {row.groupName}
                  </span>
                  <span className="sb-tag-group-meta">
                    {hasActiveCollapsed && (
                      <span className="sb-collapsed-active-dot" title={L("当前会话在此分组内", "Active topic is inside this group")} />
                    )}
                    {row.collapsed && row.descendantUrgent ? (
                      <span className="dot" style={{ background: "var(--amber)" }} />
                    ) : row.collapsed && row.descendantWorking ? (
                      <WorkingIndicator size={11} title={L("包含干活中话题", "Contains working topics")} />
                    ) : null}
                    <span>{row.descendantCount}</span>
                  </span>
                  <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                    {onNewTopicWithTag && (
                      <button
                        type="button"
                        className="icon-btn sb-row-act"
                        title={L(`在「${row.groupName}」下新建话题`, `New topic under "${row.groupName}"`)}
                        aria-label={L("在此分组下新建话题", "New topic in this group")}
                        onClick={() => onNewTopicWithTag(row.tagPath)}
                      >
                        <Plus size={12} />
                      </button>
                    )}
                    {onArchiveTagBranch && (
                      <button
                        type="button"
                        className="icon-btn sb-row-act"
                        title={L(`归档「${row.groupName}」下的话题`, `Archive topics under "${row.groupName}"`)}
                        aria-label={L("归档整个标签分组", "Archive entire tag group")}
                        onClick={() => onArchiveTagBranch(row.tagPath)}
                      >
                        <Archive size={12} />
                      </button>
                    )}
                  </div>
                </div>
              );
            }

            const t = row.topic!;
            const st = STATUS_META[t.status] ?? STATUS_META.idle;
            const isSelected = isTopicSelectionAllowed && t.id === activeTopicId;
            const unread =
              (!isSelected || t.id === manuallyUnreadTopicId) &&
              !t.archived &&
              (t.unreadCount ?? 0) > 0;
            const isCtxOpen = ctxMenu?.topic.id === t.id;
            const isWorking = t.status === "working";
            const isUrgentStatus = t.status === "needs_reply" || t.status === "error";
            const hasActiveSchedule = Boolean(activeScheduleTopicIds?.has(t.id));
            const extraProjectCount =
              showMultiProjectHint && t.projects.length > 1 ? t.projects.length - 1 : 0;

            const hasActiveCollapsed =
              row.collapsed && isTopicSelectionAllowed && row.descendantActive && !isSelected;

            return (
              <div
                key={`${groupId}:${row.key}`}
                className={`topic-row is-compact sb-tree-topic-row${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${hasActiveCollapsed ? " has-active-collapsed" : ""}${unread ? " is-unread" : ""}${t.archived ? " is-archived" : ""}`}
                style={{ paddingLeft: `${padLeft}px` }}
                onClick={() => {
                  if (suppressClickRef.current) {
                    suppressClickRef.current = false;
                    return;
                  }
                  onSelectTopic(t.id);
                }}
                onContextMenu={(e) => openTopicContextMenu(e, t)}
              >
                {guides.map((left) => (
                  <span
                    key={left}
                    className="sb-tree-guide"
                    style={{ left: `${left}px` }}
                    aria-hidden="true"
                  />
                ))}
                <div className="topic-row-top">
                  {row.hasChildren && (
                    <button
                      type="button"
                      className={`sb-tree-twisty${row.collapsed ? "" : " is-open"}`}
                      title={row.collapsed ? L("展开子话题", "Expand subtopics") : L("折叠子话题", "Collapse subtopics")}
                      aria-label={row.collapsed ? L("展开子话题", "Expand subtopics") : L("折叠子话题", "Collapse subtopics")}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleTagCollapsed(row.tagPath);
                      }}
                    >
                      <ChevronRight size={11} />
                    </button>
                  )}
                  {isWorking && (
                    <WorkingIndicator size={13} title={L("干活中", "Working")} />
                  )}
                  {!isWorking && isUrgentStatus && (
                    <span
                      className="dot"
                      style={{ background: st.color }}
                      title={st.label}
                      aria-label={st.label}
                    />
                  )}
                  {renderTopicTitleContent(t)}
                  {extraProjectCount > 0 && (
                    <span
                      className="topic-row-multi-proj"
                      title={L(
                        `关联多个项目（归属主项目下显示）：${t.projects.map((p) => p.name).join(" + ")}`,
                        `Linked to multiple projects (shown under primary): ${t.projects.map((p) => p.name).join(" + ")}`,
                      )}
                    >
                      +{extraProjectCount}
                    </span>
                  )}
                  {hasActiveCollapsed && (
                    <span
                      className="sb-collapsed-active-dot topic-row-status-trail"
                      title={L("当前会话在此子话题内", "Active topic is inside this subtopic")}
                    />
                  )}
                  {row.collapsed && row.descendantUrgent && !isUrgentStatus && (
                    <span
                      className="dot sb-tree-agg-dot topic-row-status-trail"
                      style={{ background: "var(--amber)" }}
                      title={L("包含待回复子话题", "Contains subtopics awaiting reply")}
                    />
                  )}
                  {row.collapsed && !row.descendantUrgent && row.descendantWorking && !isWorking && (
                    <WorkingIndicator
                      size={11}
                      className="sb-tree-agg-dot topic-row-status-trail"
                      title={L("包含干活中子话题", "Contains working subtopics")}
                    />
                  )}
                  {t.endlessMode && !t.archived && (
                    <InfinityIcon
                      size={12}
                      className="topic-row-endless"
                      aria-label={L("无穷模式持续推进中", "Endless mode active")}
                    />
                  )}
                  {hasActiveSchedule && (
                    <Clock size={11} className="topic-row-clock" aria-label={L("已开启定时任务", "Scheduled task active")} />
                  )}
                  {t.archived && (
                    <Archive size={11} className="topic-row-archived-ico" aria-label={L("已归档", "Archived")} />
                  )}
                  {t.pinned && !t.archived && (
                    <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label={L("已置顶", "Pinned")} />
                  )}
                  {!t.archived && (topicPendingCounts?.get(t.id) ?? 0) > 0 && (
                    <span
                      className="topic-row-pending"
                      title={L(
                        `${topicPendingCounts?.get(t.id)} 项待审批/拍板`,
                        `${topicPendingCounts?.get(t.id)} pending approvals/decisions`,
                      )}
                    >
                      {topicPendingCounts?.get(t.id)}
                    </span>
                  )}
                  {unread && (
                    <span className="topic-row-unread" title={L(`${t.unreadCount} 条未读消息`, `${t.unreadCount} unread messages`)}>
                      {t.unreadCount > 99 ? "99+" : t.unreadCount}
                    </span>
                  )}
                  <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                    {!t.archived && onSpawnSubtopic && (
                      <button
                        type="button"
                        className="icon-btn sb-row-act"
                        title={L("在此下新建子话题", "New subtopic here")}
                        aria-label={L("在此下新建子话题", "New subtopic here")}
                        onClick={() => onSpawnSubtopic(t, row.tagPath)}
                      >
                        <Plus size={12} />
                      </button>
                    )}
                    {!t.archived && (
                      <button
                        type="button"
                        className={`icon-btn sb-row-act sb-row-pin${t.pinned ? " is-pinned" : ""}`}
                        title={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                        aria-label={t.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
                        aria-pressed={t.pinned}
                        onClick={() => onTogglePin(t)}
                      >
                        <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
                      </button>
                    )}
                    {t.archived ? (
                      onUnarchiveTopic && (
                        <button
                          type="button"
                          className="icon-btn sb-row-act"
                          title={L("恢复到活跃话题", "Restore to active topics")}
                          aria-label={L("取消归档", "Unarchive")}
                          onClick={() => onUnarchiveTopic(t)}
                        >
                          <ArchiveRestore size={12} />
                        </button>
                      )
                    ) : (
                      <button
                        type="button"
                        className="icon-btn sb-row-act"
                        title={
                          row.hasChildren
                            ? L("归档本话题及子话题", "Archive topic and subtopics")
                            : L("归档话题（隐藏但可搜索）", "Archive topic (hidden but searchable)")
                        }
                        aria-label={L("归档话题", "Archive topic")}
                        onClick={() => onArchiveTopic(t)}
                      >
                        <Archive size={12} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          });

          if (unitDrag) {
            const dragCur = dragStateRef.current;
            const inActiveZone = draggingZone === unitDrag.zoneId && dragCur !== null;
            const isUnitDragging = inActiveZone && draggingKey === unitDrag.key;
            const showUnitDropBefore =
              inActiveZone &&
              dropSlot !== null &&
              dropSlot <= dragCur.groupEnd &&
              dropSlot === unitDrag.index;
            const showUnitDropAfter =
              inActiveZone &&
              dropSlot !== null &&
              dropSlot === dragCur.groupEnd + 1 &&
              unitDrag.index === dragCur.groupEnd;
            return (
              <div
                key={`${groupId}:${unit.key}`}
                data-drag-zone={unitDrag.zoneId}
                className={`sb-drag-unit${isUnitDragging ? " is-dragging" : ""}${showUnitDropBefore ? " is-drop-before" : ""}${showUnitDropAfter ? " is-drop-after" : ""}`}
                onPointerDown={(e) =>
                  startZonePointerDrag(e, {
                    kind: "unit",
                    zoneId: unitDrag.zoneId,
                    key: unitDrag.key,
                    fromIndex: unitDrag.index,
                    totalInZone: unitDrag.zoneUnits.length,
                    onCommit: (slot) => {
                      const reordered = movePinnedUnit(unitDrag.zoneUnits, unitDrag.index, slot);
                      if (!reordered) return;
                      const orderedIds = collectReorderedTopicIdsForZone(
                        reordered,
                        unitDrag.pinnedZone,
                      );
                      if (orderedIds.length > 0) {
                        onReorderTopicsRef.current?.(orderedIds);
                      }
                    },
                  })
                }
              >
                {renderedRows}
              </div>
            );
          }

          return <Fragment key={`${groupId}:${unit.key}`}>{renderedRows}</Fragment>;
        })}
      </div>
    );
  };

  return (
    <aside
      className="sidebar"
      ref={sidebarRef}
      style={width !== undefined ? { width } : undefined}
    >
      {!hideTopSearchBar && (
        <div className="sb-search-strip">
          <div className="sb-search-box">
            <Search size={13} className="sb-search-icon" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && query.trim()) {
                  e.preventDefault();
                  onOpenSearch(query.trim());
                }
              }}
              placeholder={L("查找话题...", "Search topics...")}
              aria-label={L("查找话题", "Search topics")}
            />
            {query ? (
              <button
                type="button"
                className="sb-search-clear"
                title={L("清空搜索", "Clear search")}
                onClick={() => setQuery("")}
              >
                <X size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="sb-search-kbd"
                title={L(
                  `全局搜索消息（${isMacPlatform ? "⌘K" : "Ctrl+K"}）`,
                  `Global message search (${isMacPlatform ? "⌘K" : "Ctrl+K"})`,
                )}
                onClick={() => onOpenSearch("")}
              >
                {isMacPlatform ? "⌘K" : "Ctrl+K"}
              </button>
            )}
          </div>
          {onToggleMute && (
            <button
              type="button"
              className={`icon-btn sb-mute-btn${notificationsMuted ? " is-muted" : ""}`}
              title={
                notificationsMuted
                  ? L("提醒已静音 · 点击恢复桌面通知与提示音", "Notifications muted · click to unmute")
                  : L("临时静音（暂停桌面通知与提示音）", "Mute temporarily (pause desktop alerts & sounds)")
              }
              aria-label={notificationsMuted ? L("恢复提醒", "Unmute alerts") : L("临时静音", "Mute alerts")}
              aria-pressed={notificationsMuted}
              onClick={onToggleMute}
            >
              {notificationsMuted ? <BellOff size={15} /> : <Bell size={15} />}
            </button>
          )}
        </div>
      )}

      {newTopicButtonPosition === "top" && (
        <div className="sb-top-action">
          <button
            type="button"
            className={`sb-new-topic-btn${newTopicActive ? " is-active" : ""}`}
            title={t("nav.newTopic")}
            onClick={onNewTopic}
          >
            <Plus size={15} strokeWidth={2} />
            <span>{t("nav.newTopic")}</span>
          </button>
        </div>
      )}

      <div className="sb-nav">
        {onOpenCompanion && companionMainAgent && (
          <button
            type="button"
            className={`sb-companion-item${companionActive ? " is-selected" : ""}`}
            onClick={onOpenCompanion}
            title={
              isEn
                ? `${companionMainAgent.displayName} · Daily (Main Cat living memory & follow-ups)`
                : `${companionMainAgent.displayName} · 日常（主猫活记忆与主动挂念）`
            }
          >
            <span className="sb-companion-ava-wrap">
              <AgentAvatar agent={companionMainAgent} size={AVATAR_SIZE.control} />
              {(companionUnread || companion?.organizing) && (
                <span
                  className={`sb-companion-dot${companion?.organizing ? " is-breathing" : ""}`}
                  aria-hidden="true"
                />
              )}
            </span>
            <span className="sb-companion-body">
              <span className="sb-companion-top">
                <span className="sb-companion-name">
                  {companionMainAgent.displayName} · {isEn ? "Daily" : "日常"}
                </span>
                {companionTopic?.status === "working" && (
                  <WorkingIndicator size={11} />
                )}
              </span>
              <span className="sb-companion-sub">{companionSubText}</span>
            </span>
          </button>
        )}
        <button
          ref={inboxButtonRef}
          type="button"
          className={`sb-nav-item${inboxActive ? " is-selected" : ""}`}
          onClick={onToggleInbox}
          aria-expanded={inboxActive}
          aria-haspopup="dialog"
          title={
            isEn
              ? "Inbox (approvals · decisions · @mentions · errors)"
              : "收件箱（待审批 · 方案拍板 · @ 我 · 报错）"
          }
        >
          <Inbox size={15} strokeWidth={1.8} />
          <span>{t("nav.inbox")}</span>
          <span className={`sb-inbox-badge${inboxPendingCount === 0 ? " is-zero" : ""}`}>
            {inboxPendingCount > 99 ? "99+" : inboxPendingCount}
          </span>
        </button>
      </div>

      <div className="sb-topic-list-wrap">
      {manual.overlay}
      {manual.batchList || (
      <div className="topic-list" ref={listRef}>
        {!hasAnyTopicsInWorkspace && !filterActive && (
          <div className="sb-empty">
            {query.trim() ? L("没有匹配的话题", "No matching topics") : styleCopy.emptyTopicsLabel}
          </div>
        )}

        {showMainSection && (
          <div className="sb-section">
            <div className="sb-section-head">
              <span className="sb-section-head-left">
                <span>{mainSectionTitle}</span>
                {viewPrefs.sortBy !== "activity" && (
                  <span className="sb-sort-hint">{getSortLabel(viewPrefs.sortBy, resolvedLocale)}</span>
                )}
              </span>
              <span className="sb-section-head-right">
                <span>{mainSectionCount}</span>
                <button
                  ref={filterBtnRef}
                  type="button"
                  className={`sb-filter-btn${filterOpen ? " is-open" : ""}${filterActive ? " has-filter" : ""}`}
                  title={filterOpen ? undefined : L("分组、排序与筛选", "Group, sort & filter")}
                  aria-label={L("分组、排序与筛选", "Group, sort & filter")}
                  aria-expanded={filterOpen}
                  aria-haspopup="dialog"
                  onClick={() => setFilterOpen((v) => !v)}
                >
                  <SlidersHorizontal size={13} />
                </button>
              </span>
            </div>

            {filterActive && (
              <div className="sb-active-chips">
                {filter.status && (() => {
                  const m = getStatusChipMeta(filter.status, L);
                  return (
                    <button
                      type="button"
                      className="sb-filter-chip"
                      title={L("点击移除状态筛选", "Click to remove status filter")}
                      onClick={() => toggleStatus(filter.status as Exclude<TopicStatusFilter, "">)}
                    >
                      {m.dot && (
                        <span
                          className="dot sb-chip-dot"
                          style={{ background: m.dot }}
                        />
                      )}
                      {m.icon === "pin" && <Pin size={10} />}
                      {m.icon === "archive" && <Archive size={10} />}
                      <span className="sb-filter-chip-txt">{m.label}</span>
                      <span className="sb-filter-chip-x">
                        <X size={10} />
                      </span>
                    </button>
                  );
                })()}

                {filter.projectIds.map((pid) => {
                  const label =
                    pid === NO_PROJECT_FILTER
                      ? L("未关联项目", "No project")
                      : (projectNameById.get(pid) ?? pid);
                  return (
                    <button
                      key={pid}
                      type="button"
                      className="sb-filter-chip"
                      title={L("点击移除项目筛选", "Click to remove project filter")}
                      onClick={() => toggleProject(pid)}
                    >
                      {pid === NO_PROJECT_FILTER ? (
                        <Inbox size={11} />
                      ) : (
                        <Folder size={11} />
                      )}
                      <span className="sb-filter-chip-txt">{label}</span>
                      <span className="sb-filter-chip-x">
                        <X size={10} />
                      </span>
                    </button>
                  );
                })}

                {filter.agentIds.map((aid) => {
                  const ag = agentById.get(aid);
                  const label = ag?.displayName || ag?.name || aid;
                  return (
                    <button
                      key={aid}
                      type="button"
                      className="sb-filter-chip"
                      title={L("点击移除成员筛选", "Click to remove member filter")}
                      onClick={() => toggleAgent(aid)}
                    >
                      <AgentAvatar agent={ag} size={AVATAR_SIZE.chip} />
                      <span className="sb-filter-chip-txt">{label}</span>
                      <span className="sb-filter-chip-x">
                        <X size={10} />
                      </span>
                    </button>
                  );
                })}

                <button
                  type="button"
                  className="sb-chips-clear"
                  onClick={resetFilters}
                >
                  {L("清除", "Clear")}
                </button>
              </div>
            )}

            {useProjectGroups && projectGroups.length > 0 ? (
              <div className="sb-proj-list">
                {projectGroups.map((group) => {
                  const isUnassigned = group.id === NO_PROJECT_GROUP_ID;
                  const projDragIdx =
                    canDragProjectsNow && !isUnassigned
                      ? draggableProjectIds.indexOf(group.id)
                      : -1;
                  const projDraggable = projDragIdx >= 0;
                  const dragCur = dragStateRef.current;
                  const inProjZone = projDraggable && draggingZone === "projects" && dragCur !== null;
                  const isProjDragging = inProjZone && draggingKey === group.id;
                  const showProjDropBefore =
                    inProjZone &&
                    dropSlot !== null &&
                    dropSlot <= dragCur.groupEnd &&
                    dropSlot === projDragIdx;
                  const showProjDropAfter =
                    inProjZone &&
                    dropSlot !== null &&
                    dropSlot === dragCur.groupEnd + 1 &&
                    projDragIdx === dragCur.groupEnd;

                  const projHasActiveCollapsed =
                    group.collapsed && isTopicSelectionAllowed && group.hasActiveTopic;

                  return (
                    <div
                      key={group.id}
                      data-drag-zone={projDraggable ? "projects" : undefined}
                      className={`sb-proj-group${isProjDragging ? " is-dragging" : ""}${showProjDropBefore ? " is-drop-before" : ""}${showProjDropAfter ? " is-drop-after" : ""}`}
                    >
                      <div
                        className={`sb-proj-group-row${projHasActiveCollapsed ? " has-active-collapsed" : ""}`}
                        onPointerDown={
                          projDraggable
                            ? (e) =>
                                startZonePointerDrag(e, {
                                  kind: "project",
                                  zoneId: "projects",
                                  key: group.id,
                                  fromIndex: projDragIdx,
                                  totalInZone: draggableProjectIds.length,
                                  onCommit: (slot) => {
                                    const reordered = movePinnedUnit(
                                      draggableProjectIds,
                                      projDragIdx,
                                      slot,
                                    );
                                    if (!reordered) return;
                                    setProjectOrder((prev) => {
                                      const next = mergeReorderedProjectOrder(prev, reordered);
                                      writeSidebarProjectOrder(next);
                                      return next;
                                    });
                                  },
                                })
                            : undefined
                        }
                        onClick={() => {
                          if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                          }
                          toggleProjectCollapsed(group.id);
                        }}
                      >
                        <button
                          type="button"
                          className={`sb-tree-twisty${group.collapsed ? "" : " is-open"}`}
                          aria-label={group.collapsed ? L("展开项目", "Expand project") : L("折叠项目", "Collapse project")}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleProjectCollapsed(group.id);
                          }}
                        >
                          <ChevronRight size={11} />
                        </button>
                        {isUnassigned ? (
                          <Inbox size={13} className="sb-proj-group-ico" />
                        ) : (
                          <Folder size={13} className="sb-proj-group-ico" />
                        )}
                        <span className="sb-proj-group-name" title={group.name}>
                          {group.name}
                        </span>
                        <span className="sb-proj-group-meta">
                          {projHasActiveCollapsed && (
                            <span className="sb-collapsed-active-dot" title={L("当前会话在此项目内", "Active topic is inside this project")} />
                          )}
                          {group.collapsed && group.hasUrgent ? (
                            <span className="dot" style={{ background: "var(--amber)" }} />
                          ) : group.collapsed && group.hasWorking ? (
                            <WorkingIndicator size={11} title={L("包含干活中话题", "Contains working topics")} />
                          ) : null}
                          <span>{group.count}</span>
                        </span>
                        {!archivedOnly && onNewTopicWithProject && (
                          <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              className="icon-btn sb-row-act"
                              title={
                                isUnassigned
                                  ? L("新建无项目话题", "New topic without project")
                                  : L(`在「${group.name}」下新建话题`, `New topic under "${group.name}"`)
                              }
                              aria-label={L("在此项目下新建话题", "New topic in this project")}
                              onClick={() =>
                                onNewTopicWithProject(isUnassigned ? null : group.id)
                              }
                            >
                              <Plus size={12} />
                            </button>
                          </div>
                        )}
                        {group.project && manual.actions(group.project)}
                      </div>
                      {!group.collapsed && (
                        <div className="sb-proj-group-body">
                          {group.sections.map(({name, topics}) => {
                            const key = group.id+"::"+name;
                            return manual.section(group.project!,name,topics,!!collapsedProjectIds[key],
                              () => toggleProjectCollapsed(key),topics.map(t=>renderTopicRow(t,filterActive)));
                          })}
                          {renderUnitsList(
                            group.tree.units,
                            group.tree.hasTaggedTopics,
                            group.id,
                            true,
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : useTagTree && builtTree.units.length > 0 ? (
              renderUnitsList(builtTree.units, builtTree.hasTaggedTopics, "__all__", false)
            ) : mainList.length > 0 ? (
              mainList.map((t) => renderTopicRow(t, filterActive))
            ) : filterActive || query.trim() ? (
              <div className="sb-empty">
                <span>{L("当前条件下没有匹配的话题", "No topics match current filters")}</span>
                {filterActive && (
                  <button
                    type="button"
                    className="sb-empty-reset"
                    onClick={resetFilters}
                  >
                    {L("清空筛选", "Clear filters")}
                  </button>
                )}
              </div>
            ) : (
              <div className="sb-empty">
                <span>{L("暂无活跃话题", "No active topics")}</span>
              </div>
            )}
          </div>
        )}
      </div>)}

      {archiveToast && (
        <div className="archive-toast" role="status" aria-live="polite">
          <span className="archive-toast-text" title={archiveToast.label}>
            {archiveToast.label}
          </span>
          <button
            type="button"
            className="archive-toast-undo"
            onClick={() => onUndoArchive?.(archiveToast.topicIds)}
          >
            {L("撤销", "Undo")}
          </button>
        </div>
      )}
      </div>

      {newTopicButtonPosition === "bottom" && (
        <div className="sb-footer">
          <button
            type="button"
            className={`sb-new-topic-btn${newTopicActive ? " is-active" : ""}`}
            title={t("nav.newTopic")}
            onClick={onNewTopic}
          >
            <Plus size={15} strokeWidth={2} />
            <span>{t("nav.newTopic")}</span>
          </button>
        </div>
      )}

      {filterOpen && (
        <SidebarViewMenu
          popRef={popRef}
          popPos={popPos}
          viewPrefs={viewPrefs}
          onChangeGroupBy={handleChangeGroupBy}
          onChangeSortBy={handleChangeSortBy}
          filter={filter}
          filterActive={filterActive}
          matchedCount={mainList.length}
          statusCounts={statusCounts}
          filterProjects={filterProjects}
          unassignedCount={unassignedCount}
          agents={agents}
          onToggleStatus={toggleStatus}
          onToggleProject={toggleProject}
          onToggleAgent={toggleAgent}
          onResetFilters={resetFilters}
        />
      )}
      <TopicContextMenu
        onGroup={manual.context}
        menu={ctxMenu}
        canInsertToComposer={Boolean(
          onInsertTopicRef &&
            ctxMenu &&
            (newTopicActive || (chatViewActive && activeTopicId && ctxMenu.topic.id !== activeTopicId)),
        )}
        isManuallyUnread={Boolean(ctxMenu && ctxMenu.topic.id === manuallyUnreadTopicId)}
        onClose={closeTopicContextMenu}
        onTogglePin={onTogglePin}
        onStartRename={startRenameTopic}
        onSpawnSubtopic={onSpawnSubtopic}
        onInsertTopicRef={onInsertTopicRef}
        onMarkTopicUnread={onMarkTopicUnread}
        onMarkTopicRead={onMarkTopicRead}
        onArchiveTopic={onArchiveTopic}
        onUnarchiveTopic={onUnarchiveTopic}
        onDeleteTopic={onDeleteTopic}
        onNotify={showCtxToast}
      />
      <TopicContextToast toast={ctxToast} />
    </aside>
  );
}
