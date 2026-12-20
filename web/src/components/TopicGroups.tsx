import { SmartGroups, type SmartContext } from "./SmartGroups";
import { TopicGroupBatchList, type BatchState } from "./TopicGroupBatchList";
import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  Plus,
} from "lucide-react";
import {
  subscribeGlobalEvents,
  type SuggestTask,
  api,
  type Project,
  type Topic,
  type GroupChanges,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { DragStateSnapshot, StartZoneDragOptions } from "./sidebar/useSidebarDrag";
import "./TopicGroups.css";

type Panel = {
  project: Project;
  mode: "actions" | "edit" | "move" | "remove";
  name?: string;
  topics?: Topic[];
  x: number;
  y: number;
};
type Batch = BatchState;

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

export function useTopicGroups(
  items: Topic[],
  pool: Topic[],
  projects: Project[],
  context: SmartContext,
  sync: (result: Project | import("../lib/api").GroupResult) => void,
  newTopic: (id: string) => void,
  expand: (id: string, name: string) => void,
) {
  const { L } = useI18n();
  const [smart, setSmart] = useState<Project>();
  const [tasks, setTasks] = useState<Record<string, SuggestTask>>({});
  const versions = useRef(new Map<string, number>()).current;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  function advance(id: string) {
    const n = (versions.get(id) ?? 0) + 1;
    versions.set(id, n);
    return n;
  }
  async function openSmart(project: Project) {
    const id = project.id;
    const n = advance(id);
    try {
      const v = await api.getSuggestGroupsStatus(id);
      if (versions.get(id) === n) update(id, v);
      setSmart(project);
    } catch (e) {
      setToast({ text: String(e), isError: true });
    }
  }
  function update(id: string, v?: SuggestTask) {
    advance(id);
    setTasks((prev) => {
      const next = { ...prev };
      if (!v || v.status === "canceled" || v.status === "idle") delete next[id];
      else next[id] = v;
      return next;
    });
  }
  const active = Object.keys(tasks)
    .filter((id) => tasks[id].status === "running")
    .join(",");
  useEffect(() => {
    let live = true;

    function refresh(id: string) {
      const n = advance(id);
      api
        .getSuggestGroupsStatus(id)
        .then((v) => {
          if (live && versions.get(id) === n) update(id, v);
        })
        .catch(() => {
          /* reconnect on the next event or poll */
        });
    }
    const off = subscribeGlobalEvents({
      onSuggestUpdated: (v) => refresh(v.projectId),
    });
    if (active) active.split(",").forEach(refresh);
    const timer = active
      ? setInterval(() => active.split(",").forEach(refresh), 3000)
      : undefined;
    return () => {
      live = false;
      off();
      clearInterval(timer);
    };
  }, [active]);
  const [panel, setPanel] = useState<Panel>();
  const [batch, setBatch] = useState<Batch>();
  const [toast, setToast] = useState<{ text: string; isError?: boolean; undo?: () => void }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 8000);
    return () => clearTimeout(timer);
  }, [toast]);
  function open(next?: Panel, restoreFocus = false) {
    setPanel(next);
    setError("");
    if (!next && restoreFocus && triggerRef.current) {
      const el = triggerRef.current;
      window.requestAnimationFrame(() => el.focus());
    }
  }
  function latest(project: Project) {
    return projects.find((p) => p.id === project.id) ?? project;
  }
  function hasTopics(project: Project) {
    return pool.some((t) => t.projects[0]?.id === project.id);
  }
  useEffect(() => {
    if (panel?.mode !== "edit" || !panel.name) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") open(undefined, true);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [panel]);
  function organize(project: Project, target?: string, ids: string[] = []) {
    open();
    setToast(undefined);
    if (!hasTopics(project)) {
      newTopic(project.id);
      return;
    }
    setBatch({ project, target, ids });
  }
  async function save(
    project: Project,
    method: string,
    data: GroupChanges | { name: string } | { fromName: string; toName: string },
    target = "",
    undo = false,
    opts?: { skipExpand?: boolean; toastOnError?: boolean; successText?: string },
  ) {
    if (busy) return;
    setBusy(true);
    setError("");
    setToast(undefined);
    try {
      const result = await api.changeGroups(project.id, method, data);
      sync(result);
      if (!undo) {
        open();
        if (smart) update(smart.id);
        setSmart(undefined);
        setBatch(undefined);
        if (!opts?.skipExpand) expand(project.id, target);
      }
      setToast({
        text: undo ? L("已撤销", "Undone") : (opts?.successText ?? L("已更新分组", "Groups updated")),
        undo:
          !undo && "previous" in result && Object.keys(result.previous).length > 0
            ? () =>
                void save(project, "apply", result.previous, "", true, {
                  skipExpand: opts?.skipExpand,
                  toastOnError: true,
                })
            : undefined,
      });
    } catch (e) {
      const message = String(e).includes("Group changed")
        ? L(
            "分组顺序或归属已变化，已保留当前状态",
            "Group order or membership changed. Kept current state.",
          )
        : L("保存失败，请重试", "Save failed. Retry.");
      if (undo || opts?.toastOnError || (!panel && !batch)) {
        setToast({ text: message, isError: true });
      } else {
        setError(message);
      }
    } finally {
      setBusy(false);
    }
  }
  function saveGroupOrder(project: Project, nextOrder: string[]) {
    const live = latest(project);
    const currentOrder = live.topicGroups ?? [];
    if (
      nextOrder.length !== currentOrder.length ||
      nextOrder.every((g, i) => g === currentOrder[i])
    ) {
      return;
    }
    void save(
      live,
      "apply",
      { order: nextOrder, expectedOrder: currentOrder },
      "",
      false,
      {
        skipExpand: true,
        toastOnError: true,
        successText: L("已更新分组顺序", "Group order updated"),
      },
    );
  }
  function moveGroupStep(project: Project, name: string, delta: -1 | 1) {
    const live = latest(project);
    const order = [...(live.topicGroups ?? [])];
    const idx = order.indexOf(name);
    const target = idx + delta;
    if (idx < 0 || target < 0 || target >= order.length) return;
    [order[idx], order[target]] = [order[target], order[idx]];
    open(undefined, true);
    saveGroupOrder(live, order);
  }
  function move(project: Project, topics: Topic[], name: string, create = false) {
    void save(
      project,
      "apply",
      {
        addGroups: create ? [name] : [],
        assignments: topics.map((t) => ({
          topicId: t.id,
          groupName: name,
          expectedGroupName: t.groupName ?? "",
        })),
      },
      name,
      false,
      { skipExpand: name === "", toastOnError: true },
    );
  }
  function moveTopicToGroup(project: Project, topic: Topic, targetGroup: string) {
    if ((topic.groupName ?? "") === targetGroup) return;
    void save(
      latest(project),
      "apply",
      {
        assignments: [
          {
            topicId: topic.id,
            groupName: targetGroup,
            expectedGroupName: topic.groupName ?? "",
          },
        ],
      },
      targetGroup,
      false,
      {
        skipExpand: targetGroup === "",
        toastOnError: true,
        successText: targetGroup
          ? L(`已移入「${targetGroup}」`, `Moved to "${targetGroup}"`)
          : L("已移出到未分组", "Moved to ungrouped"),
      },
    );
  }
  const activeBatchProject = batch ? latest(batch.project) : undefined;
  const rows = activeBatchProject
    ? items.filter((t) => t.projects[0]?.id === activeBatchProject.id)
    : [];
  function actions(project: Project, name?: string) {
    function show(e: React.MouseEvent<HTMLButtonElement>) {
      e.preventDefault();
      e.stopPropagation();
      triggerRef.current = e.currentTarget;
      const rect = e.currentTarget.getBoundingClientRect();
      const keyboard = !e.clientX && !e.clientY;
      open({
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
  function nameForm({ project, name, topics = [], mode }: Panel) {
    return (
      <form
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            open(undefined, true);
          }
        }}
        onSubmit={(e) => {
          e.preventDefault();
          const n = String(new FormData(e.currentTarget).get("name")).trim();
          if (!n) return;
          if (name === n) {
            open(undefined, true);
            return;
          }
          if (mode === "move") move(project, topics, n, true);
          else if (name) void save(project, "PATCH", { fromName: name, toName: n }, n);
          else void save(project, "POST", { name: n }, n);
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
          <button type="button" onClick={() => open(undefined, true)}>
            {L("取消", "Cancel")}
          </button>
        )}
        <button type="submit" disabled={busy}>
          {mode === "move" ? L("新建并移入", "Create & move") : L("保存", "Save")}
        </button>
      </form>
    );
  }
  function section(
    project: Project,
    name: string,
    topics: Topic[],
    closed: boolean,
    toggle: () => void,
    children: React.ReactNode,
    pinnedCount = 0,
    onJumpToPinned?: (targetTopicId?: string) => void,
    firstPinnedTopicId?: string,
    dragCfg?: SectionDragConfig,
  ) {
    const dragCur = dragCfg?.dragStateRef.current;
    const inZone = Boolean(dragCfg && dragCfg.draggingZone === dragCfg.zoneId && dragCur);
    const isDragging = inZone && dragCfg?.draggingKey === `${project.id}::g::${name}`;
    const showBefore =
      inZone && dragCfg?.dropSlot !== null && dragCfg!.dropSlot! <= dragCur!.groupEnd && dragCfg!.dropSlot === dragCfg!.index;
    const showAfter =
      inZone && dragCfg?.dropSlot !== null && dragCfg!.dropSlot === dragCur!.groupEnd + 1 && dragCfg!.index === dragCur!.groupEnd;
    const isDropInto = Boolean(dragCfg && dragCfg.draggingProjectId === project.id && dragCfg.dropTargetGroup === name);
    return (
      <div
        key={name}
        data-drag-zone={dragCfg && dragCfg.total > 1 ? dragCfg.zoneId : undefined}
        data-drop-project={project.id}
        data-drop-group={name}
        className={`tg-section${isDragging ? " is-dragging" : ""}${showBefore ? " is-drop-before" : ""}${showAfter ? " is-drop-after" : ""}${isDropInto ? " is-drop-into" : ""}`}
      >
        {panel?.mode === "edit" && panel.name === name && panel.project.id === project.id ? (
          <div className="tg-inline">
            {nameForm(panel)}
            {error && <small role="alert">{error}</small>}
          </div>
        ) : (
          <div
            className="tg-head"
            onContextMenu={(e) => {
              e.preventDefault();
              open({ project, name, mode: "actions", x: e.clientX, y: e.clientY });
            }}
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
              <span className="sb-count">{topics.length}</span>
            </button>
            {actions(project, name)}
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
            <button type="button" className="tg-empty" onClick={() => organize(project, name)}>
              <Plus size={13} />
              {hasTopics(project) ? L("选择会话移入", "Choose topics") : L("新建话题", "New topic")}
            </button>
          ))}
      </div>
    );
  }
  const batchList = batch && activeBatchProject && (
    <TopicGroupBatchList
      batch={batch}
      project={activeBatchProject}
      rows={rows}
      pool={pool}
      busy={busy}
      error={error}
      hasPanel={Boolean(panel)}
      onChangeIds={(ids) => setBatch({ ...batch, ids })}
      onMove={move}
      onOpenMove={(project, topics, x, y) => open({ project, topics, mode: "move", x, y })}
      onClose={organizeEnd}
    />
  );
  function organizeEnd() {
    setBatch(undefined);
    open();
  }
  function popup(p: Panel) {
    const { name, mode, topics = [] } = p;
    const project = latest(p.project);
    const groupOrder = project.topicGroups ?? [];
    const groupIdx = name ? groupOrder.indexOf(name) : -1;
    const button = (label: string, click: () => void, disabled = false, checked = false, danger = false) => (
      <button
        type="button"
        key={label}
        className="topic-ctx-item"
        data-danger={danger || undefined}
        disabled={busy || checked || disabled}
        onClick={click}
      >
        {checked && <Check size={14} />}
        <span>{label}</span>
      </button>
    );
    return createPortal(
      <div
        className="tg-mask"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) open(undefined, true);
        }}
        onKeyDown={(e) => handleMenuKeyDown(e, () => open(undefined, true))}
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
            left: Math.max(6, Math.min(p.x, innerWidth - 254)),
            top: Math.max(6, Math.min(p.y, innerHeight - 320)),
          }}
        >
          {mode === "actions" && (
            <>
              {button(name ? L("重命名", "Rename") : L("新建分组", "New group"), () =>
                open({ ...p, mode: "edit" }),
              )}
              {name && groupIdx >= 0 && groupOrder.length > 1 && (
                <>
                  {button(L("上移", "Move up"), () => moveGroupStep(project, name, -1), groupIdx <= 0)}
                  {button(
                    L("下移", "Move down"),
                    () => moveGroupStep(project, name, 1),
                    groupIdx >= groupOrder.length - 1,
                  )}
                </>
              )}
              {name
                ? button(L("解散分组", "Dissolve group"), () => open({ ...p, mode: "remove" }))
                : button(
                    hasTopics(project) ? L("整理会话", "Organize topics") : L("新建话题", "New topic"),
                    () => organize(project),
                  )}
              {!name &&
                button(L("智能分组", "Smart groups"), () => {
                  open();
                  void openSmart(project);
                })}
            </>
          )}
          {mode === "remove" && (
            <>
              <p>
                {L(
                  `解散「${name}」？所有会话（含已归档）都会保留。`,
                  `Dissolve ${name}? All topics, including archived ones, will stay.`,
                )}
              </p>
              {button(L("确认解散", "Dissolve"), () => save(project, "DELETE", { name: name! }), false, false, true)}
              {button(L("取消", "Cancel"), () => open(undefined, true))}
            </>
          )}
          {mode === "move" && (
            <>
              {groupOrder.map((n) =>
                button(n, () => move(project, topics, n), false, topics.every((t) => t.groupName === n)),
              )}
              {topics.some((t) => t.groupName) &&
                button(L("移出分组", "Remove from group"), () => move(project, topics, ""))}
            </>
          )}
          {(mode === "edit" || mode === "move") && nameForm(p)}
          {error && <small role="alert">{error}</small>}
        </div>
      </div>,
      document.body,
    );
  }
  return {
    progress(project: Project) {
      const v = tasks[project.id];
      if (!v) return null;
      return (
        <button type="button" className="sg-reopen" onClick={() => void openSmart(project)}>
          <span
            className={v.status === "running" ? "dot is-breathing" : "dot"}
            style={{
              background:
                v.status === "done"
                  ? "var(--green)"
                  : v.status === "running"
                    ? "var(--blue)"
                    : "var(--amber)",
            }}
          />
          {v.status === "running"
            ? `${L("智能分组中", "Grouping")} ${v.processedTopics}/${v.totalTopics}`
            : v.status === "done"
              ? L("分组建议已就绪", "Suggestions ready")
              : L("智能分组 · 查看进度", "Review grouping")}
        </button>
      );
    },
    actions,
    section,
    batchList,
    saveGroupOrder,
    moveTopicToGroup,
    context: (t: Topic, organizeAll: boolean) => {
      const project = latest(t.projects[0]);
      if (organizeAll) organize(project, undefined, [t.id]);
      else open({ project, topics: [t], mode: "move", x: 16, y: innerHeight / 3 });
    },
    overlay: (
      <>
        {smart && (
          <SmartGroups
            {...context}
            project={latest(smart)}
            task={tasks[smart.id]}
            beginTask={() => advance(smart.id)}
            updateTask={(v) => update(smart.id, v)}
            busy={busy}
            error={error}
            clearError={() => setError("")}
            close={() => {
              setSmart(undefined);
              setError("");
            }}
            newTopic={() => newTopic(smart.id)}
            apply={(changes) =>
              save(latest(smart), "apply", changes, changes.assignments?.[0]?.groupName)
            }
          />
        )}
        {panel && !(panel.mode === "edit" && panel.name) && popup(panel)}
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
    ),
  };
}
