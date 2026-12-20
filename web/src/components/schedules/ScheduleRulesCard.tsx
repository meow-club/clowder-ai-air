import { ArrowUpRight, Check, FolderPlus, Terminal, X } from "lucide-react";
import type { Agent, Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AVATAR_SIZE, AgentAvatar } from "../AgentAvatar";
import { SelectField } from "../SelectField";
import { tildePath, type DraftState } from "./scheduleUtils";

export interface ScheduleRulesCardProps {
  draft: DraftState;
  cronPresets: { label: string; expr: string }[];
  customCronOpen: boolean;
  checkSectionOpen: boolean;
  availableAgents: Agent[];
  topics: Topic[];
  topicMap: Map<string, Topic>;
  projects: Project[];
  onToggleCustomCron: () => void;
  onOpenCheckSection: () => void;
  onUpdateImmediate: (updater: (prev: DraftState) => DraftState) => void;
  onUpdateDebounced: (updater: (prev: DraftState) => DraftState) => void;
  onFlushText: () => void;
  onPickProjectDir: () => void;
  onJumpToTopic: (topicId: string) => void;
}

export function ScheduleRulesCard({
  draft,
  cronPresets,
  customCronOpen,
  checkSectionOpen,
  availableAgents,
  topics,
  topicMap,
  projects,
  onToggleCustomCron,
  onOpenCheckSection,
  onUpdateImmediate,
  onUpdateDebounced,
  onFlushText,
  onPickProjectDir,
  onJumpToTopic,
}: ScheduleRulesCardProps) {
  const { L } = useI18n();

  return (
    <div className="sched-inset-group">
      <div className="sched-inset-row">
        <span className="sched-inset-label">{L("执行周期", "Frequency")}</span>
        <div className="sched-inset-ctrl">
          {cronPresets.map((p) => (
            <button
              key={p.expr}
              type="button"
              className={`sched-preset-btn${draft.cronExpr.trim() === p.expr ? " is-on" : ""}`}
              onClick={() => onUpdateImmediate((prev) => ({ ...prev, cronExpr: p.expr }))}
            >
              {p.label}
            </button>
          ))}
          <button type="button" className="sched-link" onClick={onToggleCustomCron}>
            {customCronOpen ? L("收起 Cron", "Hide Cron") : L("自定义", "Custom")}
          </button>
        </div>
      </div>

      {customCronOpen && (
        <>
          <div className="sched-inset-div" />
          <div className="sched-inset-row">
            <span className="sched-inset-label">
              {L("Cron 与时区", "Cron & Timezone")}
              <span className="sched-inset-hint">{L("分 时 日 月 周", "min hr dom mon dow")}</span>
            </span>
            <div className="sched-inset-ctrl">
              <input
                className="sched-inset-input is-mono"
                style={{ width: 132 }}
                value={draft.cronExpr}
                placeholder="0 3 * * *"
                onChange={(e) => onUpdateDebounced((prev) => ({ ...prev, cronExpr: e.target.value }))}
                onBlur={onFlushText}
              />
              <input
                className="sched-inset-input is-mono"
                style={{ width: 132 }}
                value={draft.timezone}
                placeholder="Asia/Shanghai"
                onChange={(e) => onUpdateDebounced((prev) => ({ ...prev, timezone: e.target.value }))}
                onBlur={onFlushText}
              />
            </div>
          </div>
        </>
      )}

      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">
          {L("执行成员", "Members")}
          {draft.agentIds.length === 0 && (
            <span className="sched-inset-hint">
              {L("未指定时按话题默认成员", "Uses topic default when unset")}
            </span>
          )}
        </span>
        <div className="sched-inset-ctrl">
          <div className="sched-av-grid" role="group" aria-label={L("选择执行成员", "Select members")}>
            {availableAgents.map((a) => {
              const active = draft.agentIds.includes(a.id);
              const hasAny = draft.agentIds.length > 0;
              return (
                <button
                  key={a.id}
                  type="button"
                  className={`sched-av-btn${active ? " is-active" : hasAny ? " is-dim" : " is-idle"}`}
                  aria-pressed={active}
                  title={
                    active
                      ? L(`${a.displayName}（已选 · 点击取消）`, `${a.displayName} (Selected · Click to remove)`)
                      : L(`${a.displayName}（点击加入）`, `${a.displayName} (Click to add)`)
                  }
                  onClick={() =>
                    onUpdateImmediate((prev) => ({
                      ...prev,
                      agentIds: prev.agentIds.includes(a.id)
                        ? prev.agentIds.filter((id) => id !== a.id)
                        : [...prev.agentIds, a.id],
                    }))
                  }
                >
                  <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                  {active && (
                    <span className="sched-av-check" aria-hidden="true">
                      <Check size={8} strokeWidth={3} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">
          {L("目标话题", "Target Topic")}
          <span className="sched-inset-hint">
            {draft.topicMode === "reuse"
              ? draft.freshSession
                ? L("每轮重置 CLI 会话", "Reset CLI session each run")
                : L("延续话题上下文", "Keep topic context")
              : L("按日期新建话题", "Create a new topic by date")}
          </span>
        </span>
        <div className="sched-inset-ctrl">
          <div className="seg seg-sm" role="group" aria-label={L("目标话题模式", "Target topic mode")}>
            <button
              type="button"
              className={`seg-btn${draft.topicMode === "reuse" ? " is-active" : ""}`}
              onClick={() => onUpdateImmediate((prev) => ({ ...prev, topicMode: "reuse" }))}
            >
              {L("复用固定话题", "Reuse Topic")}
            </button>
            <button
              type="button"
              className={`seg-btn${draft.topicMode === "new" ? " is-active" : ""}`}
              onClick={() => onUpdateImmediate((prev) => ({ ...prev, topicMode: "new" }))}
            >
              {L("每次新建话题", "New Topic Each Run")}
            </button>
          </div>
          {draft.topicMode === "reuse" && (
            <button
              type="button"
              className={`sched-toggle-chip${draft.freshSession ? " is-on" : ""}`}
              onClick={() =>
                onUpdateImmediate((prev) => ({
                  ...prev,
                  freshSession: !prev.freshSession,
                }))
              }
              title={L(
                "保留同一话题聊天时间线，但每轮清空 CLI --resume 防止上下文膨胀",
                "Keep the same topic timeline while resetting CLI --resume each run to prevent context bloat",
              )}
            >
              {draft.freshSession ? L("✓ 每轮新会话", "✓ Fresh session") : L("延续会话", "Continue session")}
            </button>
          )}
        </div>
      </div>

      {draft.topicMode === "reuse" && (
        <>
          <div className="sched-inset-div" />
          <div className="sched-inset-row">
            <span className="sched-inset-label">{L("指定到话题", "Bound Topic")}</span>
            <div className="sched-inset-ctrl">
              <SelectField
                variant="inset"
                defaultValue=""
                ariaLabel={L("指定到话题", "Bound Topic")}
                value={draft.topicId}
                options={[
                  {
                    value: "",
                    label: L("首次触发自动新建专属话题", "Auto-create dedicated topic on first run"),
                  },
                  ...(draft.topicId && !topicMap.has(draft.topicId)
                    ? [
                        {
                          value: draft.topicId,
                          label: L("当前绑定话题（已归档）", "Bound topic (archived)"),
                        },
                      ]
                    : []),
                  ...topics.map((t) => ({ value: t.id, label: t.title })),
                ]}
                onChange={(next) =>
                  onUpdateImmediate((prev) => ({
                    ...prev,
                    topicId: next,
                  }))
                }
              />
              {draft.topicId && (
                <button type="button" className="sched-link" onClick={() => onJumpToTopic(draft.topicId)}>
                  <span>{L("打开", "Open")}</span>
                  <ArrowUpRight size={13} />
                </button>
              )}
            </div>
          </div>
        </>
      )}

      <div className="sched-inset-div" />
      <div className="sched-inset-row">
        <span className="sched-inset-label">{L("关联项目", "Projects")}</span>
        <div className="sched-inset-ctrl">
          {draft.projectPaths.map((p) => (
            <span key={p} className="sched-path-tag" title={p}>
              <span>{tildePath(p)}</span>
              <button
                type="button"
                className="sched-path-del"
                aria-label={L(`移除 ${p}`, `Remove ${p}`)}
                onClick={() =>
                  onUpdateImmediate((prev) => ({
                    ...prev,
                    projectPaths: prev.projectPaths.filter((x) => x !== p),
                  }))
                }
              >
                <X size={12} />
              </button>
            </span>
          ))}
          {projects.some((p) => !draft.projectPaths.includes(p.path)) && (
            <SelectField
              variant="action"
              placeholder={L("+ 工作区项目…", "+ Workspace project…")}
              ariaLabel={L("添加工作区项目", "Add workspace project")}
              maxWidth={172}
              value=""
              options={projects
                .filter((p) => !draft.projectPaths.includes(p.path))
                .map((p) => ({ value: p.path, label: p.name }))}
              onChange={(p) => {
                if (p && !draft.projectPaths.includes(p)) {
                  onUpdateImmediate((prev) => ({
                    ...prev,
                    projectPaths: [...prev.projectPaths, p],
                  }));
                }
              }}
            />
          )}
          <button type="button" className="btn btn-sm" onClick={onPickProjectDir}>
            <FolderPlus size={13} />
            <span>{L("目录", "Folder")}</span>
          </button>
        </div>
      </div>

      {!checkSectionOpen && !draft.checkCmd.trim() && (
        <>
          <div className="sched-inset-div" />
          <div className="sched-inset-row">
            <span className="sched-inset-label">
              {L("前置条件", "Pre-flight Check")}
              <span className="sched-inset-hint">
                {L("先跑脚本，命中条件再唤醒成员", "Run a script first; only wake members if matched")}
              </span>
            </span>
            <div className="sched-inset-ctrl">
              <button type="button" className="sched-link" onClick={onOpenCheckSection}>
                <Terminal size={12} />
                <span>{L("添加条件脚本", "Add Check Script")}</span>
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
