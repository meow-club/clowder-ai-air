import { ChevronRight, Folder, Inbox, Plus } from "lucide-react";
import type { ReactNode } from "react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  canDragCrossGroupInProject,
  canDragUnitInZone,
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  writeSidebarProjectOrder,
  type SidebarProjectGroup,
} from "../../lib/sidebarView";
import { movePinnedUnit } from "../../lib/topicFilter";
import type { SidebarTopUnit } from "../../lib/topicTree";
import type { SectionDragConfig } from "../TopicGroups";
import { WorkingIndicator } from "../WorkingIndicator";
import {
  SidebarTopicRow,
  type SidebarRowContext,
} from "./SidebarTopicRows";
import { SidebarUnitsList } from "./SidebarUnitsList";

interface ManualGroupRenderer {
  actions: (project: Project) => ReactNode;
  progress: (project: Project) => ReactNode;
  saveGroupOrder?: (project: Project, nextOrder: string[]) => void;
  section: (
    project: Project,
    name: string,
    topics: Topic[],
    collapsed: boolean,
    onToggle: () => void,
    children: ReactNode,
    pinnedCount?: number,
    onJumpToPinned?: (targetTopicId?: string) => void,
    firstPinnedTopicId?: string,
    dragCfg?: SectionDragConfig,
  ) => ReactNode;
}

function buildSectionTopicUnits(topics: Topic[]): SidebarTopUnit[] {
  return topics.map((t) => ({
    kind: "topic" as const,
    key: t.id,
    pinned: Boolean(t.pinned && !t.archived),
    topic: t,
    rows: [],
    allTopicIds: [t.id],
    pinTopicIds: t.pinned ? [t.id] : [],
    pinSortOrder: t.sortOrder ?? 0,
    manualSortOrder: t.sortOrder ?? 0,
    latestCreatedAt: t.createdAt ?? "",
    latestActivity: t.lastActivityAt ?? "",
    tieBreakId: t.id,
  }));
}

function UngroupedDropArea({
  group,
  canCrossGroup,
  onJumpToPinned,
  rowCtx,
}: {
  group: SidebarProjectGroup;
  canCrossGroup: boolean;
  onJumpToPinned?: (targetTopicId?: string) => void;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const showUngroupedPinnedNotice =
    group.ungroupedPinnedCount > 0 && group.tree.units.length === 0;
  const showUngroupedDrop =
    Boolean(group.project) &&
    rowCtx.draggingProjectId === group.id &&
    Boolean(rowCtx.draggingSourceGroup) &&
    group.tree.units.length === 0;
  const isUngroupedDropInto =
    Boolean(group.project) &&
    rowCtx.draggingProjectId === group.id &&
    rowCtx.dropTargetGroup === "" &&
    Boolean(rowCtx.draggingSourceGroup);

  return (
    <div
      className={`sb-ungrouped-drop-wrap${isUngroupedDropInto ? " is-drop-into" : ""}`}
      data-drop-project={group.project ? group.id : undefined}
      data-drop-group={group.project ? "" : undefined}
    >
      {showUngroupedDrop && (
        <div className={`tg-ungrouped-drop${isUngroupedDropInto ? " is-drop-into" : ""}`}>
          {L("移出到未分组", "Move to ungrouped")}
        </div>
      )}
      {showUngroupedPinnedNotice ? (
        <div className="tg-all-pinned-note">
          <span>
            {group.sections.length > 0
              ? L(
                  `${group.ungroupedPinnedCount} 个未分组会话已置顶`,
                  `${group.ungroupedPinnedCount} ungrouped pinned`,
                )
              : L(
                  `全部 ${group.ungroupedPinnedCount} 个会话已置顶`,
                  `All ${group.ungroupedPinnedCount} pinned`,
                )}
          </span>
          {onJumpToPinned && (
            <button
              type="button"
              className="tg-all-pinned-link"
              onClick={() =>
                onJumpToPinned(group.firstUngroupedPinnedTopicId ?? group.firstPinnedTopicId)
              }
            >
              {L("查看置顶", "View pinned")}
            </button>
          )}
        </div>
      ) : (
        <SidebarUnitsList
          units={group.tree.units}
          hasTreeBranches={group.tree.hasTreeBranches}
          groupId={group.id}
          project={group.project}
          allowCrossGroup={canCrossGroup}
          showMultiProjectHint
          ctx={rowCtx}
        />
      )}
    </div>
  );
}

function ProjectGroupBody({
  group,
  filterActive,
  collapsedProjectIds,
  onToggleProjectCollapsed,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  group: SidebarProjectGroup;
  filterActive: boolean;
  collapsedProjectIds: Record<string, boolean>;
  onToggleProjectCollapsed: (projectId: string) => void;
  onJumpToPinned?: (targetTopicId?: string) => void;
  manual: ManualGroupRenderer;
  rowCtx: SidebarRowContext;
}) {
  const canDragSections =
    Boolean(group.project) &&
    canDragCrossGroupInProject(rowCtx.viewPrefs, rowCtx.dragGuard) &&
    !filterActive;
  const fullGroupOrder = group.project?.topicGroups ?? [];
  const fullGroupIdxMap = new Map(fullGroupOrder.map((n, i) => [n, i]));
  const canReorderTopicsInGroup =
    canDragUnitInZone(false, rowCtx.viewPrefs, rowCtx.dragGuard) &&
    Boolean(rowCtx.onReorderTopics);
  const canCrossGroup = canDragSections && Boolean(rowCtx.onMoveTopicToGroup);

  return (
    <div className="sb-proj-group-body">
      {group.sections.map(({ name, topics, pinnedCount, firstPinnedTopicId }) => {
        const key = `${group.id}::${name}`;
        const sectionUnits = buildSectionTopicUnits(topics);
        const fullIdx = fullGroupIdxMap.get(name) ?? -1;
        const dragCfg: SectionDragConfig | undefined =
          canDragSections && group.project && fullIdx >= 0
            ? {
                zoneId: `group:${group.id}`,
                index: fullIdx,
                total: fullGroupOrder.length,
                draggingKey: rowCtx.draggingKey,
                draggingZone: rowCtx.draggingZone,
                dropSlot: rowCtx.dropSlot,
                draggingProjectId: rowCtx.draggingProjectId,
                dropTargetGroup: rowCtx.dropTargetGroup,
                dragStateRef: rowCtx.dragStateRef,
                suppressClickRef: rowCtx.suppressClickRef,
                startZonePointerDrag: rowCtx.startZonePointerDrag,
                onReorderGroups: (fromIdx, slot) => {
                  const reordered = movePinnedUnit(fullGroupOrder, fromIdx, slot);
                  if (reordered) manual.saveGroupOrder?.(group.project!, reordered);
                },
              }
            : undefined;
        return manual.section(
          group.project!,
          name,
          topics,
          !!collapsedProjectIds[key],
          () => onToggleProjectCollapsed(key),
          topics.map((t, idx) => (
            <SidebarTopicRow
              key={t.id}
              topic={t}
              urgentStyle={filterActive}
              unitDrag={
                canDragSections && group.project
                  ? {
                      zoneId: `unit:${group.id}:g:${name}`,
                      key: `${group.id}::g:${name}::${t.id}`,
                      index: idx,
                      zoneUnits: sectionUnits,
                      pinnedZone: false,
                      projectId: group.id,
                      sourceGroup: name,
                      canReorderInZone: canReorderTopicsInGroup,
                      allowCrossGroup: canCrossGroup,
                      onCrossGroupDrop: canCrossGroup
                        ? (targetGroup, topic) => rowCtx.onMoveTopicToGroup?.(group.project!, topic, targetGroup)
                        : undefined,
                      onReorderBlocked: !canReorderTopicsInGroup ? rowCtx.onNotifyManualSortNeeded : undefined,
                    }
                  : undefined
              }
              ctx={rowCtx}
            />
          )),
          pinnedCount,
          onJumpToPinned,
          firstPinnedTopicId,
          dragCfg,
        );
      })}
      <UngroupedDropArea
        group={group}
        canCrossGroup={canCrossGroup}
        onJumpToPinned={onJumpToPinned}
        rowCtx={rowCtx}
      />
    </div>
  );
}

export function SidebarProjectGroups({
  projectGroups,
  draggableProjectIds,
  canDragProjectsNow,
  archivedOnly,
  filterActive,
  collapsedProjectIds,
  onToggleProjectCollapsed,
  onReorderProjectOrder,
  onNewTopicWithProject,
  onJumpToPinned,
  manual,
  rowCtx,
}: {
  projectGroups: SidebarProjectGroup[];
  draggableProjectIds: string[];
  canDragProjectsNow: boolean;
  archivedOnly: boolean;
  filterActive: boolean;
  collapsedProjectIds: Record<string, boolean>;
  onToggleProjectCollapsed: (projectId: string) => void;
  onReorderProjectOrder: (updater: (prev: string[]) => string[]) => void;
  onNewTopicWithProject?: (projectId: string | null) => void;
  onJumpToPinned?: (targetTopicId?: string) => void;
  manual: ManualGroupRenderer;
  rowCtx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const projDragIdxMap = new Map(draggableProjectIds.map((id, i) => [id, i]));

  return (
    <div className="sb-proj-list">
      {projectGroups.map((group) => {
        const isUnassigned = group.id === NO_PROJECT_GROUP_ID;
        const projDragIdx =
          canDragProjectsNow && !isUnassigned ? (projDragIdxMap.get(group.id) ?? -1) : -1;
        const projDraggable = projDragIdx >= 0;
        const dragCur = rowCtx.dragStateRef.current;
        const inProjZone = projDraggable && rowCtx.draggingZone === "projects" && dragCur !== null;
        const isProjDragging = inProjZone && rowCtx.draggingKey === group.id;
        const showProjDropBefore =
          inProjZone &&
          rowCtx.dropSlot !== null &&
          rowCtx.dropSlot <= dragCur.groupEnd &&
          rowCtx.dropSlot === projDragIdx;
        const showProjDropAfter =
          inProjZone &&
          rowCtx.dropSlot !== null &&
          rowCtx.dropSlot === dragCur.groupEnd + 1 &&
          projDragIdx === dragCur.groupEnd;

        const projHasActiveCollapsed =
          group.collapsed && rowCtx.isTopicSelectionAllowed && group.hasActiveTopic;

        return (
          <div
            key={group.id}
            data-project-id={group.id}
            data-drag-zone={projDraggable ? "projects" : undefined}
            className={`sb-proj-group${isProjDragging ? " is-dragging" : ""}${showProjDropBefore ? " is-drop-before" : ""}${showProjDropAfter ? " is-drop-after" : ""}`}
          >
            <div
              className={`sb-proj-group-row${projHasActiveCollapsed ? " has-active-collapsed" : ""}`}
              onPointerDown={
                projDraggable
                  ? (e) =>
                      rowCtx.startZonePointerDrag(e, {
                        kind: "project",
                        zoneId: "projects",
                        key: group.id,
                        fromIndex: projDragIdx,
                        totalInZone: draggableProjectIds.length,
                        onCommit: (slot) => {
                          const reordered = movePinnedUnit(draggableProjectIds, projDragIdx, slot);
                          if (!reordered) return;
                          onReorderProjectOrder((prev) => {
                            const next = mergeReorderedProjectOrder(prev, reordered);
                            writeSidebarProjectOrder(next);
                            return next;
                          });
                        },
                      })
                  : undefined
              }
              onClick={() => {
                if (rowCtx.suppressClickRef.current) {
                  rowCtx.suppressClickRef.current = false;
                  return;
                }
                onToggleProjectCollapsed(group.id);
              }}
            >
              <button
                type="button"
                className={`sb-tree-twisty${group.collapsed ? "" : " is-open"}`}
                aria-label={group.collapsed ? L("展开项目", "Expand project") : L("折叠项目", "Collapse project")}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleProjectCollapsed(group.id);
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
                {group.collapsed && group.hasUrgent ? (
                  <span className="dot" style={{ background: "var(--amber)" }} />
                ) : group.collapsed && group.hasWorking ? (
                  <WorkingIndicator size={11} title={L("包含干活中话题", "Contains working topics")} />
                ) : null}
                <span className="sb-count">{group.count}</span>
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
                    onClick={() => onNewTopicWithProject(isUnassigned ? null : group.id)}
                  >
                    <Plus size={12} />
                  </button>
                </div>
              )}
              {group.project ? (
                manual.actions(group.project)
              ) : (
                <span className="sb-right-slot" aria-hidden="true" />
              )}
            </div>
            {group.project && manual.progress(group.project)}
            {!group.collapsed && (
              <ProjectGroupBody
                group={group}
                filterActive={filterActive}
                collapsedProjectIds={collapsedProjectIds}
                onToggleProjectCollapsed={onToggleProjectCollapsed}
                onJumpToPinned={onJumpToPinned}
                manual={manual}
                rowCtx={rowCtx}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}
