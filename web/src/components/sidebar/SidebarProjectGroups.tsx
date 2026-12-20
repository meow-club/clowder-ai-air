import { ChevronRight, Folder, Inbox, Plus } from "lucide-react";
import type { ReactNode } from "react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  mergeReorderedProjectOrder,
  NO_PROJECT_GROUP_ID,
  writeSidebarProjectOrder,
  type SidebarProjectGroup,
} from "../../lib/sidebarView";
import { movePinnedUnit } from "../../lib/topicFilter";
import { WorkingIndicator } from "../WorkingIndicator";
import {
  SidebarTopicRow,
  type SidebarRowContext,
} from "./SidebarTopicRows";
import { SidebarUnitsList } from "./SidebarUnitsList";

interface ManualGroupRenderer {
  actions: (project: Project) => ReactNode;
  progress: (project: Project) => ReactNode;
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
  ) => ReactNode;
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
  const { L } = useI18n();
  const showUngroupedPinnedNotice =
    group.ungroupedPinnedCount > 0 && group.tree.units.length === 0;

  return (
    <div className="sb-proj-group-body">
      {group.sections.map(({ name, topics, pinnedCount, firstPinnedTopicId }) => {
        const key = group.id + "::" + name;
        return manual.section(
          group.project!,
          name,
          topics,
          !!collapsedProjectIds[key],
          () => onToggleProjectCollapsed(key),
          topics.map((t) => (
            <SidebarTopicRow key={t.id} topic={t} urgentStyle={filterActive} ctx={rowCtx} />
          )),
          pinnedCount,
          onJumpToPinned,
          firstPinnedTopicId,
        );
      })}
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
          showMultiProjectHint
          ctx={rowCtx}
        />
      )}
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

  return (
    <div className="sb-proj-list">
      {projectGroups.map((group) => {
        const isUnassigned = group.id === NO_PROJECT_GROUP_ID;
        const projDragIdx =
          canDragProjectsNow && !isUnassigned ? draggableProjectIds.indexOf(group.id) : -1;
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
