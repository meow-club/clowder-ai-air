import { SmartGroups, type SmartContext } from "./SmartGroups";
import { selectedGroupTopics } from "../lib/sidebarView";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Check,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  Plus,
  X,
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
import "./TopicGroups.css";

type Panel = {
  project: Project;
  mode: "actions" | "edit" | "move" | "remove";
  name?: string;
  topics?: Topic[];
  x: number;
  y: number;
};
type Batch = { project: Project; target?: string; ids: string[] };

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
      setToast({ text: String(e) });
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
  const [toast, setToast] = useState<{ text: string; undo?: () => void }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(undefined), 8000);
    return () => clearTimeout(timer);
  }, [toast]);
  function open(next?: Panel) {
    setPanel(next);
    setError("");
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
      if (e.key === "Escape") setPanel(undefined);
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
    data:
      GroupChanges | { name: string } | { fromName: string; toName: string },
    target = "",
    undo = false,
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
        expand(project.id, target);
      }
      setToast({
        text: undo ? L("已撤销", "Undone") : L("已更新分组", "Groups updated"),
        undo:
          !undo &&
          "previous" in result &&
          Object.keys(result.previous).length > 0
            ? () => save(project, "apply", result.previous, "", true)
            : undefined,
      });
    } catch (e) {
      const message = String(e).includes("Group changed")
        ? L(
            "分组重名或归属已变化，请检查后重试",
            "Name taken or membership changed. Check and retry.",
          )
        : L("保存失败，请重试", "Save failed. Retry.");
      if (undo) setToast({ text: message });
      else setError(message);
    } finally {
      setBusy(false);
    }
  }
  function move(
    project: Project,
    topics: Topic[],
    name: string,
    create = false,
  ) {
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
    );
  }
  const rows = items.filter((t) => t.projects[0]?.id === batch?.project.id);
  const selected = batch
    ? selectedGroupTopics(pool, batch.project.id, batch.ids)
    : [];
  const allVisible =
    rows.length > 0 && rows.every((t) => batch?.ids.includes(t.id));
  function actions(project: Project, name?: string) {
    function show(e: React.MouseEvent) {
      e.preventDefault();
      e.stopPropagation();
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
            open();
          }
        }}
        onSubmit={(e) => {
          e.preventDefault();
          const n = String(new FormData(e.currentTarget).get("name")).trim();
          if (!n) return;
          if (name === n) {
            open();
            return;
          }
          if (mode === "move") move(project, topics, n, true);
          else if (name)
            void save(project, "PATCH", { fromName: name, toName: n }, n);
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
          <button type="button" onClick={() => open()}>
            {L("取消", "Cancel")}
          </button>
        )}
        <button type="submit" disabled={busy}>
          {mode === "move"
            ? L("新建并移入", "Create & move")
            : L("保存", "Save")}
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
  ) {
    return (
      <div key={name} className="tg-section">
        {panel?.mode === "edit" &&
        panel.name === name &&
        panel.project.id === project.id ? (
          <div className="tg-inline">
            {nameForm(panel)}
            {error && <small role="alert">{error}</small>}
          </div>
        ) : (
          <div
            className="tg-head"
            onContextMenu={(e) => {
              e.preventDefault();
              open({
                project,
                name,
                mode: "actions",
                x: e.clientX,
                y: e.clientY,
              });
            }}
          >
            <button type="button" onClick={toggle} aria-expanded={!closed}>
              <ChevronRight
                size={11}
                className={`tg-twisty${closed ? "" : " is-open"}`}
              />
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
            <button
              type="button"
              className="tg-empty"
              onClick={() => organize(project, name)}
            >
              <Plus size={13} />
              {hasTopics(project)
                ? L("选择会话移入", "Choose topics")
                : L("新建话题", "New topic")}
            </button>
          ))}
      </div>
    );
  }
  const batchList = batch && (
    <>
      <div className="tg-tip">
        <span>
          {batch.target
            ? L(
                "移入「" + batch.target + "」· 勾选下方会话",
                "Move to " + batch.target,
              )
            : batch.project.name}
        </span>
        <button type="button" onClick={() => organizeEnd()}>
          <X size={14} />
        </button>
      </div>
      <div className="topic-list tg-rows">
        {rows.map((t) => (
          <label key={t.id}>
            <input
              type="checkbox"
              checked={batch.ids.includes(t.id)}
              onChange={(e) =>
                setBatch({
                  ...batch,
                  ids: e.target.checked
                    ? [...batch.ids, t.id]
                    : batch.ids.filter((id) => id !== t.id),
                })
              }
            />
            <span>{t.title}</span>
          </label>
        ))}
        {!rows.length && L("当前没有可选会话", "No topics available")}
      </div>
      <div className="tg-bar">
        {!panel && error && <small role="alert">{error}</small>}
        <div>
          <strong>
            {L(
              "已选 " + selected.length + " 项",
              selected.length + " selected",
            )}
          </strong>
          <button
            type="button"
            onClick={() =>
              setBatch({
                ...batch,
                ids: allVisible
                  ? batch.ids.filter((id) => !rows.some((t) => t.id === id))
                  : [...new Set([...batch.ids, ...rows.map((t) => t.id)])],
              })
            }
          >
            {allVisible ? L("清空", "Clear") : L("全选", "All")}
          </button>
          <button type="button" onClick={organizeEnd}>
            {L("取消", "Cancel")}
          </button>
        </div>
        <div>
          <button
            type="button"
            disabled={!selected.length || busy}
            onClick={(e) =>
              batch.target
                ? move(batch.project, selected, batch.target)
                : open({
                    project: batch.project,
                    topics: selected,
                    mode: "move",
                    x: e.clientX,
                    y: e.clientY,
                  })
            }
          >
            {batch.target
              ? L("确认移入", "Move") + " (" + selected.length + ")"
              : L("移动到分组…", "Move to…")}
          </button>
          {!batch.target && (
            <button
              type="button"
              disabled={busy || !selected.some((t) => t.groupName)}
              onClick={() => move(batch.project, selected, "")}
            >
              {L("移出", "Remove")}
            </button>
          )}
        </div>
      </div>
    </>
  );
  function organizeEnd() {
    setBatch(undefined);
    open();
  }
  function popup(p: Panel) {
    const { name, mode, topics = [] } = p;
    const project = latest(p.project);
    const button = (
      label: string,
      click: () => void,
      checked = false,
      danger = false,
    ) => (
      <button
        type="button"
        key={label}
        className="topic-ctx-item"
        data-danger={danger || undefined}
        disabled={busy || checked}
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
          if (e.target === e.currentTarget) open();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") open();
        }}
      >
        <div
          className="topic-ctx-menu tg-panel"
          ref={(el) => {
            if (el && !el.contains(document.activeElement)) el.focus();
          }}
          tabIndex={-1}
          style={{
            left: Math.max(6, Math.min(p.x, innerWidth - 254)),
            top: Math.max(6, Math.min(p.y, innerHeight - 320)),
          }}
        >
          {mode === "actions" && (
            <>
              {button(
                name ? L("重命名", "Rename") : L("新建分组", "New group"),
                () => open({ ...p, mode: "edit" }),
              )}
              {name
                ? button(L("解散分组", "Dissolve group"), () =>
                    open({ ...p, mode: "remove" }),
                  )
                : button(
                    hasTopics(project)
                      ? L("整理会话", "Organize topics")
                      : L("新建话题", "New topic"),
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
                  "解散「" + name + "」？所有会话（含已归档）都会保留。",
                  "Dissolve " +
                    name +
                    "? All topics, including archived ones, will stay.",
                )}
              </p>
              {button(
                L("确认解散", "Dissolve"),
                () => save(project, "DELETE", { name: name! }),
                false,
                true,
              )}
              {button(L("取消", "Cancel"), () => open())}
            </>
          )}
          {mode === "move" && (
            <>
              {project.topicGroups?.map((n) =>
                button(
                  n,
                  () => move(project, topics, n),
                  topics.every((t) => t.groupName === n),
                ),
              )}
              {topics.some((t) => t.groupName) &&
                button(L("移出分组", "Remove from group"), () =>
                  move(project, topics, ""),
                )}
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
        <button
          type="button"
          className="sg-reopen"
          onClick={() => void openSmart(project)}
        >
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
            ? L("智能分组中", "Grouping") +
              " " +
              v.processedTopics +
              "/" +
              v.totalTopics
            : v.status === "done"
              ? L("分组建议已就绪", "Suggestions ready")
              : L("智能分组 · 查看进度", "Review grouping")}
        </button>
      );
    },
    actions,
    section,
    batchList,
    context: (t: Topic, organizeAll: boolean) => {
      const project = latest(t.projects[0]);
      if (organizeAll) organize(project, undefined, [t.id]);
      else
        open({ project, topics: [t], mode: "move", x: 16, y: innerHeight / 3 });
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
              save(
                latest(smart),
                "apply",
                changes,
                changes.assignments?.[0]?.groupName,
              )
            }
          />
        )}
        {panel && !(panel.mode === "edit" && panel.name) && popup(panel)}
        {toast && (
          <div className="archive-toast" role="status">
            {toast.text}
            {toast.undo && (
              <button
                type="button"
                className="archive-toast-undo"
                onClick={toast.undo}
              >
                {L("撤销", "Undo")}
              </button>
            )}
          </div>
        )}
      </>
    ),
  };
}
