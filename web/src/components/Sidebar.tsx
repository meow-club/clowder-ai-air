import {
  Archive,
  ArchiveRestore,
  BarChart3,
  Bell,
  BellOff,
  BookMarked,
  Check,
  ChevronRight,
  Clock,
  Database,
  Folder,
  Inbox,
  Infinity as InfinityIcon,
  Layers,
  ListFilter,
  Pin,
  Plus,
  Puzzle,
  Search,
  Settings,
  X,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { STATUS_META, type Agent, type CompanionSnapshot, type Topic } from "../lib/api";
import { isImeComposing } from "../lib/ime";
import {
  DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  type NewTopicButtonPosition,
} from "../lib/newTopicPrefs";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import {
  collectFilterProjects,
  computeTopicStatusCounts,
  EMPTY_TOPIC_FILTER,
  filterTopics,
  hasActiveTopicFilter,
  movePinnedUnit,
  NO_PROJECT_FILTER,
  type TopicFilterState,
  type TopicStatusFilter,
} from "../lib/topicFilter";
import {
  ancestorTagPathsForTopic,
  buildSidebarTreeRows,
  type SidebarTagRow,
  type SidebarTopUnit,
} from "../lib/topicTags";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { usePluginSlots, type ActivePluginSlot } from "./PluginViewFrame";
import "./Sidebar.css";

const isMacPlatform =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

interface SidebarProps {
  topics: Topic[];
  archivedTopics?: Topic[];
  agents?: Agent[];
  activeTopicId: string | null;
  newTopicActive?: boolean;
  inboxActive?: boolean;
  inboxPendingCount?: number;
  companion?: CompanionSnapshot | null;
  companionTopic?: Topic | null;
  onOpenCompanion?: () => void;
  topicPendingCounts?: Map<string, number>;
  worksActive?: boolean;
  worksCount?: number;
  libraryActive?: boolean;
  libraryCount?: number;
  usageActive?: boolean;
  dataActive?: boolean;
  dataCount?: number;
  dataLivePulse?: boolean;
  schedulesActive?: boolean;
  schedulesCount?: number;
  schedulesRunning?: boolean;
  activePluginKey?: string | null; onOpenPluginSlot?: (slot: ActivePluginSlot) => void;
  activeScheduleTopicIds?: Set<string>;
  notificationsMuted?: boolean;
  onToggleMute?: () => void;
  onSelectTopic: (id: string) => void;
  onToggleInbox: () => void;
  onOpenWorks: () => void;
  onOpenLibrary: () => void;
  onOpenUsage: () => void;
  onOpenData: () => void;
  onOpenSchedules: () => void;
  onNewTopic: () => void;
  onTogglePin: (t: Topic) => void;
  onReorderTopics?: (orderedMainIds: string[]) => void;
  onArchiveTopic: (t: Topic) => void;
  onArchiveTagBranch?: (tagPath: string) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onSpawnSubtopic?: (sourceTopic: Topic, tagPath?: string) => void;
  onNewTopicWithTag?: (tagPath: string) => void;
  onOpenSettings: () => void;
  cliUpdatableCount?: number;
  onOpenSearch: (initialQuery?: string) => void;
  archiveToast?: { topicIds: string[]; label: string } | null;
  onUndoArchive?: (topicIds: string[]) => void;
  hideTopSearchBar?: boolean;
  newTopicButtonPosition?: NewTopicButtonPosition;
  width?: number;
}

const STATUS_CHIP_META: Record<
  Exclude<TopicStatusFilter, "">,
  { label: string; dot?: string; icon?: "pin" | "archive" }
> = {
  working: { label: "干活中", dot: "var(--blue)" },
  unread: { label: "未读", dot: "var(--blue)" },
  needs_reply: { label: "待我回复", dot: "var(--amber)" },
  pinned: { label: "已置顶", icon: "pin" },
  archived: { label: "已归档", icon: "archive" },
};

export function Sidebar({
  topics,
  archivedTopics = [],
  agents = [],
  activeTopicId,
  newTopicActive = false,
  inboxActive = false,
  inboxPendingCount = 0,
  companion = null,
  companionTopic = null,
  onOpenCompanion,
  topicPendingCounts,
  worksActive = false,
  worksCount = 0,
  libraryActive = false,
  libraryCount = 0,
  usageActive = false,
  dataActive = false,
  dataCount = 0,
  dataLivePulse = false,
  schedulesActive = false,
  schedulesCount = 0,
  schedulesRunning = false,
  activePluginKey, onOpenPluginSlot,
  activeScheduleTopicIds,
  notificationsMuted = false,
  onToggleMute,
  onSelectTopic,
  onToggleInbox,
  onOpenWorks,
  onOpenLibrary,
  onOpenUsage,
  onOpenData,
  onOpenSchedules,
  onNewTopic,
  onTogglePin,
  onReorderTopics,
  onArchiveTopic,
  onArchiveTagBranch,
  onUnarchiveTopic,
  onSpawnSubtopic,
  onNewTopicWithTag,
  onOpenSettings,
  cliUpdatableCount = 0,
  onOpenSearch,
  archiveToast = null,
  onUndoArchive,
  hideTopSearchBar = false,
  newTopicButtonPosition = DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  width,
}: SidebarProps) {
  const { uiStyle } = useUIStyle();
  const styleCopy = getStyleCopy(uiStyle);
  const pluginSlots = usePluginSlots("sidebar_nav");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<TopicFilterState>(EMPTY_TOPIC_FILTER);
  const [filterOpen, setFilterOpen] = useState(false);
  const [popPos, setPopPos] = useState<{ left: number; top: number } | null>(null);
  const [collapsedTagPaths, setCollapsedTagPaths] = useState<Record<string, boolean>>(() => {
    try {
      const raw = window.localStorage.getItem("clowder.collapsedTagPaths.v1");
      return raw ? (JSON.parse(raw) as Record<string, boolean>) : {};
    } catch {
      return {};
    }
  });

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
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  const dragStateRef = useRef<{
    key: string;
    fromIndex: number;
    groupEnd: number;
    dropSlot: number | null;
    startX: number;
    startY: number;
    lastClientY: number;
    active: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const autoScrollRafRef = useRef<number | null>(null);

  const filterActive = hasActiveTopicFilter(filter);
  const isTopicSelectionAllowed =
    !newTopicActive && !worksActive && !libraryActive && !usageActive && !dataActive && !schedulesActive && !activePluginKey;

  const companionTopicId = companion?.config.topicId || companionTopic?.id || "";
  const nonCompanionTopics = useMemo(
    () => (companionTopicId ? topics.filter((t) => t.id !== companionTopicId) : topics),
    [topics, companionTopicId],
  );
  const { pool, items: filteredItems } = useMemo(
    () => filterTopics(nonCompanionTopics, archivedTopics, query, filter),
    [nonCompanionTopics, archivedTopics, query, filter],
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
    ? "正在整理记忆…"
    : companionPendingLoops > 0
      ? `${companionPendingLoops} 条挂念待跟进`
      : companion?.config.lastOrganizeSummary || "平时聊聊天，我来记住你";

  const mainList = filteredItems;

  const useTagTree = !filterActive && !query.trim();
  const builtTree = useMemo(() => {
    if (!useTagTree) {
      return {
        hasTaggedTopics: false,
        units: [] as SidebarTopUnit[],
        rows: [] as SidebarTagRow[],
        untaggedTopics: mainList,
      };
    }
    return buildSidebarTreeRows(filteredItems, collapsedTagPaths, activeTopicId);
  }, [useTagTree, filteredItems, mainList, collapsedTagPaths, activeTopicId]);

  useEffect(() => {
    if (!activeTopicId || !builtTree.hasTaggedTopics) return;
    const active = topics.find((t) => t.id === activeTopicId);
    if (!active || !active.tags?.length) return;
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
  }, [activeTopicId, builtTree.hasTaggedTopics, topics]);

  const pinnedUnits = useMemo(
    () => (useTagTree ? builtTree.units.filter((u) => u.pinned) : []),
    [useTagTree, builtTree.units],
  );
  const pinnedUnitsRef = useRef<SidebarTopUnit[]>(pinnedUnits);
  pinnedUnitsRef.current = pinnedUnits;
  const onReorderTopicsRef = useRef(onReorderTopics);
  onReorderTopicsRef.current = onReorderTopics;
  const canReorder =
    useTagTree &&
    pinnedUnits.length > 1 &&
    Boolean(onReorderTopics);

  const computeDropSlot = useCallback(
    (clientY: number, fromIndex: number): { slot: number | null; groupEnd: number } => {
      const container = listRef.current;
      const list = pinnedUnitsRef.current;
      const groupEnd = list.length - 1;
      if (!container || groupEnd <= 0) return { slot: null, groupEnd };

      const rows = Array.from(container.querySelectorAll<HTMLElement>("[data-pinned-unit-key]"));
      if (rows.length !== list.length) return { slot: null, groupEnd };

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

  const handlePinnedUnitPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, unit: SidebarTopUnit, pinnedIdx: number) => {
      if (!canReorder || !unit.pinned || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, .topic-row-actions")) return;

      const list = pinnedUnitsRef.current;
      if (list.length <= 1) return;

      dragStateRef.current = {
        key: unit.key,
        fromIndex: pinnedIdx,
        groupEnd: list.length - 1,
        dropSlot: null,
        startX: e.clientX,
        startY: e.clientY,
        lastClientY: e.clientY,
        active: false,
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
            const { slot, groupEnd } = computeDropSlot(cur.lastClientY, cur.fromIndex);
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
        }
        const { slot, groupEnd } = computeDropSlot(ev.clientY, cur.fromIndex);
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
        setDropSlot(null);

        if (cur?.active) {
          window.setTimeout(() => {
            suppressClickRef.current = false;
          }, 0);
          if (ev.type === "pointerup" && cur.dropSlot !== null) {
            const reordered = movePinnedUnit(
              pinnedUnitsRef.current,
              cur.fromIndex,
              cur.dropSlot,
            );
            if (reordered) {
              const seen = new Set<string>();
              const orderedPinnedIds: string[] = [];
              for (const item of reordered) {
                for (const id of item.pinTopicIds) {
                  if (!seen.has(id)) {
                    seen.add(id);
                    orderedPinnedIds.push(id);
                  }
                }
              }
              if (orderedPinnedIds.length > 0) {
                onReorderTopicsRef.current?.(orderedPinnedIds);
              }
            }
          }
        }
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [canReorder, computeDropSlot],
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

  const projectScopePool = filter.status === "archived" ? archivedTopics : topics;
  const { projects: filterProjects, unassignedCount } = useMemo(
    () => collectFilterProjects(projectScopePool),
    [projectScopePool],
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
    const popWidth = 240;
    const popHeight = popRef.current?.offsetHeight ?? 360;
    const left = sbRect
      ? Math.max(8, Math.min(sbRect.left + 2, window.innerWidth - popWidth - 8))
      : Math.max(8, Math.min(btnRect.right - popWidth, window.innerWidth - popWidth - 8));
    const top = Math.min(
      btnRect.bottom + 6,
      Math.max(12, window.innerHeight - popHeight - 12),
    );
    setPopPos({ left, top });
  }, []);

  useLayoutEffect(() => {
    if (!filterOpen) return;
    updatePopoverPosition();
  }, [filterOpen, updatePopoverPosition, filter, filterProjects.length, agents.length]);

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

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onScrollOrResize);
    listEl?.addEventListener("scroll", onScrollOrResize, { passive: true });
    return () => {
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
    mainList.length > 0 ||
    topics.length > 0 ||
    archivedTopics.length > 0;
  const hasAnyTopicsInWorkspace = topics.length > 0 || archivedTopics.length > 0;

  const mainSectionTitle =
    filter.status === "archived"
      ? "已归档话题"
      : filterActive
        ? "筛选结果"
        : "全部话题";
  const mainSectionCount = filterActive
    ? `${mainList.length}/${pool.length}`
    : `${mainList.length}`;

  const renderTopicRow = (
    t: Topic,
    urgentStyle: boolean,
    pinnedDrag?: { unit: SidebarTopUnit; index: number },
  ) => {
    const st = STATUS_META[t.status] ?? (urgentStyle ? STATUS_META.needs_reply : STATUS_META.idle);
    const isSelected = isTopicSelectionAllowed && t.id === activeTopicId;
    const unread = !isSelected && !t.archived && (t.unreadCount ?? 0) > 0;
    const isWorking = t.status === "working";
    const isUrgentStatus = t.status === "needs_reply" || t.status === "error";

    const hasActiveSchedule = Boolean(activeScheduleTopicIds?.has(t.id));
    const isPinnedDraggable = Boolean(pinnedDrag) && canReorder;
    const isDragging = isPinnedDraggable && draggingKey === pinnedDrag!.unit.key;
    const dragCur = dragStateRef.current;
    const showDropBefore =
      isPinnedDraggable &&
      draggingKey !== null &&
      dropSlot !== null &&
      dragCur !== null &&
      dropSlot <= dragCur.groupEnd &&
      dropSlot === pinnedDrag!.index;
    const showDropAfter =
      isPinnedDraggable &&
      draggingKey !== null &&
      dropSlot !== null &&
      dragCur !== null &&
      dropSlot === dragCur.groupEnd + 1 &&
      pinnedDrag!.index === dragCur.groupEnd;

    if (urgentStyle && isUrgentStatus) {
      return (
        <div
          key={t.id}
          className={`topic-row${isSelected ? " is-selected" : ""}`}
          onClick={() => onSelectTopic(t.id)}
        >
          <div className="topic-row-top">
            <span className="dot" style={{ background: st.color }} />
            <span className="topic-row-title">{t.title}</span>
            {t.endlessMode && !t.archived && (
              <InfinityIcon size={12} className="topic-row-endless" aria-label="无穷模式" />
            )}
            {hasActiveSchedule && (
              <Clock size={11} className="topic-row-clock" aria-label="已开启定时任务" />
            )}
            {t.pinned && (
              <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label="已置顶" />
            )}
            <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
              <button
                type="button"
                className={`icon-btn sb-row-act sb-row-pin${t.pinned ? " is-pinned" : ""}`}
                title={t.pinned ? "取消置顶" : "置顶"}
                aria-label={t.pinned ? "取消置顶" : "置顶"}
                aria-pressed={t.pinned}
                onClick={() => onTogglePin(t)}
              >
                <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
              </button>
              <button
                type="button"
                className="icon-btn sb-row-act"
                title="归档话题（隐藏但可搜索）"
                aria-label="归档话题"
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
        data-pinned-unit-key={isPinnedDraggable ? pinnedDrag!.unit.key : undefined}
        className={`topic-row is-compact${isSelected ? " is-selected" : ""}${unread ? " is-unread" : ""}${t.archived ? " is-archived" : ""}${isDragging ? " is-dragging" : ""}${showDropBefore ? " is-drop-before" : ""}${showDropAfter ? " is-drop-after" : ""}`}
        onPointerDown={
          isPinnedDraggable
            ? (e) => handlePinnedUnitPointerDown(e, pinnedDrag!.unit, pinnedDrag!.index)
            : undefined
        }
        onClick={() => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
          }
          onSelectTopic(t.id);
        }}
      >
        <div className="topic-row-top">
          {isWorking && (
            <span className="dot is-breathing" style={{ background: st.color }} />
          )}
          {!isWorking && isUrgentStatus && (
            <span className="dot" style={{ background: st.color }} />
          )}
          <span className="topic-row-title">{t.title}</span>
          {t.endlessMode && !t.archived && (
            <InfinityIcon
              size={12}
              className="topic-row-endless"
              aria-label="无穷模式持续推进中"
            />
          )}
          {hasActiveSchedule && (
            <Clock size={11} className="topic-row-clock" aria-label="已开启定时任务" />
          )}
          {t.archived && (
            <Archive size={11} className="topic-row-archived-ico" aria-label="已归档" />
          )}
          {t.pinned && !t.archived && (
            <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label="已置顶" />
          )}
          {!t.archived && (topicPendingCounts?.get(t.id) ?? 0) > 0 && (
            <span
              className="topic-row-pending"
              title={`${topicPendingCounts?.get(t.id)} 项待审批/拍板`}
            >
              {topicPendingCounts?.get(t.id)}
            </span>
          )}
          {unread && (
            <span className="topic-row-unread" title={`${t.unreadCount} 条未读消息`}>
              {t.unreadCount > 99 ? "99+" : t.unreadCount}
            </span>
          )}
          <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
            {!t.archived && onSpawnSubtopic && (
              <button
                type="button"
                className="icon-btn sb-row-act"
                title="在此下新建子话题"
                aria-label="在此下新建子话题"
                onClick={() => onSpawnSubtopic(t)}
              >
                <Plus size={12} />
              </button>
            )}
            {!t.archived && (
              <button
                type="button"
                className={`icon-btn sb-row-act sb-row-pin${t.pinned ? " is-pinned" : ""}`}
                title={t.pinned ? "取消置顶" : "置顶"}
                aria-label={t.pinned ? "取消置顶" : "置顶"}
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
                  title="恢复到活跃话题"
                  aria-label="取消归档"
                  onClick={() => onUnarchiveTopic(t)}
                >
                  <ArchiveRestore size={12} />
                </button>
              )
            ) : (
              <button
                type="button"
                className="icon-btn sb-row-act"
                title="归档话题（隐藏但可搜索）"
                aria-label="归档话题"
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

  const showProjectSection =
    filterProjects.length > 0 ||
    unassignedCount > 0 ||
    filter.projectIds.length > 0;
  const showAgentSection = agents.length > 0;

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
              placeholder="查找话题..."
              aria-label="查找话题"
            />
            {query ? (
              <button
                type="button"
                className="sb-search-clear"
                title="清空搜索"
                onClick={() => setQuery("")}
              >
                <X size={12} />
              </button>
            ) : (
              <button
                type="button"
                className="sb-search-kbd"
                title={`全局搜索消息（${isMacPlatform ? "⌘K" : "Ctrl+K"}）`}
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
                  ? "提醒已静音 · 点击恢复桌面通知与提示音"
                  : "临时静音（暂停桌面通知与提示音）"
              }
              aria-label={notificationsMuted ? "恢复提醒" : "临时静音"}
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
            title="新建话题"
            onClick={onNewTopic}
          >
            <Plus size={15} strokeWidth={2} />
            <span>新话题</span>
          </button>
        </div>
      )}

      <div className="sb-nav">
        <button
          type="button"
          className={`sb-nav-item${inboxActive ? " is-selected" : ""}`}
          onClick={onToggleInbox}
          title="收件箱（待审批 · 方案拍板 · @ 我 · 报错）"
        >
          <Inbox size={15} strokeWidth={1.8} />
          <span>收件箱</span>
          <span className={`sb-inbox-badge${inboxPendingCount === 0 ? " is-zero" : ""}`}>
            {inboxPendingCount > 99 ? "99+" : inboxPendingCount}
          </span>
        </button>
        {onOpenCompanion && companionMainAgent && (
          <button
            type="button"
            className={`sb-companion-item${companionActive ? " is-selected" : ""}`}
            onClick={onOpenCompanion}
            title={`${companionMainAgent.displayName} · 日常（主猫活记忆与主动挂念）`}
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
                  {companionMainAgent.displayName} · 日常
                </span>
                {companionTopic?.status === "working" && (
                  <span className="sb-companion-working" aria-hidden="true" />
                )}
              </span>
              <span className="sb-companion-sub">{companionSubText}</span>
            </span>
          </button>
        )}
        <button
          type="button"
          className={`sb-nav-item${worksActive ? " is-selected" : ""}`}
          onClick={onOpenWorks}
          title="全局作品库"
        >
          <Layers size={15} strokeWidth={1.8} />
          <span>作品</span>
          {worksCount > 0 && <span className="sb-nav-count">{worksCount}</span>}
        </button>
        <button
          type="button"
          className={`sb-nav-item${libraryActive ? " is-selected" : ""}`}
          onClick={onOpenLibrary}
          title="指令集 · Skills · MCP · 项目配置"
        >
          <BookMarked size={15} strokeWidth={1.8} />
          <span>资源库</span>
          {libraryCount > 0 && <span className="sb-nav-count">{libraryCount}</span>}
        </button>
        <button
          type="button"
          className={`sb-nav-item${usageActive ? " is-selected" : ""}`}
          onClick={onOpenUsage}
          title="用量、花费与本机订阅额度"
        >
          <BarChart3 size={15} strokeWidth={1.8} />
          <span>用量</span>
        </button>
        <button
          type="button"
          className={`sb-nav-item${dataActive ? " is-selected" : ""}`}
          onClick={onOpenData}
          title="猫猫共享 SQLite 数据（只读）"
        >
          <Database size={15} strokeWidth={1.8} />
          <span>数据</span>
          {dataLivePulse && <span className="sb-nav-live-dot" aria-hidden="true" />}
          {dataCount > 0 && <span className="sb-nav-count">{dataCount}</span>}
        </button>
        <button
          type="button"
          className={`sb-nav-item${schedulesActive ? " is-selected" : ""}`}
          onClick={onOpenSchedules}
          title="定时任务（自动唤醒话题与执行记录）"
        >
          <Clock size={15} strokeWidth={1.8} />
          <span>定时任务</span>
          {schedulesRunning && <span className="sb-nav-live-dot is-breathing" aria-hidden="true" />}
          {schedulesCount > 0 && <span className="sb-nav-count">{schedulesCount}</span>}
        </button>
        {pluginSlots.map((slot) => <button key={slot.key} type="button" className={`sb-nav-item${activePluginKey === slot.key ? " is-selected" : ""}`} onClick={() => onOpenPluginSlot?.(slot)} title={slot.title}><Puzzle size={15} strokeWidth={1.8} /><span>{slot.title}</span></button>)}
      </div>

      <div className="sb-topic-list-wrap">
      <div className="topic-list" ref={listRef}>
        {!hasAnyTopicsInWorkspace && !filterActive && (
          <div className="sb-empty">
            {query.trim() ? "没有匹配的话题" : styleCopy.emptyTopicsLabel}
          </div>
        )}

        {showMainSection && (
          <div className="sb-section">
            <div className="sb-section-head">
              <span>{mainSectionTitle}</span>
              <span className="sb-section-head-right">
                <span>{mainSectionCount}</span>
                <button
                  ref={filterBtnRef}
                  type="button"
                  className={`sb-filter-btn${filterOpen ? " is-open" : ""}${filterActive ? " has-filter" : ""}`}
                  title="筛选话题（状态 · 项目 · 成员）"
                  aria-label="筛选话题"
                  aria-expanded={filterOpen}
                  aria-haspopup="dialog"
                  onClick={() => setFilterOpen((v) => !v)}
                >
                  <ListFilter size={13} />
                </button>
              </span>
            </div>

            {filterActive && (
              <div className="sb-active-chips">
                {filter.status && (() => {
                  const m = STATUS_CHIP_META[filter.status];
                  return (
                    <button
                      type="button"
                      className="sb-filter-chip"
                      title="点击移除状态筛选"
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
                      ? "未关联项目"
                      : (projectNameById.get(pid) ?? pid);
                  return (
                    <button
                      key={pid}
                      type="button"
                      className="sb-filter-chip"
                      title="点击移除项目筛选"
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
                      title="点击移除成员筛选"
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
                  清除
                </button>
              </div>
            )}

            {useTagTree && builtTree.units.length > 0 ? (
              <div className={builtTree.hasTaggedTopics ? "sb-tag-tree" : "sb-unit-list"}>
                {builtTree.units.map((unit) => {
                  const pinnedIdx =
                    unit.pinned && canReorder
                      ? pinnedUnits.findIndex((u) => u.key === unit.key)
                      : -1;
                  const pinnedDrag =
                    pinnedIdx >= 0 ? { unit, index: pinnedIdx } : undefined;

                  if (unit.kind === "topic" && unit.topic) {
                    return renderTopicRow(unit.topic, false, pinnedDrag);
                  }

                  const renderedRows = unit.rows.map((row) => {
                    const padLeft = 8 + row.visualDepth * 13;
                    const guides: number[] = [];
                    for (let g = 1; g <= row.visualDepth; g++) {
                      guides.push(8 + (g - 1) * 13 + 6);
                    }

                    if (row.kind === "group") {
                      return (
                        <div
                          key={row.key}
                          className="sb-tag-group-row"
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
                            aria-label={row.collapsed ? "展开分组" : "折叠分组"}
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
                            {row.collapsed && row.descendantUrgent ? (
                              <span className="dot" style={{ background: "var(--amber)" }} />
                            ) : row.collapsed && row.descendantWorking ? (
                              <span
                                className="dot is-breathing"
                                style={{ background: "var(--blue)" }}
                              />
                            ) : null}
                            <span>{row.descendantCount}</span>
                          </span>
                          <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                            {onNewTopicWithTag && (
                              <button
                                type="button"
                                className="icon-btn sb-row-act"
                                title={`在「${row.groupName}」下新建话题`}
                                aria-label="在此分组下新建话题"
                                onClick={() => onNewTopicWithTag(row.tagPath)}
                              >
                                <Plus size={12} />
                              </button>
                            )}
                            {onArchiveTagBranch && (
                              <button
                                type="button"
                                className="icon-btn sb-row-act"
                                title={`归档「${row.groupName}」下的话题`}
                                aria-label="归档整个标签分组"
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
                    const unread = !isSelected && !t.archived && (t.unreadCount ?? 0) > 0;
                    const isWorking = t.status === "working";
                    const isUrgentStatus = t.status === "needs_reply" || t.status === "error";
                    const hasActiveSchedule = Boolean(activeScheduleTopicIds?.has(t.id));

                    return (
                      <div
                        key={row.key}
                        className={`topic-row is-compact sb-tree-topic-row${isSelected ? " is-selected" : ""}${unread ? " is-unread" : ""}`}
                        style={{ paddingLeft: `${padLeft}px` }}
                        onClick={() => {
                          if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                          }
                          onSelectTopic(t.id);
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
                        <div className="topic-row-top">
                          {row.hasChildren && (
                            <button
                              type="button"
                              className={`sb-tree-twisty${row.collapsed ? "" : " is-open"}`}
                              title={row.collapsed ? "展开子话题" : "折叠子话题"}
                              aria-label={row.collapsed ? "展开子话题" : "折叠子话题"}
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleTagCollapsed(row.tagPath);
                              }}
                            >
                              <ChevronRight size={11} />
                            </button>
                          )}
                          {isWorking && (
                            <span className="dot is-breathing" style={{ background: st.color }} />
                          )}
                          {!isWorking && isUrgentStatus && (
                            <span className="dot" style={{ background: st.color }} />
                          )}
                          <span className="topic-row-title">{t.title}</span>
                          {row.collapsed && row.descendantUrgent && !isUrgentStatus && (
                            <span
                              className="dot sb-tree-agg-dot"
                              style={{ background: "var(--amber)" }}
                              title="包含待回复子话题"
                            />
                          )}
                          {row.collapsed && !row.descendantUrgent && row.descendantWorking && !isWorking && (
                            <span
                              className="dot is-breathing sb-tree-agg-dot"
                              style={{ background: "var(--blue)" }}
                              title="包含干活中子话题"
                            />
                          )}
                          {t.endlessMode && !t.archived && (
                            <InfinityIcon
                              size={12}
                              className="topic-row-endless"
                              aria-label="无穷模式持续推进中"
                            />
                          )}
                          {hasActiveSchedule && (
                            <Clock size={11} className="topic-row-clock" aria-label="已开启定时任务" />
                          )}
                          {t.pinned && !t.archived && (
                            <Pin size={11} fill="currentColor" className="topic-row-pin" aria-label="已置顶" />
                          )}
                          {!t.archived && (topicPendingCounts?.get(t.id) ?? 0) > 0 && (
                            <span
                              className="topic-row-pending"
                              title={`${topicPendingCounts?.get(t.id)} 项待审批/拍板`}
                            >
                              {topicPendingCounts?.get(t.id)}
                            </span>
                          )}
                          {unread && (
                            <span className="topic-row-unread" title={`${t.unreadCount} 条未读消息`}>
                              {t.unreadCount > 99 ? "99+" : t.unreadCount}
                            </span>
                          )}
                          <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                            {onSpawnSubtopic && (
                              <button
                                type="button"
                                className="icon-btn sb-row-act"
                                title="在此下新建子话题"
                                aria-label="在此下新建子话题"
                                onClick={() => onSpawnSubtopic(t, row.tagPath)}
                              >
                                <Plus size={12} />
                              </button>
                            )}
                            <button
                              type="button"
                              className={`icon-btn sb-row-act sb-row-pin${t.pinned ? " is-pinned" : ""}`}
                              title={t.pinned ? "取消置顶" : "置顶"}
                              aria-label={t.pinned ? "取消置顶" : "置顶"}
                              aria-pressed={t.pinned}
                              onClick={() => onTogglePin(t)}
                            >
                              <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
                            </button>
                            <button
                              type="button"
                              className="icon-btn sb-row-act"
                              title={
                                row.hasChildren
                                  ? "归档本话题及子话题"
                                  : "归档话题（隐藏但可搜索）"
                              }
                              aria-label="归档话题"
                              onClick={() => onArchiveTopic(t)}
                            >
                              <Archive size={12} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  });

                  if (pinnedDrag) {
                    const dragCur = dragStateRef.current;
                    const isUnitDragging = draggingKey === unit.key;
                    const showUnitDropBefore =
                      draggingKey !== null &&
                      dropSlot !== null &&
                      dragCur !== null &&
                      dropSlot <= dragCur.groupEnd &&
                      dropSlot === pinnedDrag.index;
                    const showUnitDropAfter =
                      draggingKey !== null &&
                      dropSlot !== null &&
                      dragCur !== null &&
                      dropSlot === dragCur.groupEnd + 1 &&
                      pinnedDrag.index === dragCur.groupEnd;
                    return (
                      <div
                        key={unit.key}
                        data-pinned-unit-key={unit.key}
                        className={`sb-pinned-unit${isUnitDragging ? " is-dragging" : ""}${showUnitDropBefore ? " is-drop-before" : ""}${showUnitDropAfter ? " is-drop-after" : ""}`}
                        onPointerDown={(e) =>
                          handlePinnedUnitPointerDown(e, unit, pinnedDrag.index)
                        }
                      >
                        {renderedRows}
                      </div>
                    );
                  }

                  return <Fragment key={unit.key}>{renderedRows}</Fragment>;
                })}
              </div>
            ) : mainList.length > 0 ? (
              mainList.map((t) => renderTopicRow(t, filterActive))
            ) : filterActive || query.trim() ? (
              <div className="sb-empty">
                <span>当前条件下没有匹配的话题</span>
                {filterActive && (
                  <button
                    type="button"
                    className="sb-empty-reset"
                    onClick={resetFilters}
                  >
                    清空筛选
                  </button>
                )}
              </div>
            ) : (
              <div className="sb-empty">
                <span>暂无活跃话题</span>
              </div>
            )}
          </div>
        )}
      </div>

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
            撤销
          </button>
        </div>
      )}
      </div>

      <div className="sb-footer">
        {newTopicButtonPosition === "bottom" ? (
          <>
            <button
              type="button"
              className={`sb-new-topic-btn${newTopicActive ? " is-active" : ""}`}
              title="新建话题"
              onClick={onNewTopic}
            >
              <Plus size={15} strokeWidth={2} />
              <span>新话题</span>
            </button>
            <button
              type="button"
              className="icon-btn sb-settings-btn"
              title={
                cliUpdatableCount > 0
                  ? `设置（${cliUpdatableCount} 个 CLI 有新版本）`
                  : "设置（通用 · 成员 · 账号 · CLI 工具 · 外部事件）"
              }
              aria-label="设置"
              onClick={onOpenSettings}
            >
              <Settings size={15} />
              {cliUpdatableCount > 0 && <span className="sb-settings-dot" aria-hidden="true" />}
            </button>
          </>
        ) : (
          <button
            type="button"
            className="sb-settings-row"
            title={
              cliUpdatableCount > 0
                ? `设置（${cliUpdatableCount} 个 CLI 有新版本）`
                : "设置（通用 · 成员 · 账号 · CLI 工具 · 外部事件）"
            }
            aria-label="设置"
            onClick={onOpenSettings}
          >
            <Settings size={15} />
            <span>设置</span>
            {cliUpdatableCount > 0 && (
              <span className="sb-settings-update-pill">
                <span className="sb-settings-update-dot" aria-hidden="true" />
                <span>{cliUpdatableCount} 更新</span>
              </span>
            )}
          </button>
        )}
      </div>

      {filterOpen &&
        createPortal(
          <div
            ref={popRef}
            className="custom-pop sb-filter-pop"
            role="dialog"
            aria-label="筛选话题"
            style={
              popPos
                ? { left: `${popPos.left}px`, top: `${popPos.top}px` }
                : { left: "14px", top: "240px", visibility: "hidden" }
            }
          >
            <div className="custom-pop-sec">状态</div>
            <div className="sb-filter-status-grid">
              <button
                type="button"
                className={`sb-filter-status-opt${filter.status === "working" ? " is-active" : ""}`}
                onClick={() => toggleStatus("working")}
              >
                <span className="dot" style={{ background: "var(--blue)" }} />
                <span>干活中</span>
                <span className="sb-filter-cnt">{statusCounts.working}</span>
              </button>
              <button
                type="button"
                className={`sb-filter-status-opt${filter.status === "unread" ? " is-active" : ""}`}
                onClick={() => toggleStatus("unread")}
              >
                <span
                  className="dot"
                  style={{ background: "var(--blue)", opacity: 0.55 }}
                />
                <span>未读</span>
                <span className="sb-filter-cnt">{statusCounts.unread}</span>
              </button>
              <button
                type="button"
                className={`sb-filter-status-opt${filter.status === "needs_reply" ? " is-active" : ""}`}
                onClick={() => toggleStatus("needs_reply")}
              >
                <span className="dot" style={{ background: "var(--amber)" }} />
                <span>待回复</span>
                <span className="sb-filter-cnt">{statusCounts.needsReply}</span>
              </button>
              <button
                type="button"
                className={`sb-filter-status-opt${filter.status === "pinned" ? " is-active" : ""}`}
                onClick={() => toggleStatus("pinned")}
              >
                <Pin size={11} />
                <span>已置顶</span>
                <span className="sb-filter-cnt">{statusCounts.pinned}</span>
              </button>
              <button
                type="button"
                className={`sb-filter-status-opt is-full${filter.status === "archived" ? " is-active" : ""}`}
                onClick={() => toggleStatus("archived")}
              >
                <Archive size={11} />
                <span>已归档</span>
                <span className="sb-filter-cnt">{statusCounts.archived}</span>
              </button>
            </div>

            {showProjectSection && (
              <>
                <div className="custom-pop-div" />
                <div className="custom-pop-sec">项目</div>
                <div className="sb-filter-proj-list thin-scroll">
                  {filterProjects.map((p) => {
                    const active = filter.projectIds.includes(p.id);
                    return (
                      <button
                        key={p.id}
                        type="button"
                        className={`custom-pop-item sb-filter-proj-row${active ? " is-active" : ""}`}
                        onClick={() => toggleProject(p.id)}
                      >
                        <Folder size={13} className="sb-filter-row-ico" />
                        <span className="sb-filter-row-label">{p.name}</span>
                        <span className="sb-filter-cnt">{p.count}</span>
                        <span className="sb-filter-check">
                          {active && <Check size={12} />}
                        </span>
                      </button>
                    );
                  })}
                  {(unassignedCount > 0 ||
                    filter.projectIds.includes(NO_PROJECT_FILTER)) && (
                    <button
                      type="button"
                      className={`custom-pop-item sb-filter-proj-row${filter.projectIds.includes(NO_PROJECT_FILTER) ? " is-active" : ""}`}
                      onClick={() => toggleProject(NO_PROJECT_FILTER)}
                    >
                      <Inbox size={13} className="sb-filter-row-ico" />
                      <span className="sb-filter-row-label">未关联项目</span>
                      <span className="sb-filter-cnt">{unassignedCount}</span>
                      <span className="sb-filter-check">
                        {filter.projectIds.includes(NO_PROJECT_FILTER) && (
                          <Check size={12} />
                        )}
                      </span>
                    </button>
                  )}
                </div>
              </>
            )}

            {showAgentSection && (
              <>
                <div className="custom-pop-div" />
                <div className="custom-pop-sec">成员 / 统筹</div>
                <div className="sb-filter-avatar-row">
                  {agents.map((ag) => {
                    const active = filter.agentIds.includes(ag.id);
                    const name = ag.displayName || ag.name;
                    return (
                      <button
                        key={ag.id}
                        type="button"
                        className={`sb-filter-avatar-btn${active ? " is-active" : ""}`}
                        title={active ? `取消筛选 ${name}` : `按 ${name} 筛选`}
                        aria-label={name}
                        aria-pressed={active}
                        onClick={() => toggleAgent(ag.id)}
                      >
                        <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                        {active && (
                          <span className="sb-filter-avatar-badge" aria-hidden="true">
                            <Check size={8} strokeWidth={2.8} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {filterActive && (
              <>
                <div className="custom-pop-div" />
                <div className="sb-filter-pop-foot">
                  <span>匹配 {mainList.length} 个话题</span>
                  <button
                    type="button"
                    className="sb-filter-reset-link"
                    onClick={resetFilters}
                  >
                    重置筛选
                  </button>
                </div>
              </>
            )}
          </div>,
          document.body,
        )}
    </aside>
  );
}
