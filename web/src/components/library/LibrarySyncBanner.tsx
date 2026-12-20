import { AlertTriangle, ChevronDown, ChevronUp, X } from "lucide-react";
import { useMemo, useState } from "react";
import {
  api,
  type LibraryProblem,
  type LibrarySkillBackup,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentBrandIcon } from "../LibraryAgentIcons";
import {
  PROBLEM_CODE_SKILL_UNMANAGED,
  libraryBackupHint,
  libraryProblemKey,
  libraryProblemTargetAgents,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

interface LibrarySyncBannerProps {
  data: LibraryViewData;
  problems: LibraryProblem[];
  busy: boolean;
  isSkillsTab: boolean;
  bannerRef?: React.RefObject<HTMLElement | null>;
  onDismiss: () => void;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (view: LibraryViewData, resetDrafts?: boolean) => void;
  runMutation: RunLibraryMutation;
}

interface SkillConflictGroup {
  skillName: string;
  items: LibraryProblem[];
}

export function LibrarySyncBanner({
  data,
  problems,
  busy,
  isSkillsTab,
  bannerRef,
  onDismiss,
  setBusy,
  setNotice,
  applyView,
  runMutation,
}: LibrarySyncBannerProps) {
  const { L } = useI18n();
  const [selectedBySkill, setSelectedBySkill] = useState<Record<string, string[]>>({});
  const [pathsOpenBySkill, setPathsOpenBySkill] = useState<Record<string, boolean>>({});
  const [lastTakeoverMsgBySkill, setLastTakeoverMsgBySkill] = useState<Record<string, string>>({});
  const [failedKeysBySkill, setFailedKeysBySkill] = useState<Record<string, string[]>>({});

  const targetById = useMemo(() => {
    const map = new Map(data.targets.map((t) => [t.id, t]));
    return map;
  }, [data.targets]);

  const skillByName = useMemo(() => {
    const map = new Map(data.skills.map((s) => [s.name, s]));
    return map;
  }, [data.skills]);

  const allSkillTargetIds = useMemo(
    () => data.targets.filter((t) => t.canSkills).map((t) => t.id),
    [data.targets],
  );

  const { skillConflicts, otherProblems } = useMemo(() => {
    const conflictMap = new Map<string, LibraryProblem[]>();
    const others: LibraryProblem[] = [];
    for (const p of problems) {
      if (p.code === PROBLEM_CODE_SKILL_UNMANAGED && p.item) {
        const list = conflictMap.get(p.item) ?? [];
        list.push(p);
        conflictMap.set(p.item, list);
      } else {
        others.push(p);
      }
    }
    const groups: SkillConflictGroup[] = [];
    for (const [skillName, items] of conflictMap.entries()) {
      groups.push({ skillName, items });
    }
    return { skillConflicts: groups, otherProblems: others };
  }, [problems]);

  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");

  const backupPath = libraryBackupHint(data.dir);

  const handleToggleItem = (skillName: string, key: string) => {
    setSelectedBySkill((prev) => {
      const cur = prev[skillName] ?? [];
      const next = cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key];
      return { ...prev, [skillName]: next };
    });
  };

  const handleToggleAll = (group: SkillConflictGroup) => {
    const allKeys = group.items.map(libraryProblemKey);
    setSelectedBySkill((prev) => {
      const cur = (prev[group.skillName] ?? []).filter((k) => allKeys.includes(k));
      const next = cur.length === allKeys.length ? [] : allKeys;
      return { ...prev, [group.skillName]: next };
    });
  };

  const handleTakeover = async (group: SkillConflictGroup, selectedItems: LibraryProblem[]) => {
    const agentSet = new Set<string>();
    for (const p of selectedItems) {
      for (const id of libraryProblemTargetAgents(p)) {
        agentSet.add(id);
      }
    }
    const reqAgents = [...agentSet];
    if (reqAgents.length === 0) return;

    const requestedKeys = new Set(selectedItems.map(libraryProblemKey));
    setBusy(true);
    setNotice(null);
    setLastTakeoverMsgBySkill((prev) => {
      if (!(group.skillName in prev)) return prev;
      const next = { ...prev };
      delete next[group.skillName];
      return next;
    });
    try {
      const res = await api.takeoverLibrarySkill(group.skillName, reqAgents);
      const nextProblems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
      applyView({ ...res.view, problems: nextProblems });
      const backups: LibrarySkillBackup[] = res.backups ?? [];
      const failedFromThisRequest = (nextProblems ?? []).filter(
        (p) =>
          p.code === PROBLEM_CODE_SKILL_UNMANAGED &&
          p.item === group.skillName &&
          requestedKeys.has(libraryProblemKey(p)),
      );
      setSelectedBySkill((prev) => ({ ...prev, [group.skillName]: [] }));
      setFailedKeysBySkill((prev) => ({
        ...prev,
        [group.skillName]: failedFromThisRequest.map(libraryProblemKey),
      }));

      const okLabels = backups.map((b) => formatAgentsLabel(b.agents?.length ? b.agents : [b.agent]));
      const actualBackupPaths = [...new Set(backups.map((b) => b.path).filter(Boolean))];
      if (failedFromThisRequest.length > 0 && backups.length > 0) {
        setLastTakeoverMsgBySkill((prev) => ({
          ...prev,
          [group.skillName]: L(
            `已接管 ${backups.length} 项（${okLabels.join("、")}），本次有 ${failedFromThisRequest.length} 项未完成，请查看下方原因。`,
            `Took over ${backups.length} target(s) (${okLabels.join(", ")}); ${failedFromThisRequest.length} selected target(s) failed — see below.`,
          ),
        }));
      } else if (failedFromThisRequest.length > 0) {
        setLastTakeoverMsgBySkill((prev) => ({
          ...prev,
          [group.skillName]: L(
            `本次有 ${failedFromThisRequest.length} 项接管未完成，原文件已保留，请查看下方原因。`,
            `${failedFromThisRequest.length} selected target(s) failed to take over. Original files are kept — see below.`,
          ),
        }));
      } else if (backups.length > 0) {
        const pathSummary = actualBackupPaths.length > 0 ? actualBackupPaths.join("、") : backupPath;
        setNotice({
          kind: "ok",
          text: L(
            `${okLabels.join("、")} 已由猫咖托管。备份保存在 ${pathSummary}`,
            `${okLabels.join(", ")} now managed by Clowder. Backed up to ${pathSummary}`,
          ),
        });
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleStopDistribute = async (group: SkillConflictGroup, selectedItems: LibraryProblem[]) => {
    const skill = skillByName.get(group.skillName);
    if (!skill) return;
    const removeSet = new Set<string>();
    const removedLabels: string[] = [];
    for (const p of selectedItems) {
      const ids = libraryProblemTargetAgents(p);
      removedLabels.push(formatAgentsLabel(ids));
      for (const id of ids) {
        removeSet.add(id);
      }
    }
    const baseAgents = skill.allAgents ? allSkillTargetIds : (skill.agents ?? []);
    const remaining = baseAgents.filter((id) => !removeSet.has(id));
    setSelectedBySkill((prev) => ({ ...prev, [group.skillName]: [] }));
    await runMutation(
      () => api.setLibrarySkillAgents(group.skillName, remaining, false),
      L(
        `${removedLabels.join("、")} 已停止分发，原目录已保留。`,
        `Stopped distributing to ${removedLabels.join(", ")}. Local directories kept.`,
      ),
    );
  };

  if (isSkillsTab && skillConflicts.length > 0) {
    return (
      <div className="lib-conflict-stack">
        {skillConflicts.map((group) => {
          const allKeys = group.items.map(libraryProblemKey);
          const selectedKeys = (selectedBySkill[group.skillName] ?? []).filter((k) =>
            allKeys.includes(k),
          );
          const selectedItems = group.items.filter((p) =>
            selectedKeys.includes(libraryProblemKey(p)),
          );
          const pathsOpen = Boolean(pathsOpenBySkill[group.skillName]);
          const skill = skillByName.get(group.skillName);
          const isAllAgents = Boolean(skill?.allAgents);
          const failedKeySet = new Set(failedKeysBySkill[group.skillName] ?? []);
          const failedItems = group.items.filter((p) => failedKeySet.has(libraryProblemKey(p)));
          const hasFailureHint = failedItems.length > 0;
          const takeoverMsg = lastTakeoverMsgBySkill[group.skillName];

          return (
            <section
              key={group.skillName}
              ref={bannerRef}
              className="lib-banner is-warn is-stack lib-conflict-card"
              tabIndex={-1}
            >
              <div className="lib-banner-line lib-banner-head">
                <AlertTriangle size={14} className="lib-warn-icon" />
                <b>
                  {hasFailureHint
                    ? L(
                        `${group.skillName} 有 ${failedItems.length} 项接管未完成`,
                        `${group.skillName} has ${failedItems.length} failed takeover(s)`,
                      )
                    : L(
                        `${group.skillName} 在 ${group.items.length} 个 CLI 中已有同名技能`,
                        `${group.skillName} already exists in ${group.items.length} CLI(s)`,
                      )}
                </b>
                <button
                  type="button"
                  className="lib-icon-btn"
                  aria-label={L("关闭", "Dismiss")}
                  onClick={onDismiss}
                >
                  <X size={13} />
                </button>
              </div>

              <div className="lib-conflict-desc">
                {takeoverMsg
                  ? takeoverMsg
                  : hasFailureHint
                    ? L(
                        "部分目标备份或替换未完成，原文件已保留，可排除问题后重试。",
                        "Some targets failed to back up or replace. Original files are kept.",
                      )
                    : L(
                        "这些目录由你自行管理，猫咖已跳过同步。原文件已保留。",
                        "These directories are self-managed, so Clowder skipped syncing. Original files are kept.",
                      )}
              </div>

              <div className="lib-banner-choices">
                {group.items.map((p) => {
                  const key = libraryProblemKey(p);
                  const checked = selectedKeys.includes(key);
                  const ids = libraryProblemTargetAgents(p);
                  const label = formatAgentsLabel(ids);
                  return (
                    <label key={key} className="lib-conflict-chip">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={() => handleToggleItem(group.skillName, key)}
                      />
                      {ids.map((id) => {
                        const target = targetById.get(id);
                        return (
                          <AgentBrandIcon
                            key={id}
                            id={id}
                            name={target?.name ?? id}
                            iconUrl={target?.iconUrl}
                            size={14}
                          />
                        );
                      })}
                      <span>{label}</span>
                    </label>
                  );
                })}
              </div>

              <div className="lib-banner-line lib-conflict-links">
                {group.items.length > 1 && (
                  <button
                    type="button"
                    className="lib-conflict-link"
                    disabled={busy}
                    onClick={() => handleToggleAll(group)}
                  >
                    {selectedKeys.length === group.items.length
                      ? L("取消全选", "Clear all")
                      : L("全选", "Select all")}
                  </button>
                )}
                <button
                  type="button"
                  className="lib-conflict-link is-muted"
                  onClick={() =>
                    setPathsOpenBySkill((prev) => ({
                      ...prev,
                      [group.skillName]: !prev[group.skillName],
                    }))
                  }
                >
                  {pathsOpen
                    ? L("收起路径", "Hide paths")
                    : L("查看路径", "Show paths")}
                  {pathsOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                </button>
              </div>

              {pathsOpen && (
                <div className="lib-conflict-paths">
                  {group.items.map((p) => {
                    const key = libraryProblemKey(p);
                    const ids = libraryProblemTargetAgents(p);
                    return (
                      <div key={key} className="lib-conflict-path">
                        <span className="lib-conflict-path-agent">{formatAgentsLabel(ids)}</span>
                        <code>{p.path || p.error}</code>
                      </div>
                    );
                  })}
                </div>
              )}

              {hasFailureHint && (
                <details className="lib-conflict-details">
                  <summary>{L("错误详情", "Error details")}</summary>
                  {failedItems.map((p) => (
                    <code key={libraryProblemKey(p)}>
                      {formatAgentsLabel(libraryProblemTargetAgents(p))}: {p.error}
                    </code>
                  ))}
                </details>
              )}

              <div className="lib-conflict-hint">
                {L("覆盖前备份到 ", "Back up to ")}
                <code>{backupPath}</code>
                {L(
                  "，再用库内版本替换。以后由猫咖同步更新或移除。",
                  " before replacing with the library version. Managed by Clowder afterwards.",
                )}
              </div>
              <div className="lib-conflict-hint">
                {L("停止分发会保留本地目录。", "Stopping distribution keeps local directories.")}
                {isAllAgents
                  ? L(
                      "「全部」将转为固定选择，后续新增 CLI 不再自动加入。",
                      " \"All\" will switch to a fixed selection; future CLIs won't be added automatically.",
                    )
                  : ""}
              </div>

              <div className="lib-banner-line lib-conflict-actions">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy || selectedItems.length === 0}
                  onClick={() => void handleTakeover(group, selectedItems)}
                >
                  {L("备份并覆盖", "Back up & overwrite")}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy || selectedItems.length === 0}
                  onClick={() => void handleStopDistribute(group, selectedItems)}
                >
                  {L("停止分发", "Stop distributing")}
                </button>
                <span className="lib-conflict-count">
                  {L(
                    `已选 ${selectedItems.length} / ${group.items.length}`,
                    `Selected ${selectedItems.length} / ${group.items.length}`,
                  )}
                </span>
              </div>
            </section>
          );
        })}

        {otherProblems.length > 0 && (
          <section className="lib-banner is-warn is-stack lib-conflict-card" tabIndex={-1}>
            <div className="lib-banner-line lib-banner-head">
              <AlertTriangle size={14} className="lib-warn-icon" />
              <b>
                {L(
                  `有 ${otherProblems.length} 项同步异常`,
                  `${otherProblems.length} sync error(s)`,
                )}
              </b>
              <button
                type="button"
                className="lib-icon-btn"
                aria-label={L("关闭", "Dismiss")}
                onClick={onDismiss}
              >
                <X size={13} />
              </button>
            </div>
            {otherProblems.map((p) => {
              const target = targetById.get(p.scope);
              const label = target?.name ?? p.scope;
              return (
                <div key={libraryProblemKey(p)} className="lib-conflict-error-item">
                  <div className="lib-conflict-desc">
                    {L(
                      `${label} 无法写入 ${p.item || p.kind}`,
                      `${label} failed to write ${p.item || p.kind}`,
                    )}
                  </div>
                  <details className="lib-conflict-details">
                    <summary>{L("错误详情", "Error details")}</summary>
                    <code>{p.error}</code>
                  </details>
                </div>
              );
            })}
            <div className="lib-banner-line lib-conflict-actions">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void runMutation(() => api.syncLibrary())}
              >
                {L("重试", "Retry")}
              </button>
            </div>
          </section>
        )}
      </div>
    );
  }

  if (otherProblems.length === 0) return null;

  return (
    <section
      ref={bannerRef}
      className="lib-banner is-warn is-stack lib-conflict-card"
      tabIndex={-1}
    >
      <div className="lib-banner-line lib-banner-head">
        <AlertTriangle size={14} className="lib-warn-icon" />
        <b>
          {L(
            `有 ${otherProblems.length} 项同步异常`,
            `${otherProblems.length} sync error(s)`,
          )}
        </b>
        <button
          type="button"
          className="lib-icon-btn"
          aria-label={L("关闭", "Dismiss")}
          onClick={onDismiss}
        >
          <X size={13} />
        </button>
      </div>
      {otherProblems.map((p) => {
        const target = targetById.get(p.scope);
        const label = target?.name ?? p.scope;
        return (
          <div key={libraryProblemKey(p)} className="lib-conflict-error-item">
            <div className="lib-conflict-desc">
              {L(
                `${label} 无法写入 ${p.item || p.kind}`,
                `${label} failed to write ${p.item || p.kind}`,
              )}
            </div>
            <details className="lib-conflict-details">
              <summary>{L("错误详情", "Error details")}</summary>
              <code>{p.error}</code>
            </details>
          </div>
        );
      })}
      <div className="lib-banner-line lib-conflict-actions">
        <button
          type="button"
          className="btn btn-sm"
          disabled={busy}
          onClick={() => void runMutation(() => api.syncLibrary())}
        >
          {L("重试", "Retry")}
        </button>
      </div>
    </section>
  );
}
