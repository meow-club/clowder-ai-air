import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Clock,
  Infinity as InfinityIcon,
  Pin,
  Plus,
} from "lucide-react";
import { Fragment } from "react";
import { STATUS_META, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import {
  canDragUnitInZone,
  collectReorderedTopicIdsForZone,
} from "../../lib/sidebarView";
import { movePinnedUnit } from "../../lib/topicFilter";
import type { SidebarTopUnit } from "../../lib/topicTags";
import { WorkingIndicator } from "../WorkingIndicator";
import {
  SidebarTopicRow,
  type SidebarRowContext,
  type UnitDragMeta,
} from "./SidebarTopicRows";

export function SidebarUnitsList({
  units,
  hasTaggedTopics,
  groupId,
  showMultiProjectHint,
  ctx,
}: {
  units: SidebarTopUnit[];
  hasTaggedTopics: boolean;
  groupId: string;
  showMultiProjectHint: boolean;
  ctx: SidebarRowContext;
}) {
  const { L } = useI18n();
  const pinnedZone = units.filter((u) => u.pinned);
  const unpinnedZone = units.filter((u) => !u.pinned);

  const renderTopicTitleContent = (topic: Topic) => {
    if (ctx.renamingTopicId === topic.id) {
      return (
        <input
          ref={ctx.renameInputRef}
          type="text"
          className="topic-row-rename-input"
          value={ctx.renameDraft}
          aria-label={L("重命名话题", "Rename topic")}
          onClick={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.stopPropagation()}
          onChange={(e) => ctx.onRenameDraftChange(e.target.value)}
          onBlur={() => ctx.onCommitRename(topic)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              ctx.onCommitRename(topic);
            } else if (e.key === "Escape") {
              e.preventDefault();
              ctx.onCancelRename();
            }
          }}
        />
      );
    }
    return <span className="topic-row-title">{topic.title}</span>;
  };

  return (
    <div className={hasTaggedTopics ? "sb-tag-tree" : "sb-unit-list"}>
      {units.map((unit) => {
        const zoneUnits = unit.pinned ? pinnedZone : unpinnedZone;
        const zoneId = `unit:${groupId}:${unit.pinned ? "pin" : "unpin"}`;
        const zoneDraggable =
          canDragUnitInZone(unit.pinned, ctx.viewPrefs, ctx.dragGuard) &&
          zoneUnits.length > 1 &&
          Boolean(ctx.onReorderTopics);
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
          return (
            <SidebarTopicRow
              key={unit.topic.id}
              topic={unit.topic}
              urgentStyle={false}
              unitDrag={unitDrag}
              showMultiProjectHint={showMultiProjectHint}
              ctx={ctx}
            />
          );
        }

        const renderedRows = unit.rows.map((row) => {
          const padLeft = 8 + row.visualDepth * 13;
          const guides: number[] = [];
          for (let g = 1; g <= row.visualDepth; g++) {
            guides.push(8 + (g - 1) * 13 + 6);
          }

          if (row.kind === "group") {
            const hasActiveCollapsed =
              row.collapsed && ctx.isTopicSelectionAllowed && row.descendantActive;
            return (
              <div
                key={`${groupId}:${row.key}`}
                className={`sb-tag-group-row${hasActiveCollapsed ? " has-active-collapsed" : ""}`}
                style={{ paddingLeft: `${padLeft}px` }}
                onClick={() => {
                  if (ctx.suppressClickRef.current) {
                    ctx.suppressClickRef.current = false;
                    return;
                  }
                  ctx.onToggleTagCollapsed(row.tagPath);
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
                    ctx.onToggleTagCollapsed(row.tagPath);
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
                    <WorkingIndicator size={11} title={L("包含干活中话题", "Contains working topics")} />
                  ) : null}
                  <span>{row.descendantCount}</span>
                </span>
                <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                  {ctx.onNewTopicWithTag && (
                    <button
                      type="button"
                      className="icon-btn sb-row-act"
                      title={L(`在「${row.groupName}」下新建话题`, `New topic under "${row.groupName}"`)}
                      aria-label={L("在此分组下新建话题", "New topic in this group")}
                      onClick={() => ctx.onNewTopicWithTag?.(row.tagPath)}
                    >
                      <Plus size={12} />
                    </button>
                  )}
                  {ctx.onArchiveTagBranch && (
                    <button
                      type="button"
                      className="icon-btn sb-row-act"
                      title={L(`归档「${row.groupName}」下的话题`, `Archive topics under "${row.groupName}"`)}
                      aria-label={L("归档整个标签分组", "Archive entire tag group")}
                      onClick={() => ctx.onArchiveTagBranch?.(row.tagPath)}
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
          const isSelected = ctx.isTopicSelectionAllowed && t.id === ctx.activeTopicId;
          const unread =
            (!isSelected || t.id === ctx.manuallyUnreadTopicId) &&
            !t.archived &&
            (t.unreadCount ?? 0) > 0;
          const isCtxOpen = ctx.ctxMenuTopicId === t.id;
          const isWorking = t.status === "working";
          const isUrgentStatus = t.status === "needs_reply" || t.status === "error";
          const hasActiveSchedule = Boolean(ctx.activeScheduleTopicIds?.has(t.id));
          const extraProjectCount =
            showMultiProjectHint && t.projects.length > 1 ? t.projects.length - 1 : 0;
          const hasActiveCollapsed =
            row.collapsed && ctx.isTopicSelectionAllowed && row.descendantActive && !isSelected;

          return (
            <div
              key={`${groupId}:${row.key}`}
              className={`topic-row is-compact sb-tree-topic-row${isSelected ? " is-selected" : ""}${isCtxOpen ? " is-ctx-open" : ""}${hasActiveCollapsed ? " has-active-collapsed" : ""}${unread ? " is-unread" : ""}${t.archived ? " is-archived" : ""}`}
              style={{ paddingLeft: `${padLeft}px` }}
              onClick={() => {
                if (ctx.suppressClickRef.current) {
                  ctx.suppressClickRef.current = false;
                  return;
                }
                ctx.onSelectTopic(t.id);
              }}
              onContextMenu={(e) => ctx.onOpenContextMenu(e, t)}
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
                      ctx.onToggleTagCollapsed(row.tagPath);
                    }}
                  >
                    <ChevronRight size={11} />
                  </button>
                )}
                {isWorking && <WorkingIndicator size={13} title={L("干活中", "Working")} />}
                {!isWorking && isUrgentStatus && (
                  <span className="dot" style={{ background: st.color }} title={st.label} aria-label={st.label} />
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
                {!t.archived && (ctx.topicPendingCounts?.get(t.id) ?? 0) > 0 && (
                  <span
                    className="topic-row-pending"
                    title={L(
                      `${ctx.topicPendingCounts?.get(t.id)} 项待审批/拍板`,
                      `${ctx.topicPendingCounts?.get(t.id)} pending approvals/decisions`,
                    )}
                  >
                    {ctx.topicPendingCounts?.get(t.id)}
                  </span>
                )}
                {unread && (
                  <span className="topic-row-unread" title={L(`${t.unreadCount} 条未读消息`, `${t.unreadCount} unread messages`)}>
                    {t.unreadCount > 99 ? "99+" : t.unreadCount}
                  </span>
                )}
                <div className="topic-row-actions" onClick={(e) => e.stopPropagation()}>
                  {!t.archived && ctx.onSpawnSubtopic && (
                    <button
                      type="button"
                      className="icon-btn sb-row-act"
                      title={L("在此下新建子话题", "New subtopic here")}
                      aria-label={L("在此下新建子话题", "New subtopic here")}
                      onClick={() => ctx.onSpawnSubtopic?.(t, row.tagPath)}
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
                      onClick={() => ctx.onTogglePin(t)}
                    >
                      <Pin size={12} fill={t.pinned ? "currentColor" : "none"} />
                    </button>
                  )}
                  {t.archived ? (
                    ctx.onUnarchiveTopic && (
                      <button
                        type="button"
                        className="icon-btn sb-row-act"
                        title={L("恢复到活跃话题", "Restore to active topics")}
                        aria-label={L("取消归档", "Unarchive")}
                        onClick={() => ctx.onUnarchiveTopic?.(t)}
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
                      onClick={() => ctx.onArchiveTopic(t)}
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
          const dragCur = ctx.dragStateRef.current;
          const inActiveZone = ctx.draggingZone === unitDrag.zoneId && dragCur !== null;
          const isUnitDragging = inActiveZone && ctx.draggingKey === unitDrag.key;
          const showUnitDropBefore =
            inActiveZone &&
            ctx.dropSlot !== null &&
            ctx.dropSlot <= dragCur.groupEnd &&
            ctx.dropSlot === unitDrag.index;
          const showUnitDropAfter =
            inActiveZone &&
            ctx.dropSlot !== null &&
            ctx.dropSlot === dragCur.groupEnd + 1 &&
            unitDrag.index === dragCur.groupEnd;
          return (
            <div
              key={`${groupId}:${unit.key}`}
              data-drag-zone={unitDrag.zoneId}
              className={`sb-drag-unit${isUnitDragging ? " is-dragging" : ""}${showUnitDropBefore ? " is-drop-before" : ""}${showUnitDropAfter ? " is-drop-after" : ""}`}
              onPointerDown={(e) =>
                ctx.startZonePointerDrag(e, {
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
                      ctx.onReorderTopicsRef.current?.(orderedIds);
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
}
