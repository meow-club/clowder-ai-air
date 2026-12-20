import { useMemo, useState } from "react";
import {
  api,
  type LibraryProblem,
  type LibrarySkillBackup,
  type LibraryViewData,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { OtherSyncErrorsCard } from "./OtherSyncErrorsCard";
import { SkillConflictCard, type SkillConflictGroup } from "./SkillConflictCard";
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

function groupLibraryProblems(problems: LibraryProblem[]) {
  const conflictMap = new Map<string, LibraryProblem[]>();
  const otherProblems: LibraryProblem[] = [];
  for (const p of problems) {
    if (p.code === PROBLEM_CODE_SKILL_UNMANAGED && p.item) {
      const list = conflictMap.get(p.item) ?? [];
      list.push(p);
      conflictMap.set(p.item, list);
    } else {
      otherProblems.push(p);
    }
  }
  const skillConflicts: SkillConflictGroup[] = [];
  for (const [skillName, items] of conflictMap.entries()) {
    skillConflicts.push({ skillName, items });
  }
  return { skillConflicts, otherProblems };
}

function summarizeTakeoverResult(
  backups: LibrarySkillBackup[],
  failedCount: number,
  backupFallback: string,
  formatAgents: (ids: string[]) => string,
  L: <T>(zh: T, en: T) => T,
): { msg?: string; notice?: LibraryNotice } {
  const okLabels = backups.map((b) => formatAgents(b.agents?.length ? b.agents : [b.agent]));
  const actualPaths = [...new Set(backups.map((b) => b.path).filter(Boolean))];
  if (failedCount > 0 && backups.length > 0) {
    return {
      msg: L(
        `已接管 ${backups.length} 项（${okLabels.join("、")}），本次有 ${failedCount} 项未完成，请查看下方原因。`,
        `Took over ${backups.length} target(s) (${okLabels.join(", ")}); ${failedCount} selected target(s) failed — see below.`,
      ),
    };
  }
  if (failedCount > 0) {
    return {
      msg: L(
        `本次有 ${failedCount} 项接管未完成，原文件已保留，请查看下方原因。`,
        `${failedCount} selected target(s) failed to take over. Original files are kept — see below.`,
      ),
    };
  }
  if (backups.length > 0) {
    const pathSummary = actualPaths.length > 0 ? actualPaths.join("、") : backupFallback;
    return {
      notice: {
        kind: "ok",
        text: L(
          `${okLabels.join("、")} 已由猫咖托管。备份保存在 ${pathSummary}`,
          `${okLabels.join(", ")} now managed by Clowder. Backed up to ${pathSummary}`,
        ),
      },
    };
  }
  return {};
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

  const targetById = useMemo(() => new Map(data.targets.map((t) => [t.id, t])), [data.targets]);
  const skillByName = useMemo(() => new Map(data.skills.map((s) => [s.name, s])), [data.skills]);
  const allSkillTargetIds = useMemo(
    () => data.targets.filter((t) => t.canSkills).map((t) => t.id),
    [data.targets],
  );
  const { skillConflicts, otherProblems } = useMemo(
    () => groupLibraryProblems(problems),
    [problems],
  );
  const backupPath = libraryBackupHint(data.dir);
  const formatAgentsLabel = (ids: string[]) =>
    ids.map((id) => targetById.get(id)?.name ?? id).join(" / ");

  const handleToggleItem = (skillName: string, key: string) => {
    setSelectedBySkill((prev) => {
      const cur = prev[skillName] ?? [];
      return { ...prev, [skillName]: cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key] };
    });
  };

  const handleToggleAll = (group: SkillConflictGroup) => {
    const allKeys = group.items.map(libraryProblemKey);
    setSelectedBySkill((prev) => {
      const cur = (prev[group.skillName] ?? []).filter((k) => allKeys.includes(k));
      return { ...prev, [group.skillName]: cur.length === allKeys.length ? [] : allKeys };
    });
  };

  const handleTakeover = async (group: SkillConflictGroup, selectedItems: LibraryProblem[]) => {
    const reqAgents = [...new Set(selectedItems.flatMap(libraryProblemTargetAgents))];
    if (reqAgents.length === 0) return;
    const requestedKeys = new Set(selectedItems.map(libraryProblemKey));
    setBusy(true);
    setNotice(null);
    setLastTakeoverMsgBySkill((prev) => {
      const next = { ...prev };
      delete next[group.skillName];
      return next;
    });
    try {
      const res = await api.takeoverLibrarySkill(group.skillName, reqAgents);
      const nextProblems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
      applyView({ ...res.view, problems: nextProblems });
      const failed = (nextProblems ?? []).filter(
        (p) =>
          p.code === PROBLEM_CODE_SKILL_UNMANAGED &&
          p.item === group.skillName &&
          requestedKeys.has(libraryProblemKey(p)),
      );
      setSelectedBySkill((prev) => ({ ...prev, [group.skillName]: [] }));
      setFailedKeysBySkill((prev) => ({ ...prev, [group.skillName]: failed.map(libraryProblemKey) }));
      const outcome = summarizeTakeoverResult(res.backups ?? [], failed.length, backupPath, formatAgentsLabel, L);
      if (outcome.msg) setLastTakeoverMsgBySkill((prev) => ({ ...prev, [group.skillName]: outcome.msg! }));
      if (outcome.notice) setNotice(outcome.notice);
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleStopDistribute = async (group: SkillConflictGroup, selectedItems: LibraryProblem[]) => {
    const skill = skillByName.get(group.skillName);
    if (!skill) return;
    const removeIds = new Set(selectedItems.flatMap(libraryProblemTargetAgents));
    const removedLabels = selectedItems.map((p) => formatAgentsLabel(libraryProblemTargetAgents(p)));
    const remaining = (skill.allAgents ? allSkillTargetIds : (skill.agents ?? [])).filter((id) => !removeIds.has(id));
    setSelectedBySkill((prev) => ({ ...prev, [group.skillName]: [] }));
    await runMutation(
      () => api.setLibrarySkillAgents(group.skillName, remaining, false),
      L(`${removedLabels.join("、")} 已停止分发，原目录已保留。`, `Stopped distributing to ${removedLabels.join(", ")}. Local directories kept.`),
    );
  };

  if (isSkillsTab && skillConflicts.length > 0) {
    return (
      <div className="lib-conflict-stack">
        {skillConflicts.map((group) => {
          const allKeys = group.items.map(libraryProblemKey);
          const selectedKeys = (selectedBySkill[group.skillName] ?? []).filter((k) => allKeys.includes(k));
          return (
            <SkillConflictCard
              key={group.skillName}
              group={group}
              targetById={targetById}
              selectedKeys={selectedKeys}
              failedKeys={failedKeysBySkill[group.skillName] ?? []}
              takeoverMsg={lastTakeoverMsgBySkill[group.skillName]}
              pathsOpen={Boolean(pathsOpenBySkill[group.skillName])}
              isAllAgents={Boolean(skillByName.get(group.skillName)?.allAgents)}
              backupPath={backupPath}
              busy={busy}
              bannerRef={bannerRef}
              onDismiss={onDismiss}
              onToggleItem={(key) => handleToggleItem(group.skillName, key)}
              onToggleAll={() => handleToggleAll(group)}
              onTogglePaths={() =>
                setPathsOpenBySkill((prev) => ({ ...prev, [group.skillName]: !prev[group.skillName] }))
              }
              onTakeover={(items) => void handleTakeover(group, items)}
              onStopDistribute={(items) => void handleStopDistribute(group, items)}
            />
          );
        })}
        <OtherSyncErrorsCard problems={otherProblems} targetById={targetById} busy={busy} onDismiss={onDismiss} runMutation={runMutation} />
      </div>
    );
  }

  return (
    <OtherSyncErrorsCard
      problems={otherProblems}
      targetById={targetById}
      busy={busy}
      bannerRef={bannerRef}
      onDismiss={onDismiss}
      runMutation={runMutation}
    />
  );
}
