import { WorkingIndicator } from "./WorkingIndicator";
import { SelectField } from "./SelectField";
import { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import { ChevronRight, Trash2, X } from "lucide-react";
import {
  api,
  isAgentReady,
  type Agent,
  type Project,
  type Topic,
  type GroupChanges,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  targetRange,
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
  onOpenMemberSettings: () => void;
};
type Props = SmartContext & {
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
  const [member, setMember] = useState("");
  const agent = available.find((a) => a.id === member) ?? available[0];
  const [all, setAll] = useState(false);
  const [only, setOnly] = useState(false);
  const [grain, setGrain] = useState<Grain>("auto");
  const [loading, setLoading] = useState(false);
  const [other, setOther] = useState(L("其他", "Other"));
  const [noMatch, setNoMatch] = useState(false);
  const [failure, setFailure] = useState("");
  const [rows, setRows] = useState<Suggestion[]>();
  const [names, setNames] = useState(new Map<string, string>());
  const [order, setOrder] = useState<string[]>([]);
  const [expanded, setExpanded] = useState("");
  const request = useRef<AbortController | null>(null);
  const existing = project.topicGroups ?? [];
  const fixed = only && existing.length > 0;
  const pool = topics.filter(
    (t) => !t.archived && t.projects[0]?.id === project.id,
  );
  const count = pool.filter((t) => all || !t.groupName).length;
  const range = targetRange(count, grain).map((n) =>
    fixed ? Math.min(n, existing.length) : n,
  );
  function cancel() {
    request.current?.abort();
    setLoading(false);
  }
  useEffect(() => () => request.current?.abort(), []);
  async function generate(existingOnly = fixed) {
    setNoMatch(false);
    const ctrl = new AbortController();
    request.current = ctrl;
    setLoading(true);
    setFailure("");
    clearError();
    try {
      const result = await api.suggestGroups(
        project.id,
        {
          agentId: agent.id,
          scope: all ? "all" : "ungrouped",
          mode: existingOnly ? "existing_only" : "prefer_existing",
          granularity: grain,
        },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      if (existingOnly && !result.assignments.length) {
        setNoMatch(true);
        return;
      }
      setOther(result.otherGroup ?? L("其他", "Other"));
      setOrder([...new Set(result.assignments.map((r) => r.groupName))]);
      setNames(new Map());
      setExpanded(result.assignments[0]?.groupName);
      setRows(result.assignments.map((r) => ({ ...r, selected: true })));
    } catch {
      if (!ctrl.signal.aborted)
        setFailure(
          L(
            "未能生成有效建议，请检查成员状态后重试。",
            "Could not generate suggestions. Check the member and retry.",
          ),
        );
    } finally {
      if (!ctrl.signal.aborted) setLoading(false);
    }
  }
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
          loading ? cancel() : close();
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
            autoFocus
            disabled={busy}
            onClick={close}
            aria-label={L("关闭", "Close")}
          >
            <X size={16} />
          </button>
        </header>
        {loading ? (
          <div className="sg-wait">
            <WorkingIndicator tone="inherit" size={18} />
            {L("正在整理会话标题…", "Grouping topic titles…")}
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
                      </button>
                    ))}
                  </div>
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
                onClick={() => setRows(undefined)}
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
          ) : (
            <>
              <button type="button" onClick={loading ? cancel : close}>
                {L("取消", "Cancel")}
              </button>
              {!loading && (
                <button
                  type="button"
                  className="sg-primary"
                  disabled={!agent || !count}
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
