import { Inbox, Plus, SlidersHorizontal } from "lucide-react";
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Agent, CompanionSnapshot, GroupResult, Project, Topic } from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  DEFAULT_NEW_TOPIC_BUTTON_POSITION,
  type NewTopicButtonPosition,
} from "../lib/newTopicPrefs";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import {
  canDragUnitInZone,
  formatPinnedOriginInfo,
} from "../lib/sidebarView";
import type { SidebarTopUnit } from "../lib/topicTree";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { SidebarFilterChips, SidebarSearchStrip } from "./sidebar/SidebarFilterChips";
import { SidebarProjectGroups } from "./sidebar/SidebarProjectGroups";
import { SidebarTopicRow, type SidebarRowContext } from "./sidebar/SidebarTopicRows";
import { SidebarUnitsList } from "./sidebar/SidebarUnitsList";
import { useSidebarDrag } from "./sidebar/useSidebarDrag";
import { useSidebarState } from "./sidebar/useSidebarState";
import { useSidebarViewMenu } from "./sidebar/useSidebarViewMenu";
import { SidebarViewMenu, getSortLabel } from "./SidebarViewMenu";
import {
  TopicContextMenu,
  TopicContextToast,
  type TopicContextMenuState,
} from "./TopicContextMenu";
import { useTopicGroups } from "./TopicGroups";
import { WorkingIndicator } from "./WorkingIndicator";
import "./Sidebar.css";

interface SidebarProps {
  onOpenMemberSettings: (id?: string) => void;
  onGroupsChanged: (result: Project | GroupResult) => void;
  projects?: Project[];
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
  onTogglePin: (t: Topic) => void | Promise<void>;
  onRenameTopic?: (t: Topic, nextTitle: string) => void | Promise<void>;
  onInsertTopicRef?: (t: Topic) => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  manuallyUnreadTopicId?: string | null;
  onReorderTopics?: (orderedMainIds: string[]) => void | Promise<boolean | void>;
  onArchiveTopic: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onSpawnSubtopic?: (sourceTopic: Topic) => void;
  onDetachTopic?: (topic: Topic) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onOpenSearch: (initialQuery?: string) => void;
  archiveToast?: { topicIds: string[]; label: string } | null;
  onUndoArchive?: (topicIds: string[]) => void;
  hideTopSearchBar?: boolean;
  newTopicButtonPosition?: NewTopicButtonPosition;
  width?: number;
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
  onUnarchiveTopic,
  onDeleteTopic,
  onSpawnSubtopic,
  onDetachTopic,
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

  const [ctxMenu, setCtxMenu] = useState<TopicContextMenuState | null>(null);
  const [ctxToast, setCtxToast] = useState<{ text: string; isError?: boolean } | null>(null);
  const [renamingTopicId, setRenamingTopicId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");

  const ctxToastTimerRef = useRef<number | null>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameCommittedRef = useRef(false);
  const sidebarRef = useRef<HTMLElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pinnedSectionRef = useRef<HTMLDivElement | null>(null);
  const filterBtnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const onReorderTopicsRef = useRef<((orderedMainIds: string[]) => void) | undefined>(undefined);

  const isTopicSelectionAllowed = !newTopicActive && chatViewActive;
  const companionTopicId = companion?.config.topicId || companionTopic?.id || "";

  const state = useSidebarState({
    projects,
    topics,
    archivedTopics,
    agents,
    activeTopicId,
    companionTopicId,
  });

  const drag = useSidebarDrag(listRef);

  const { filterOpen, setFilterOpen, popPos } = useSidebarViewMenu({
    sidebarRef,
    listRef,
    filterBtnRef,
    popRef,
    width,
    filter: state.filter,
    filterProjectsCount: state.filterProjects.length,
    agentsCount: agents.length,
  });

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

  const handleTogglePinSafe = useCallback(
    (topic: Topic) => {
      void Promise.resolve()
        .then(() => onTogglePin(topic))
        .catch(() => {
          showCtxToast(L("置顶操作失败，请重试", "Failed to update pin. Retry."), true);
        });
    },
    [onTogglePin, showCtxToast, L],
  );

  const handleReorderSafe = useCallback(
    (orderedMainIds: string[]) => {
      if (!onReorderTopics) return;
      void Promise.resolve()
        .then(() => onReorderTopics(orderedMainIds))
        .then((ok) => {
          if (ok === false) {
            showCtxToast(L("排序保存失败，已回滚", "Failed to save order. Reverted."), true);
          }
        })
        .catch(() => {
          showCtxToast(L("排序保存失败，已回滚", "Failed to save order. Reverted."), true);
        });
    },
    [onReorderTopics, showCtxToast, L],
  );
  onReorderTopicsRef.current = onReorderTopics ? handleReorderSafe : undefined;

  const scrollToPinnedSection = useCallback(() => {
    const el = pinnedSectionRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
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
  }, [activeTopicId, isTopicSelectionAllowed, state.useProjectGroups, state.activePinned]);

  const openTopicContextMenu = useCallback((e: React.MouseEvent, topic: Topic) => {
    e.preventDefault();
    e.stopPropagation();
    setCtxMenu({ topic, x: e.clientX, y: e.clientY });
  }, []);

  const closeTopicContextMenu = useCallback(() => setCtxMenu(null), []);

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

  const manual = useTopicGroups(
    state.mainList,
    state.pool,
    projects,
    { agents, topics: topics.filter((x) => x.id !== companionTopicId), onOpenMemberSettings },
    onGroupsChanged,
    (id) => (onNewTopicWithProject ? onNewTopicWithProject(id) : onNewTopic()),
    state.expandProjectSection,
  );

  const showMainSection =
    state.filterActive ||
    state.projectGroups.length > 0 ||
    state.mainList.length > 0 ||
    topics.length > 0 ||
    archivedTopics.length > 0;
  const hasAnyTopicsInWorkspace =
    state.projectGroups.length > 0 || topics.length > 0 || archivedTopics.length > 0;
  const showPinnedSection = !state.archivedOnly && !state.pinnedOnly && state.pinnedItems.length > 0;
  const allActivePinned =
    !state.filterActive &&
    !state.query.trim() &&
    state.pinnedItems.length > 0 &&
    state.regularItems.length === 0 &&
    state.projectGroups.length === 0;

  const pinnedZoneUnits = useMemo<SidebarTopUnit[]>(
    () =>
      state.pinnedItems.map((tp) => ({
        key: `pin::${tp.id}`,
        kind: "topic",
        pinned: true,
        pinSortOrder: tp.sortOrder ?? 0,
        pinTopicIds: [tp.id],
        manualSortOrder: tp.sortOrder ?? 0,
        allTopicIds: [tp.id],
        latestCreatedAt: tp.createdAt || "",
        latestActivity: tp.lastActivityAt || tp.updatedAt || tp.createdAt || "",
        tieBreakId: tp.id,
        topic: tp,
        rows: [],
      })),
    [state.pinnedItems],
  );
  const canDragGlobalPinned =
    canDragUnitInZone(true, state.viewPrefs, state.dragGuard) &&
    state.pinnedItems.length > 1 &&
    Boolean(onReorderTopics);

  const mainSectionTitle = state.archivedOnly
    ? L("已归档话题", "Archived topics")
    : state.filterActive
      ? L("筛选结果", "Filtered")
      : state.useProjectGroups
        ? L("项目", "Projects")
        : L("全部话题", "All topics");
  const mainSectionCount = state.filterActive
    ? `${state.mainList.length}/${state.pool.length}`
    : `${state.regularItems.length}`;

  const rowCtx: SidebarRowContext = {
    activeTopicId,
    isTopicSelectionAllowed,
    manuallyUnreadTopicId,
    ctxMenuTopicId: ctxMenu?.topic.id ?? null,
    activeScheduleTopicIds,
    topicPendingCounts,
    renamingTopicId,
    renameDraft,
    renameInputRef,
    onRenameDraftChange: setRenameDraft,
    onCommitRename: commitRenameTopic,
    onCancelRename: cancelRenameTopic,
    draggingKey: drag.draggingKey,
    draggingZone: drag.draggingZone,
    dropSlot: drag.dropSlot,
    dragStateRef: drag.dragStateRef,
    suppressClickRef: drag.suppressClickRef,
    startZonePointerDrag: drag.startZonePointerDrag,
    onReorderTopics: onReorderTopics ? handleReorderSafe : undefined,
    onReorderTopicsRef,
    viewPrefs: state.viewPrefs,
    dragGuard: state.dragGuard,
    onSelectTopic,
    onOpenContextMenu: openTopicContextMenu,
    onTogglePin: handleTogglePinSafe,
    onArchiveTopic,
    onUnarchiveTopic,
    onSpawnSubtopic,
    onToggleParentCollapsed: state.toggleParentCollapsed,
  };

  const renderPinnedRows = (enableDrag: boolean) =>
    state.pinnedItems.map((topic, idx) => (
      <SidebarTopicRow
        key={topic.id}
        topic={topic}
        urgentStyle={state.filterActive}
        pinnedOrigin={state.showPinnedOrigin ? formatPinnedOriginInfo(topic) : undefined}
        unitDrag={
          enableDrag
            ? {
                zoneId: "unit:__global__:pin",
                key: `global::pin::${topic.id}`,
                index: idx,
                zoneUnits: pinnedZoneUnits,
                pinnedZone: true,
              }
            : undefined
        }
        ctx={rowCtx}
      />
    ));

  return (
    <aside
      className="sidebar"
      ref={sidebarRef}
      style={width !== undefined ? { width } : undefined}
    >
      {!hideTopSearchBar && (
        <SidebarSearchStrip
          query={state.query}
          onQueryChange={state.setQuery}
          onOpenSearch={onOpenSearch}
          notificationsMuted={notificationsMuted}
          onToggleMute={onToggleMute}
        />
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
                {companionTopic?.status === "working" && <WorkingIndicator size={11} />}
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
          <span className="sb-inbox-right">
            <span className={`sb-inbox-badge${inboxPendingCount === 0 ? " is-zero" : ""}`}>
              {inboxPendingCount > 99 ? "99+" : inboxPendingCount}
            </span>
            <span className="sb-right-slot" aria-hidden="true" />
          </span>
        </button>
      </div>

      <div className="sb-topic-list-wrap">
        {manual.overlay}
        {manual.batchList || (
          <div className="topic-list" ref={listRef}>
            {!hasAnyTopicsInWorkspace && !state.filterActive && (
              <div className="sb-empty">
                {state.query.trim() ? L("没有匹配的话题", "No matching topics") : styleCopy.emptyTopicsLabel}
              </div>
            )}

            {!state.filterActive && !state.archivedOnly && showPinnedSection && (
              <div className="sb-section sb-pinned-section" ref={pinnedSectionRef}>
                <div className="sb-section-head sb-pinned-head">
                  <span className="sb-section-head-left">
                    <span>{L("置顶", "Pinned")}</span>
                  </span>
                  <span className="sb-section-head-right">
                    <span className="sb-count">{state.pinnedItems.length}</span>
                    <span className="sb-right-slot" aria-hidden="true" />
                  </span>
                </div>
                <div className="sb-unit-list">{renderPinnedRows(canDragGlobalPinned)}</div>
              </div>
            )}

            {showMainSection && (
              <div className="sb-section">
                <div className="sb-section-head">
                  <span className="sb-section-head-left">
                    <span>{mainSectionTitle}</span>
                    {state.viewPrefs.sortBy !== "activity" && (
                      <span className="sb-sort-hint">
                        {getSortLabel(state.viewPrefs.sortBy, resolvedLocale)}
                      </span>
                    )}
                  </span>
                  <span className="sb-section-head-right">
                    <span className="sb-count">{mainSectionCount}</span>
                    <button
                      ref={filterBtnRef}
                      type="button"
                      className={`sb-filter-btn${filterOpen ? " is-open" : ""}${state.filterActive ? " has-filter" : ""}`}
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

                {state.filterActive && (
                  <SidebarFilterChips
                    filter={state.filter}
                    projectNameById={state.projectNameById}
                    agentById={state.agentById}
                    onToggleStatus={state.toggleStatus}
                    onToggleProject={state.toggleProject}
                    onToggleAgent={state.toggleAgent}
                    onResetFilters={state.resetFilters}
                  />
                )}

                {state.filterActive && !state.archivedOnly && showPinnedSection && (
                  <div className="sb-pinned-section sb-pinned-in-filter" ref={pinnedSectionRef}>
                    <div className="sb-section-head sb-pinned-head">
                      <span className="sb-section-head-left">
                        <span>{L("置顶", "Pinned")}</span>
                      </span>
                      <span className="sb-section-head-right">
                        <span className="sb-count">{state.pinnedItems.length}</span>
                        <span className="sb-right-slot" aria-hidden="true" />
                      </span>
                    </div>
                    <div className="sb-unit-list">{renderPinnedRows(false)}</div>
                  </div>
                )}

                {state.pinnedOnly ? (
                  state.pinnedItems.length > 0 ? (
                    <div className="sb-unit-list">{renderPinnedRows(false)}</div>
                  ) : (
                    <div className="sb-empty">
                      <span>{L("当前条件下没有匹配的置顶话题", "No pinned topics match current filters")}</span>
                      <button type="button" className="sb-empty-reset" onClick={state.resetFilters}>
                        {L("清空筛选", "Clear filters")}
                      </button>
                    </div>
                  )
                ) : state.useProjectGroups && state.projectGroups.length > 0 ? (
                  <SidebarProjectGroups
                    projectGroups={state.projectGroups}
                    draggableProjectIds={state.draggableProjectIds}
                    canDragProjectsNow={state.canDragProjectsNow}
                    archivedOnly={state.archivedOnly}
                    filterActive={state.filterActive}
                    collapsedProjectIds={state.collapsedProjectIds}
                    onToggleProjectCollapsed={state.toggleProjectCollapsed}
                    onReorderProjectOrder={state.setProjectOrder}
                    onNewTopicWithProject={onNewTopicWithProject}
                    onJumpToPinned={scrollToPinnedSection}
                    manual={manual}
                    rowCtx={rowCtx}
                  />
                ) : state.useTopicTree && state.builtTree.units.length > 0 ? (
                  <SidebarUnitsList
                    units={state.builtTree.units}
                    hasTreeBranches={state.builtTree.hasTreeBranches}
                    groupId="__all__"
                    showMultiProjectHint={false}
                    ctx={rowCtx}
                  />
                ) : state.regularList.length > 0 ? (
                  state.regularList.map((topic) => (
                    <SidebarTopicRow
                      key={topic.id}
                      topic={topic}
                      urgentStyle={state.filterActive}
                      ctx={rowCtx}
                    />
                  ))
                ) : allActivePinned ? null : state.filterActive && state.pinnedItems.length > 0 ? null : state.filterActive || state.query.trim() ? (
                  <div className="sb-empty">
                    <span>{L("当前条件下没有匹配的话题", "No topics match current filters")}</span>
                    {state.filterActive && (
                      <button type="button" className="sb-empty-reset" onClick={state.resetFilters}>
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
          </div>
        )}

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
          viewPrefs={state.viewPrefs}
          onChangeGroupBy={state.handleChangeGroupBy}
          onChangeSortBy={state.handleChangeSortBy}
          filter={state.filter}
          filterActive={state.filterActive}
          matchedCount={state.mainList.length}
          statusCounts={state.statusCounts}
          filterProjects={state.filterProjects}
          unassignedCount={state.unassignedCount}
          agents={agents}
          onToggleStatus={state.toggleStatus}
          onToggleProject={state.toggleProject}
          onToggleAgent={state.toggleAgent}
          onResetFilters={state.resetFilters}
        />
      )}
      <TopicContextMenu
        onGroup={manual.context}
        menu={ctxMenu}
        canInsertToComposer={Boolean(
          onInsertTopicRef &&
            ctxMenu &&
            (newTopicActive ||
              (chatViewActive && activeTopicId && ctxMenu.topic.id !== activeTopicId)),
        )}
        isManuallyUnread={Boolean(ctxMenu && ctxMenu.topic.id === manuallyUnreadTopicId)}
        onClose={closeTopicContextMenu}
        onTogglePin={handleTogglePinSafe}
        onStartRename={startRenameTopic}
        onSpawnSubtopic={onSpawnSubtopic}
        onDetachTopic={onDetachTopic}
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
