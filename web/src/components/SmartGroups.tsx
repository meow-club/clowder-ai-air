import { SelectField } from "./SelectField";
import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Trash2, X } from "lucide-react";
import {
  api,
  isAgentReady,
  type Agent,
  type SuggestTask,
  type Project,
  type Topic,
  type GroupChanges,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  targetRange,
  suggestMember,
  lightMember,
  heavyMember,
  elapsedClock,
  previewChanges,
  previewNames,
  type Grain,
  type Suggestion,
} from "../lib/smartGroups";
import { AgentAvatar, AVATAR_SIZE } from "./AgentAvatar";
import "./SmartGroups.css";

export type SmartContext = {
  agents: Agent[];
  topics: Topic[];
  onOpenMemberSettings: (id?: string) => void;
};
type Props = SmartContext & {
  task?: SuggestTask;
  beginTask: () => void;
  updateTask: (v?: SuggestTask) => void;
  project: Project;
  close: () => void;
  newTopic: () => void;
  apply: (changes: GroupChanges) => void;
  busy: boolean;
  error: string;
  clearError: () => void;
};
export function SmartGroups({
  agents,
  task,
  beginTask,
  updateTask,
  topics,
  onOpenMemberSettings,
  project,
  close,
  newTopic,
  apply,
  busy,
  error,
  clearError,
}: Props) {
  const { L } = useI18n();
  const available = agents.filter(isAgentReady);
  const [member, setMember] = useState(
    () => task?.agentId ?? localStorage.getItem("smartGroups.member") ?? "",
  );
  const agent = suggestMember(available, member);
  const fast = available.find(lightMember);
  const active = agents.find((a) => a.id === task?.agentId);
  const [all, setAll] = useState(task?.options.scope === "all");
  const [only, setOnly] = useState(task?.options.mode === "existing_only");
  const [grain, setGrain] = useState<Grain>(
    task?.options.granularity ?? "auto",
  );
  const [pending, setPending] = useState(false);
  const loading = task?.status === "running";
  const failed = task?.status === "error" || task?.status === "partial_error";
  const partial = task?.status === "partial_error";
  const settings =
    ["auth_or_quota", "agent_unavailable"].includes(task?.errorCode ?? "") ||
    !agent;
  const [elapsed, setElapsed] = useState(task?.elapsedMs ?? 0);
  useEffect(() => {
    if (!task) return;
    const start = Date.now() - task.elapsedMs;
    setElapsed(task.elapsedMs);
    if (!loading) return;
    const timer = setInterval(() => setElapsed(Date.now() - start), 1000);
    return () => clearInterval(timer);
  }, [task, loading]);
  const [other, setOther] = useState(L("其他", "Other"));
  const [noMatch, setNoMatch] = useState(false);
  const [failure, setFailure] = useState("");
  const [rows, setRows] = useState<Suggestion[]>();
  const [names, setNames] = useState(new Map<string, string>());
  const [order, setOrder] = useState<string[]>([]);
  const [expanded, setExpanded] = useState("");
  const existing = project.topicGroups ?? [];
  const fixed = only && existing.length > 0;
  const pool = topics.filter(
    (t) => !t.archived && t.projects[0]?.id === project.id,
  );
  const count = pool.filter((t) => all || !t.groupName).length;
  const range = targetRange(count, grain).map((n) =>
    fixed ? Math.min(n, existing.length) : n,
  );
  const loaded = useRef<string>("");
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (loading) closeButton.current?.focus();
  }, [loading]);
  function preview(result: SuggestTask) {
    loaded.current = result.runId;
    if (!result.assignments.length) {
      setNoMatch(true);
      updateTask();
      return;
    }
    setOther(result.otherGroup);
    setOrder([...new Set(result.assignments.map((r) => r.groupName))]);
    setNames(new Map());
    setExpanded(result.assignments[0].groupName);
    setRows(result.assignments.map((r) => ({ ...r, selected: true })));
  }
  useEffect(() => {
    if (task && loaded.current !== task.runId) {
      if (task.status === "done") {
        preview(task);
      } else setRows(undefined);
    }
  }, [task]);
  async function generate(existingOnly = fixed, selected = agent) {
    if (!selected) return;
    setNoMatch(false);
    beginTask();
    setPending(true);
    setFailure("");
    clearError();
    setMember(selected.id);
    try {
      const v = await api.startSuggestGroups(project.id, {
        agentId: selected.id,
        scope: all ? "all" : "ungrouped",
        mode: existingOnly ? "existing_only" : "prefer_existing",
        granularity: grain,
        resume: partial,
      });
      updateTask(v);
      localStorage.setItem("smartGroups.member", selected.id);
    } catch (e) {
      setFailure(String(e));
    } finally {
      setPending(false);
    }
  }
  async function cancel() {
    try {
      updateTask(await api.cancelSuggestGroups(project.id));
      setFailure("");
    } catch (e) {
      setFailure(String(e));
    }
  }
  const messages: Record<string, string> = {
    timeout: L(
      "本批整理超时，请换用轻量成员或重试",
      "Batch timed out. Retry or switch members.",
    ),
    auth_or_quota: L(
      "请检查成员登录状态与可用额度",
      "Check member sign-in and quota.",
    ),
    agent_unavailable: L(
      "当前成员或模型不可用",
      "Member or model unavailable.",
    ),
    network: L("连接暂时中断，请重试", "Connection interrupted. Please retry."),
    parse_failed: L(
      "建议格式无效，请重试",
      "Invalid suggestions. Please retry.",
    ),
    runner_error: L(
      "成员运行失败，请重试或更换成员",
      "Member failed. Retry or switch members.",
    ),
  };
  const stages = ["preparing", "starting_member", "generating", "merging"];
  const labels = [
    L("准备候选", "Preparing"),
    L("连接成员", "Connecting"),
    L("模型生成", "Generating"),
    L("校验合并", "Validating"),
  ];
  const remaining =
    (task?.estimatedRemainingMs ?? 0) - (elapsed - (task?.elapsedMs ?? 0));
  const picker = (
    <div className="sg-agents">
      {available.map((a) => (
        <button
          type="button"
          key={a.id}
          aria-pressed={agent === a}
          onClick={() => setMember(a.id)}
        >
          <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
          {a.displayName || a.name}
          {lightMember(a) && (
            <small className="sg-fast">{L("快", "Fast")}</small>
          )}
        </button>
      ))}
    </div>
  );
  const groups = [
    ...new Set([...order, ...(rows ?? []).map((r) => r.groupName)]),
  ].filter((n) => rows?.some((r) => r.groupName === n));
  const { invalid, choices } = previewNames(
    groups,
    existing,
    names,
    fixed ? undefined : other,
  );
  const changes = previewChanges(rows ?? [], names, existing);
  const label = (key: string) => names.get(key) ?? key;
  const titles = new Map(pool.map((t) => [t.id, t.title]));
  const update = (key: string, patch: Partial<Suggestion>) =>
    setRows((prev) =>
      prev?.map((r) => (r.topicId === key ? { ...r, ...patch } : r)),
    );
  return createPortal(
    <div
      className="modal-backdrop sg-mask"
      onKeyDown={(e) => {
        if (e.key === "Escape" && !busy) {
          e.stopPropagation();
          close();
        }
      }}
    >
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="sg-title"
        className="modal sg"
      >
        <header>
          <h3 id="sg-title">
            {rows
              ? L("分组建议", "Group suggestions")
              : L("智能分组", "Smart groups")}
          </h3>
          <button
            type="button"
            ref={closeButton}
            autoFocus
            disabled={busy}
            onClick={close}
            aria-label={L("关闭", "Close")}
          >
            <X size={16} />
          </button>
        </header>
        {task && !rows && (loading || failed) ? (
          <div className="sg-config">
            <div
              className={
                "sg-progress" +
                (partial ? " sg-partial" : failed ? " sg-failed" : "")
              }
            >
              <div className="sg-line">
                {active && (
                  <AgentAvatar agent={active} size={AVATAR_SIZE.control} />
                )}{" "}
                {active?.displayName || active?.name || task.agentId}
                {loading && <span className="dot is-breathing" />}
                {task.totalBatches > 0 && (
                  <small>
                    {L("第", "Batch")}{" "}
                    {Math.min(task.totalBatches, task.completedBatches + 1)} /{" "}
                    {task.totalBatches} {L("批", "")}
                  </small>
                )}
              </div>
              <strong>
                {failed
                  ? (messages[task.errorCode ?? ""] ?? messages.runner_error)
                  : labels[stages.indexOf(task.stage)]}
              </strong>
              <div>
                {L("已处理", "Processed")} {task.processedTopics} /{" "}
                {task.totalTopics} {L("条", "topics")}
              </div>
              {task.status !== "error" && (
                <div className="sg-meter">
                  <div
                    style={{
                      width:
                        (100 * task.processedTopics) / task.totalTopics + "%",
                    }}
                  />
                </div>
              )}
              <div className="sg-line">
                {L("已用", "Elapsed")} {elapsedClock(elapsed)}
                {loading && task.totalBatches > 1 && (
                  <small>
                    {task.estimatedRemainingMs == null &&
                    task.completedBatches === 0
                      ? L(
                          "首批完成后估算剩余时间",
                          "Estimate after first batch",
                        )
                      : remaining > 0
                        ? L("预计还需约 ", "About ") +
                          Math.ceil(remaining / 1000) +
                          "s"
                        : L("正在等待本批返回…", "Waiting for this batch…")}
                  </small>
                )}
              </div>
              {loading && (
                <div className="sg-steps">
                  {labels.map((label, i) => (
                    <span
                      key={label}
                      data-past={i < stages.indexOf(task.stage)}
                      aria-current={task.stage === stages[i]}
                    >
                      {label}
                    </span>
                  ))}
                </div>
              )}
              {failed && (
                <details>
                  <summary>{L("技术详情", "Details")}</summary>
                  {task.errorCode} · {task.errorDetail}
                </details>
              )}
            </div>
            {failed && available.length > 0 && (
              <>
                <small>{L("切换其他成员", "Switch members")}</small>
                {picker}
              </>
            )}
          </div>
        ) : !rows ? (
          <div className="sg-config">
            <div>
              {project.name} · {count} {L("条待整理", "topics")}
            </div>
            <div className="sg-options">
              {[false, true].map((v) => (
                <button
                  type="button"
                  key={String(v)}
                  aria-pressed={v === all}
                  onClick={() => {
                    setNoMatch(false);
                    setAll(v);
                  }}
                >
                  {v ? L("全部会话", "All topics") : L("仅未分组", "Ungrouped")}
                </button>
              ))}
            </div>
            {!count ? (
              <button
                type="button"
                className="sg-link"
                onClick={() => {
                  if (pool.length) setAll(true);
                  else {
                    close();
                    newTopic();
                  }
                }}
              >
                {pool.length
                  ? L("改看全部会话", "Show all topics")
                  : L("新建话题", "New topic")}
              </button>
            ) : (
              <>
                <b>{L("执行成员", "Member")}</b>
                {available.length ? (
                  <>
                    {picker}
                    {fast && agent && heavyMember(agent) && (
                      <button
                        type="button"
                        className="sg-link"
                        onClick={() => setMember(fast.id)}
                      >
                        {L(
                          "当前成员可能较慢，切换为 ",
                          "May take longer. Switch to ",
                        )}
                        {fast.displayName || fast.name}
                      </button>
                    )}
                    {count > 40 && (
                      <small>
                        {L("将分 ", "Split into ")}
                        {Math.ceil(count / 40)}
                        {L(" 批整理，可随时取消", " batches. Cancel anytime.")}
                      </small>
                    )}
                  </>
                ) : (
                  <div>
                    {L("没有可用成员", "No available members")}{" "}
                    <button
                      type="button"
                      className="sg-link"
                      onClick={() => {
                        close();
                        onOpenMemberSettings();
                      }}
                    >
                      {L("设置团队成员与账号", "Set up members and accounts")}
                    </button>
                  </div>
                )}
                {!!existing.length &&
                  [false, true].map((v) => (
                    <label key={String(v)}>
                      <input
                        type="radio"
                        name="sg-mode"
                        checked={v === fixed}
                        onChange={() => {
                          setNoMatch(false);
                          setOnly(v);
                        }}
                      />
                      {v
                        ? L("仅归入已有分组", "Existing groups only")
                        : L(
                            "优先已有分组，按需补充",
                            "Prefer existing groups and add as needed",
                          )}
                    </label>
                  ))}
                <b>{L("分组粒度", "Grouping detail")}</b>
                <div className="sg-options">
                  {(["auto", "compact", "detailed"] as const).map((g, i) => (
                    <button
                      type="button"
                      key={g}
                      aria-pressed={grain === g}
                      onClick={() => setGrain(g)}
                    >
                      {
                        [
                          L("自动", "Auto"),
                          L("精简", "Compact"),
                          L("细致", "Detailed"),
                        ][i]
                      }
                    </button>
                  ))}
                </div>
                <small>
                  {L("建议", "Target")} {[...new Set(range)].join("–")}{" "}
                  {fixed
                    ? L("组，仅使用已有分组。", "groups. Existing groups only.")
                    : L(
                        "组，零散会话可归入「其他」。",
                        "groups. Miscellaneous topics can go in Other.",
                      )}
                  <br />
                  {L(
                    "仅使用标题和分组信息，确认后才会移动。",
                    "Only titles and groups are used. Moves require confirmation.",
                  )}
                </small>
              </>
            )}
          </div>
        ) : (
          <div className="sg-preview">
            {task && (
              <small>
                {active?.displayName || task.agentId} ·{" "}
                {elapsedClock(task.elapsedMs)}
              </small>
            )}
            {count > rows.length && (
              <small>
                {count - rows.length}{" "}
                {L("条会话将保持原状", "topics will stay unchanged")}
              </small>
            )}
            {groups.map((key) => {
              const list = rows.filter((r) => r.groupName === key);
              const checked = list.every((r) => r.selected);
              return (
                <div key={key}>
                  <div className="sg-head">
                    <button
                      type="button"
                      aria-expanded={expanded === key}
                      aria-label={label(key)}
                      onClick={() => setExpanded(expanded === key ? "" : key)}
                    >
                      <ChevronRight size={15} />
                    </button>
                    <input
                      type="checkbox"
                      aria-label={label(key)}
                      checked={checked}
                      ref={(el) => {
                        if (el)
                          el.indeterminate =
                            !checked && list.some((r) => r.selected);
                      }}
                      onChange={() =>
                        setRows(
                          rows.map((r) =>
                            r.groupName === key
                              ? { ...r, selected: !checked }
                              : r,
                          ),
                        )
                      }
                    />
                    {existing.includes(key) ? (
                      <strong>{key}</strong>
                    ) : (
                      <>
                        <input
                          aria-label={L("建议组名", "Suggested name")}
                          maxLength={60}
                          value={label(key)}
                          onChange={(e) =>
                            setNames(new Map(names).set(key, e.target.value))
                          }
                        />
                        <small>{L("新建", "New")}</small>
                      </>
                    )}
                    <small>{list.length}</small>
                    <button
                      type="button"
                      aria-label={L("删除建议", "Remove suggestion")}
                      onClick={() =>
                        setRows(rows.filter((r) => r.groupName !== key))
                      }
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                  {expanded === key &&
                    list.map((r) => (
                      <div className="sg-topic" key={r.topicId}>
                        <label>
                          <input
                            type="checkbox"
                            checked={r.selected}
                            onChange={() =>
                              update(r.topicId, { selected: !r.selected })
                            }
                          />
                          <span>{titles.get(r.topicId) ?? r.topicId}</span>
                        </label>
                        <SelectField
                          variant="field"
                          ariaLabel={L("改派分组", "Change group")}
                          value={r.selected ? key : ""}
                          onChange={(value) =>
                            update(r.topicId, {
                              selected: !!value,
                              groupName: value || key,
                            })
                          }
                          options={[
                            {
                              value: "",
                              label: r.expectedGroupName
                                ? L("保持原分组", "Keep original")
                                : L("保持未分组", "Keep ungrouped"),
                            },
                            ...choices,
                          ]}
                        />
                      </div>
                    ))}
                </div>
              );
            })}
            {!groups.length &&
              L(
                "没有剩余建议，可返回修改。",
                "No suggestions left. Go back to adjust.",
              )}
          </div>
        )}
        {invalid && (
          <div role="alert">
            {L("组名不能为空或重复", "Group names must be unique and nonempty")}
          </div>
        )}
        {noMatch && (
          <div role="status">
            {L("当前已有分组中没有匹配项", "No existing groups match.")}
            <button
              type="button"
              className="sg-link"
              onClick={() => {
                setOnly(false);
                void generate(false);
              }}
            >
              {L("允许推荐新分组并重新生成", "Allow new groups and retry")}
            </button>
          </div>
        )}
        {(rows ? error : failure) && (
          <div role="alert">{rows ? error : failure}</div>
        )}
        <footer>
          {rows ? (
            <>
              <small>
                {changes.assignments.length} {L("条 · 新建", "moves · new")}{" "}
                {changes.addGroups.length} {L("组", "groups")}
              </small>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setRows(undefined);
                  if (!partial) updateTask();
                }}
              >
                {L("返回修改", "Back")}
              </button>
              <button
                type="button"
                className="sg-primary"
                disabled={busy || invalid || !changes.assignments.length}
                onClick={() => apply(changes)}
              >
                {error ? L("重试", "Retry") : L("确认应用", "Apply")}
              </button>
            </>
          ) : loading ? (
            <>
              <button type="button" onClick={cancel}>
                {L("取消整理", "Cancel grouping")}
              </button>
              <button type="button" className="sg-primary" onClick={close}>
                {L("后台继续", "Continue in background")}
              </button>
            </>
          ) : failed && task ? (
            <>
              <button type="button" onClick={() => updateTask()}>
                {L("返回修改", "Back")}
              </button>
              {partial && !!task.assignments.length && (
                <button type="button" onClick={() => preview(task)}>
                  {L("预览建议 ", "Preview ")}
                  {task.assignments.length}
                  {L(" 条", " topics")}
                </button>
              )}
              {agent && (
                <button
                  type="button"
                  disabled={pending}
                  className={settings ? "" : "sg-primary"}
                  onClick={() => generate()}
                >
                  {partial
                    ? L("继续补跑剩余 ", "Resume ") +
                      (task.totalTopics - task.processedTopics) +
                      L(" 条", " topics")
                    : agent.id === task.agentId
                      ? L("原成员重试", "Retry")
                      : L("换成员重试", "Retry with selected member")}
                </button>
              )}
              {fast && agent !== fast && !partial && (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => generate(fixed, fast)}
                >
                  {L("切更快成员重试", "Retry with faster member")}
                </button>
              )}
              {settings && (
                <button
                  type="button"
                  className="sg-primary"
                  onClick={() => {
                    close();
                    onOpenMemberSettings(active?.id);
                  }}
                >
                  {L("前往成员与账号设置", "Members and accounts")}
                </button>
              )}
            </>
          ) : (
            <>
              <button type="button" onClick={close}>
                {L("取消", "Cancel")}
              </button>
              {!loading && (
                <button
                  type="button"
                  className="sg-primary"
                  disabled={pending || !agent || !count}
                  onClick={() => void generate()}
                >
                  {failure
                    ? L("重试", "Retry")
                    : L("生成建议", "Generate suggestions")}
                </button>
              )}
            </>
          )}
        </footer>
      </section>
    </div>,
    document.body,
  );
}
