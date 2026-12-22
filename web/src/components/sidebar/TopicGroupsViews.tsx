import {
  Check,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  Plus,
} from "lucide-react";
import type { MutableRefObject, ReactNode } from "react";
import { createPortal } from "react-dom";
import type { GroupChanges, Project, SuggestTask, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { FolderTopicIndicators } from "../../lib/sidebarView";
import { SmartGroups, type SmartContext } from "./SmartGroups";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import type { DragStateSnapshot, StartZoneDragOptions } from "./useSidebarDrag";

export type TopicGroupPanel = {
  project: Project;
  mode: "actions" | "edit" | "move" | "remove" | "deleteProject";
  name?: string;
  topics?: Topic[];
  x: number;
  y: number;
};

export type TopicGroupToastState = {
  text: string;
  isError?: boolean;
  undo?: () => void;
};

export interface SectionDragConfig {
  zoneId: string;
  index: number;
  total: number;
  draggingKey: string | null;
  draggingZone: string | null;
  dropSlot: number | null;
  draggingProjectId: string | null;
  dropTargetGroup: string | null;
  dragStateRef: MutableRefObject<DragStateSnapshot | null>;
  suppressClickRef: MutableRefObject<boolean>;
  startZonePointerDrag: (e: React.PointerEvent<HTMLElement>, opts: StartZoneDragOptions) => void;
  onReorderGroups: (fromIndex: number, dropSlot: number) => void;
}

type LocalizeFn = (zh: string, en: string) => string;

function handleMenuKeyDown(e: React.KeyboardEvent<HTMLDivElement>, onClose: () => void) {
  if (e.key === "Escape") {
    e.preventDefault();
    onClose();
    return;
  }
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>("button.topic-ctx-item:not(:disabled)"),
  );
  if (items.length === 0) return;
  e.preventDefault();
  const curIdx = items.indexOf(document.activeElement as HTMLButtonElement);
  const nextIdx =
    e.key === "ArrowDown"
      ? curIdx < 0
        ? 0
        : (curIdx + 1) % items.length
      : curIdx <= 0
        ? items.length - 1
        : curIdx - 1;
  items[nextIdx]?.focus();
}

export function TopicGroupNameForm({
  panel,
  busy,
  onClose,
  onMoveCreate,
  onRenameGroup,
  onCreateGroup,
}: {
  panel: TopicGroupPanel;
  busy: boolean;
  onClose: () => void;
  onMoveCreate: (project: Project, topics: Topic[], name: string) => void;
  onRenameGroup: (project: Project, fromName: string, toName: string) => void;
  onCreateGroup: (project: Project, name: string) => void;
}) {
  const { L } = useI18n();
  const { project, name, topics = [], mode } = panel;
  return (
    <form
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
      onSubmit={(e) => {
        e.preventDefault();
        const n = String(new FormData(e.currentTarget).get("name")).trim();
        if (!n) return;
        if (name === n) {
          onClose();
          return;
        }
        if (mode === "move") onMoveCreate(project, topics, n);
        else if (name) onRenameGroup(project, name, n);
        else onCreateGroup(project, n);
      }}
    >
      <input
        name="name"
        autoFocus
        onFocus={(e) => e.target.select()}
        required
        maxLength={60}
        defaultValue={name}
        placeholder={L("分组名称", "Group name")}
      />
      {name && (
        <button type="button" onClick={onClose}>
          {L("取消", "Cancel")}
        </button>
      )}
      <button type="submit" disabled={busy}>
        {mode === "move" ? L("新建并移入", "Create & move") : L("保存", "Save")}
      </button>
    </form>
  );
}

export function TopicGroupActionButton({
  project,
  name,
  triggerRef,
  onOpenPanel,
}: {
  project: Project;
  name?: string;
  triggerRef: MutableRefObject<HTMLButtonElement | null>;
  onOpenPanel: (next: TopicGroupPanel) => void;
}) {
  const { L } = useI18n();
  function show(e: React.MouseEvent<HTMLButtonElement>) {
    e.preventDefault();
    e.stopPropagation();
    triggerRef.current = e.currentTarget;
    const rect = e.currentTarget.getBoundingClientRect();
    const keyboard = !e.clientX && !e.clientY;
    onOpenPanel({
      project,
      name,
      mode: "actions",
      x: keyboard ? rect.left : e.clientX,
      y: keyboard ? rect.bottom : e.clientY,
    });
  }
  return (
    <button
      type="button"
      className="tg-more"
      aria-label={L("分组操作", "Group actions")}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={show}
      onContextMenu={show}
    >
      <Ellipsis size={15} />
    </button>
  );
}

export function TopicGroupSection({
  project,
  name,
  topics,
  closed,
  toggle,
  children,
  pinnedCount = 0,
  onJumpToPinned,
  firstPinnedTopicId,
  dragCfg,
  indicators,
  editingPanel,
  error,
  busy,
  hasProjectTopics,
  actionButton,
  onOpenContextMenu,
  onCloseEdit,
  onMoveCreate,
  onRenameGroup,
  onCreateGroup,
  onOrganize,
}: {
  project: Project;
  name: string;
  topics: Topic[];
  closed: boolean;
  toggle: () => void;
  children: ReactNode;
  pinnedCount?: number;
  onJumpToPinned?: (targetTopicId?: string) => void;
  firstPinnedTopicId?: string;
  dragCfg?: SectionDragConfig;
  indicators?: FolderTopicIndicators;
  editingPanel?: TopicGroupPanel;
  error: string;
  busy: boolean;
  hasProjectTopics: boolean;
  actionButton: ReactNode;
  onOpenContextMenu: (e: React.MouseEvent) => void;
  onCloseEdit: () => void;
  onMoveCreate: (project: Project, topics: Topic[], name: string) => void;
  onRenameGroup: (project: Project, fromName: string, toName: string) => void;
  onCreateGroup: (project: Project, name: string) => void;
  onOrganize: () => void;
}) {
  const { L } = useI18n();
  const dragCur = dragCfg?.dragStateRef.current;
  const inZone = Boolean(dragCfg && dragCfg.draggingZone === dragCfg.zoneId && dragCur);
  const isDragging = inZone && dragCfg?.draggingKey === `${project.id}::g::${name}`;
  const showBefore =
    inZone &&
    dragCfg?.dropSlot !== null &&
    dragCfg!.dropSlot! <= dragCur!.groupEnd &&
    dragCfg!.dropSlot === dragCfg!.index;
  const showAfter =
    inZone &&
    dragCfg?.dropSlot !== null &&
    dragCfg!.dropSlot === dragCur!.groupEnd + 1 &&
    dragCfg!.index === dragCur!.groupEnd;
  const isDropInto = Boolean(
    dragCfg && dragCfg.draggingProjectId === project.id && dragCfg.dropTargetGroup === name,
  );
  const unreadCount = indicators?.unreadCount ?? 0;
  const unreadTopicCount = indicators?.unreadTopicCount ?? 0;
  const showCollapsedUnread = closed && unreadCount > 0;
  const collapsedUnreadTitle = showCollapsedUnread
    ? L(
        `${unreadTopicCount} 个话题共 ${unreadCount} 条未读消息（共 ${topics.length} 个话题）`,
        `${unreadCount} unread in ${unreadTopicCount} ${unreadTopicCount === 1 ? "topic" : "topics"} (${topics.length} total)`,
      )
    : undefined;

  return (
    <div
      data-drag-zone={dragCfg && dragCfg.total > 1 ? dragCfg.zoneId : undefined}
      data-drop-project={project.id}
      data-drop-group={name}
      className={`tg-section${isDragging ? " is-dragging" : ""}${showBefore ? " is-drop-before" : ""}${showAfter ? " is-drop-after" : ""}${isDropInto ? " is-drop-into" : ""}`}
    >
      {editingPanel ? (
        <div className="tg-inline">
          <TopicGroupNameForm
            panel={editingPanel}
            busy={busy}
            onClose={onCloseEdit}
            onMoveCreate={onMoveCreate}
            onRenameGroup={onRenameGroup}
            onCreateGroup={onCreateGroup}
          />
          {error && <small role="alert">{error}</small>}
        </div>
      ) : (
        <div
          className={`tg-head${showCollapsedUnread ? " has-unread-collapsed" : ""}`}
          onContextMenu={onOpenContextMenu}
        >
          <button
            type="button"
            aria-expanded={!closed}
            onPointerDown={
              dragCfg && dragCfg.total > 1
                ? (e) =>
                    dragCfg.startZonePointerDrag(e, {
                      kind: "group",
                      zoneId: dragCfg.zoneId,
                      key: `${project.id}::g::${name}`,
                      fromIndex: dragCfg.index,
                      totalInZone: dragCfg.total,
                      projectId: project.id,
                      onCommit: (slot) => dragCfg.onReorderGroups(dragCfg.index, slot),
                    })
                : undefined
            }
            onClick={() => {
              if (dragCfg?.suppressClickRef.current) {
                dragCfg.suppressClickRef.current = false;
                return;
              }
              toggle();
            }}
          >
            <ChevronRight size={11} className={`tg-twisty${closed ? "" : " is-open"}`} />
            <FolderOpen size={13} className="tg-ico" />
            <span className="tg-name" title={name}>{name}</span>
            <span className="tg-meta">
              {closed && indicators?.hasUrgent ? (
                <span
                  className="dot"
                  style={{ background: "var(--amber)" }}
                  title={L("包含待回复或出错话题", "Contains topics awaiting reply or with errors")}
                />
              ) : closed && indicators?.hasWorking ? (
                <WorkingIndicator size={11} title={L("包含干活中话题", "Contains working topics")} />
              ) : null}
              {showCollapsedUnread ? (
                <span className="sb-folder-unread" title={collapsedUnreadTitle}>
                  {unreadCount > 99 ? "99+" : unreadCount}
                </span>
              ) : (
                <span className="sb-count">{topics.length}</span>
              )}
            </span>
          </button>
          {actionButton}
        </div>
      )}
      {!closed &&
        (topics.length ? (
          <div className="tg-members">{children}</div>
        ) : pinnedCount > 0 ? (
          <div className="tg-all-pinned-note">
            <span>{L(`${pinnedCount} 个会话已置顶`, `${pinnedCount} pinned`)}</span>
            {onJumpToPinned && (
              <button
                type="button"
                className="tg-all-pinned-link"
                onClick={() => onJumpToPinned(firstPinnedTopicId)}
              >
                {L("查看置顶", "View pinned")}
              </button>
            )}
          </div>
        ) : (
          <button type="button" className="tg-empty" onClick={onOrganize}>
            <Plus size={13} />
            {hasProjectTopics ? L("选择会话移入", "Choose topics") : L("新建话题", "New topic")}
          </button>
        ))}
    </div>
  );
}

function PopupItem({
  label,
  onClick,
  busy,
  disabled = false,
  checked = false,
  danger = false,
}: {
  label: string;
  onClick: () => void;
  busy: boolean;
  disabled?: boolean;
  checked?: boolean;
  danger?: boolean;
}) {
  return (
    <button
      type="button"
      className="topic-ctx-item"
      data-danger={danger || undefined}
      disabled={busy || checked || disabled}
      onClick={onClick}
    >
      {checked && <Check size={14} />}
      <span>{label}</span>
    </button>
  );
}

function PopupActionsContent({
  panel,
  project,
  groupOrder,
  busy,
  hasProjectTopics,
  canDeleteProject,
  onOpen,
  onMoveGroupStep,
  onOrganize,
  onOpenSmart,
  L,
}: {
  panel: TopicGroupPanel;
  project: Project;
  groupOrder: string[];
  busy: boolean;
  hasProjectTopics: boolean;
  canDeleteProject: boolean;
  onOpen: (next?: TopicGroupPanel, restoreFocus?: boolean) => void;
  onMoveGroupStep: (project: Project, name: string, delta: -1 | 1) => void;
  onOrganize: (project: Project) => void;
  onOpenSmart: (project: Project) => void;
  L: LocalizeFn;
}) {
  const { name } = panel;
  const groupIdx = name ? groupOrder.indexOf(name) : -1;
  return (
    <>
      <PopupItem
        label={name ? L("重命名", "Rename") : L("新建分组", "New group")}
        busy={busy}
        onClick={() => onOpen({ ...panel, mode: "edit" })}
      />
      {name && groupIdx >= 0 && groupOrder.length > 1 && (
        <>
          <PopupItem
            label={L("上移", "Move up")}
            busy={busy}
            disabled={groupIdx <= 0}
            onClick={() => onMoveGroupStep(project, name, -1)}
          />
          <PopupItem
            label={L("下移", "Move down")}
            busy={busy}
            disabled={groupIdx >= groupOrder.length - 1}
            onClick={() => onMoveGroupStep(project, name, 1)}
          />
        </>
      )}
      {name ? (
        <PopupItem
          label={L("解散分组", "Dissolve group")}
          busy={busy}
          onClick={() => onOpen({ ...panel, mode: "remove" })}
        />
      ) : (
        <PopupItem
          label={hasProjectTopics ? L("整理会话", "Organize topics") : L("新建话题", "New topic")}
          busy={busy}
          onClick={() => onOrganize(project)}
        />
      )}
      {!name && (
        <PopupItem
          label={project.autoGroupEnabled ? L("智能分组 · 自动归组已开启", "Smart groups · Auto on") : L("智能分组", "Smart groups")}
          busy={busy}
          onClick={() => {
            onOpen();
            onOpenSmart(project);
          }}
        />
      )}
      {!name && canDeleteProject && (
        <>
          <div className="topic-ctx-sep" />
          <PopupItem
            label={L("移除项目登记", "Remove project")}
            busy={busy}
            danger
            onClick={() => onOpen({ ...panel, mode: "deleteProject" })}
          />
        </>
      )}
    </>
  );
}

function PopupDeleteProjectContent({
  project,
  pool,
  busy,
  onDeleteProject,
  onCancel,
  L,
}: {
  project: Project;
  pool: Topic[];
  busy: boolean;
  onDeleteProject: (project: Project) => void;
  onCancel: () => void;
  L: LocalizeFn;
}) {
  const linked = pool.filter((t) => t.projects.some((pr) => pr.id === project.id)).length;
  return (
    <>
      <p>
        {linked > 0
          ? L(
              `移除项目「${project.name}」登记？将解绑关联的 ${linked} 个话题，本地目录与历史话题均会保留。`,
              `Remove "${project.name}"? ${linked} linked ${linked === 1 ? "topic" : "topics"} will be detached. Local files and topic history stay intact.`,
            )
          : L(
              `移除项目「${project.name}」登记？仅从列表移除，本地目录与历史话题均会保留。`,
              `Remove "${project.name}" from the project list? Local files and topic history stay intact.`,
            )}
      </p>
      <PopupItem
        label={L("确认移除", "Remove")}
        busy={busy}
        danger
        onClick={() => onDeleteProject(project)}
      />
      <PopupItem label={L("取消", "Cancel")} busy={busy} onClick={onCancel} />
    </>
  );
}

function PopupRemoveGroupContent({
  project,
  name,
  busy,
  onDissolveGroup,
  onCancel,
  L,
}: {
  project: Project;
  name: string;
  busy: boolean;
  onDissolveGroup: (project: Project, name: string) => void;
  onCancel: () => void;
  L: LocalizeFn;
}) {
  return (
    <>
      <p>
        {L(
          `解散「${name}」？所有会话（含已归档）都会保留。`,
          `Dissolve ${name}? All topics, including archived ones, will stay.`,
        )}
      </p>
      <PopupItem
        label={L("确认解散", "Dissolve")}
        busy={busy}
        danger
        onClick={() => onDissolveGroup(project, name)}
      />
      <PopupItem label={L("取消", "Cancel")} busy={busy} onClick={onCancel} />
    </>
  );
}

function PopupMoveContent({
  project,
  groupOrder,
  topics,
  busy,
  onMove,
  L,
}: {
  project: Project;
  groupOrder: string[];
  topics: Topic[];
  busy: boolean;
  onMove: (project: Project, topics: Topic[], name: string, create?: boolean) => void;
  L: LocalizeFn;
}) {
  return (
    <>
      {groupOrder.map((n) => (
        <PopupItem
          key={n}
          label={n}
          busy={busy}
          checked={topics.every((t) => t.groupName === n)}
          onClick={() => onMove(project, topics, n)}
        />
      ))}
      {topics.some((t) => t.groupName) && (
        <PopupItem
          label={L("移出分组", "Remove from group")}
          busy={busy}
          onClick={() => onMove(project, topics, "")}
        />
      )}
    </>
  );
}

export function TopicGroupPopup({
  panel,
  project,
  pool,
  busy,
  error,
  hasProjectTopics,
  canDeleteProject,
  onOpen,
  onMoveGroupStep,
  onOrganize,
  onOpenSmart,
  onDeleteProject,
  onDissolveGroup,
  onMove,
  onRenameGroup,
  onCreateGroup,
}: {
  panel: TopicGroupPanel;
  project: Project;
  pool: Topic[];
  busy: boolean;
  error: string;
  hasProjectTopics: boolean;
  canDeleteProject: boolean;
  onOpen: (next?: TopicGroupPanel, restoreFocus?: boolean) => void;
  onMoveGroupStep: (project: Project, name: string, delta: -1 | 1) => void;
  onOrganize: (project: Project) => void;
  onOpenSmart: (project: Project) => void;
  onDeleteProject: (project: Project) => void;
  onDissolveGroup: (project: Project, name: string) => void;
  onMove: (project: Project, topics: Topic[], name: string, create?: boolean) => void;
  onRenameGroup: (project: Project, fromName: string, toName: string) => void;
  onCreateGroup: (project: Project, name: string) => void;
}) {
  const { L } = useI18n();
  const { name, mode, topics = [] } = panel;
  const groupOrder = project.topicGroups ?? [];
  const closeMenu = () => onOpen(undefined, true);

  return createPortal(
    <div
      className="tg-mask"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) closeMenu();
      }}
      onKeyDown={(e) => handleMenuKeyDown(e, closeMenu)}
    >
      <div
        className="topic-ctx-menu tg-panel"
        ref={(el) => {
          if (el && !el.contains(document.activeElement)) {
            const first = el.querySelector<HTMLButtonElement>("button.topic-ctx-item:not(:disabled)");
            if (first) first.focus();
            else el.focus();
          }
        }}
        tabIndex={-1}
        style={{
          left: Math.max(6, Math.min(panel.x, innerWidth - 254)),
          top: Math.max(6, Math.min(panel.y, innerHeight - 320)),
        }}
      >
        {mode === "actions" && (
          <PopupActionsContent
            panel={panel}
            project={project}
            groupOrder={groupOrder}
            busy={busy}
            hasProjectTopics={hasProjectTopics}
            canDeleteProject={canDeleteProject}
            onOpen={onOpen}
            onMoveGroupStep={onMoveGroupStep}
            onOrganize={onOrganize}
            onOpenSmart={onOpenSmart}
            L={L}
          />
        )}
        {mode === "deleteProject" && (
          <PopupDeleteProjectContent
            project={project}
            pool={pool}
            busy={busy}
            onDeleteProject={onDeleteProject}
            onCancel={closeMenu}
            L={L}
          />
        )}
        {mode === "remove" && (
          <PopupRemoveGroupContent
            project={project}
            name={name!}
            busy={busy}
            onDissolveGroup={onDissolveGroup}
            onCancel={closeMenu}
            L={L}
          />
        )}
        {mode === "move" && (
          <PopupMoveContent
            project={project}
            groupOrder={groupOrder}
            topics={topics}
            busy={busy}
            onMove={onMove}
            L={L}
          />
        )}
        {(mode === "edit" || mode === "move") && (
          <TopicGroupNameForm
            panel={panel}
            busy={busy}
            onClose={closeMenu}
            onMoveCreate={(proj, ts, n) => onMove(proj, ts, n, true)}
            onRenameGroup={onRenameGroup}
            onCreateGroup={onCreateGroup}
          />
        )}
        {error && <small role="alert">{error}</small>}
      </div>
    </div>,
    document.body,
  );
}

export function SuggestProgressButton({
  task,
  onClick,
}: {
  task: SuggestTask;
  onClick: () => void;
}) {
  const { L } = useI18n();
  return (
    <button type="button" className="sg-reopen" onClick={onClick}>
      <span
        className={task.status === "running" ? "dot is-breathing" : "dot"}
        style={{
          background:
            task.status === "done"
              ? "var(--green)"
              : task.status === "running"
                ? "var(--blue)"
                : "var(--amber)",
        }}
      />
      {task.status === "running"
        ? `${L("智能分组中", "Grouping")} ${task.processedTopics}/${task.totalTopics}`
        : task.status === "done"
          ? L("分组建议已就绪", "Suggestions ready")
          : L("智能分组 · 查看进度", "Review grouping")}
    </button>
  );
}

export function TopicGroupsOverlay({
  smart,
  smartProject,
  smartTask,
  context,
  busy,
  error,
  onBeginTask,
  onUpdateTask,
  onClearError,
  onCloseSmart,
  onNewSmartTopic,
  onApplySmart,
  popupNode,
  toast,
}: {
  smart?: Project;
  smartProject?: Project;
  smartTask?: SuggestTask;
  context: SmartContext;
  busy: boolean;
  error: string;
  onBeginTask: (id: string) => void;
  onUpdateTask: (id: string, v?: SuggestTask) => void;
  onClearError: () => void;
  onCloseSmart: () => void;
  onNewSmartTopic: (id: string) => void;
  onApplySmart: (project: Project, changes: GroupChanges) => void;
  popupNode: ReactNode;
  toast?: TopicGroupToastState;
}) {
  const { L } = useI18n();
  return (
    <>
      {smart && smartProject && (
        <SmartGroups
          {...context}
          project={smartProject}
          task={smartTask}
          beginTask={() => onBeginTask(smart.id)}
          updateTask={(v) => onUpdateTask(smart.id, v)}
          busy={busy}
          error={error}
          clearError={onClearError}
          close={onCloseSmart}
          newTopic={() => onNewSmartTopic(smart.id)}
          apply={(changes) => onApplySmart(smartProject, changes)}
        />
      )}
      {popupNode}
      {toast && (
        <div
          className={`archive-toast${toast.isError ? " is-error" : ""}`}
          role="status"
        >
          {toast.text}
          {toast.undo && (
            <button type="button" className="archive-toast-undo" onClick={toast.undo}>
              {L("撤销", "Undo")}
            </button>
          )}
        </div>
      )}
    </>
  );
}
