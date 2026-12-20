import {
  FileText,
  Plus,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useMemo, useState } from "react";
import { ApiError, api, type LibraryViewData } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips } from "../LibraryAgentIcons";
import { SearchField } from "../SearchField";
import { SelectField } from "../SelectField";
import { SkillImportPanel } from "./SkillImportPanel";
import {
  ERR_CODE_SKILL_EXISTS,
  libraryBackupHint,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";

interface SkillsTabProps {
  data: LibraryViewData;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (view: LibraryViewData, resetDrafts?: boolean) => void;
  runMutation: RunLibraryMutation;
}

async function submitSkillImport(
  source: string,
  replaceNames: string[] | undefined,
  deps: {
    setBusy: (busy: boolean) => void;
    setNotice: (notice: LibraryNotice | null) => void;
    applyView: (view: LibraryViewData, resetDrafts?: boolean) => void;
    setPendingReplace: (v: { source: string; existing: string[] } | null) => void;
    setSkillSource: (v: string) => void;
    setAddingSkill: (v: boolean) => void;
    L: <T>(zh: T, en: T) => T;
  },
) {
  const trimmed = source.trim();
  if (!trimmed) return;
  deps.setBusy(true);
  deps.setNotice(null);
  try {
    const res = await api.importLibrarySkills(trimmed, [], true, replaceNames);
    const problems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
    deps.applyView({ ...res.view, problems });
    deps.setPendingReplace(null);
    deps.setSkillSource("");
    deps.setAddingSkill(false);
    if ((problems?.length ?? 0) === 0) {
      deps.setNotice({
        kind: "ok",
        text:
          replaceNames && replaceNames.length > 0
            ? deps.L(
                `库内 ${replaceNames.join("、")} 已备份并更新，分发范围未变。`,
                `Backed up and updated ${replaceNames.join(", ")}. Distribution scope unchanged.`,
              )
            : deps.L("技能导入并同步完成", "Skill imported and synced"),
      });
    }
  } catch (e) {
    if (
      e instanceof ApiError &&
      e.status === 409 &&
      e.code === ERR_CODE_SKILL_EXISTS &&
      e.existing &&
      e.existing.length > 0
    ) {
      deps.setPendingReplace({ source: trimmed, existing: e.existing });
    } else {
      deps.setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    }
  } finally {
    deps.setBusy(false);
  }
}

export function SkillsTab({
  data,
  busy,
  setBusy,
  setNotice,
  applyView,
  runMutation,
}: SkillsTabProps) {
  const { L } = useI18n();
  const [skillQuery, setSkillQuery] = useState("");
  const [skillAgentFilter, setSkillAgentFilter] = useState<string>("all");
  const [addingSkill, setAddingSkill] = useState(false);
  const [skillSource, setSkillSource] = useState("");
  const [pendingReplace, setPendingReplace] = useState<{ source: string; existing: string[] } | null>(null);
  const [skillPreview, setSkillPreview] = useState<{ name: string; content: string } | null>(null);

  const skillTargets = useMemo(() => data.targets.filter((t) => t.canSkills), [data]);
  const targetById = useMemo(() => new Map(data.targets.map((t) => [t.id, t])), [data.targets]);
  const backupPath = libraryBackupHint(data.dir);

  const handleImportSkills = (source: string, replaceNames?: string[]) =>
    submitSkillImport(source, replaceNames, {
      setBusy,
      setNotice,
      applyView,
      setPendingReplace,
      setSkillSource,
      setAddingSkill,
      L,
    });

  const describeExistingScope = (names: string[]) => {
    const parts = names.map((name) => {
      const sk = data.skills.find((s) => s.name === name);
      if (!sk) return L("默认", "default");
      if (sk.allAgents) return L("全部", "All");
      if (!sk.agents?.length) return L("无", "None");
      return sk.agents.map((id) => targetById.get(id)?.name ?? id).join("、");
    });
    return [...new Set(parts)].join("；");
  };

  const filteredSkills = useMemo(() => {
    const q = skillQuery.trim().toLowerCase();
    return (data.skills ?? []).filter((sk) => {
      if (skillAgentFilter !== "all" && !sk.allAgents && !(sk.agents ?? []).includes(skillAgentFilter)) {
        return false;
      }
      if (!q) return true;
      return (sk.name ?? "").toLowerCase().includes(q) || (sk.description ?? "").toLowerCase().includes(q);
    });
  }, [data, skillQuery, skillAgentFilter]);

  return (
    <>
  <>
    <p className="lib-intro">
      {L("统一存放与分发技能目录，点击下方图标可快速切换每个 Agent 的启用状态。", "Store and distribute skill directories in one place. Click agent icons below to toggle per-agent sync.")}
    </p>

    <div className="lib-toolbar">
      <div className="lib-toolbar-left">
        <SearchField
          variant="card"
          size="sm"
          className="lib-search"
          value={skillQuery}
          onChange={setSkillQuery}
          placeholder={L("筛选技能...", "Filter skills...")}
        />
        <SelectField
          variant="filter"
          defaultValue="all"
          ariaLabel={L("按 Agent 筛选", "Filter by agent")}
          value={skillAgentFilter}
          options={[
            { value: "all", label: L("全部 Agent", "All Agents") },
            ...skillTargets.map((t) => ({
              value: t.id,
              label: L(`已分配给 ${t.name}`, `Assigned to ${t.name}`),
            })),
          ]}
          onChange={setSkillAgentFilter}
        />
      </div>

      <div className="lib-toolbar-right">
        <div className="lib-tabs">
          <button
            type="button"
            className={`lib-tab${data.skillMode !== "copy" ? " is-active" : ""}`}
            disabled={busy}
            onClick={() =>
              void runMutation(() => api.setLibrarySkillMode("link"), L("已切换为软链分发", "Switched to symlink distribution"))
            }
          >
            {L("软链", "Symlink")}
          </button>
          <button
            type="button"
            className={`lib-tab${data.skillMode === "copy" ? " is-active" : ""}`}
            disabled={busy}
            onClick={() =>
              void runMutation(() => api.setLibrarySkillMode("copy"), L("已切换为复制分发", "Switched to copy distribution"))
            }
          >
            {L("复制", "Copy")}
          </button>
        </div>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setAddingSkill((v) => !v);
            setPendingReplace(null);
          }}
        >
          <Plus size={13} />
          <span>{L("导入技能", "Import skill")}</span>
        </button>
      </div>
    </div>

    {addingSkill && (
      <SkillImportPanel
        skillSource={skillSource}
        pendingReplace={pendingReplace}
        backupPath={backupPath}
        busy={busy}
        existingScopeText={pendingReplace ? describeExistingScope(pendingReplace.existing) : ""}
        onSourceChange={(value) => {
          setSkillSource(value);
          if (pendingReplace) setPendingReplace(null);
        }}
        onImport={(source, replaceNames) => void handleImportSkills(source, replaceNames)}
        onCancelPending={() => setPendingReplace(null)}
        onClose={() => {
          setPendingReplace(null);
          setAddingSkill(false);
        }}
      />
    )}

    {filteredSkills.length === 0 ? (
      <div className="lib-empty">
        <b>{data.skills.length === 0 ? L("还没有技能", "No skills yet") : L("没有匹配的技能", "No matching skills")}</b>
        <p>
          {data.skills.length === 0
            ? L("点击上方「导入技能」添加本地或 GitHub 技能，或直接从 Magpie 导入。", "Click \"Import skill\" above to add local or GitHub skills, or import from Magpie.")
            : L("换个关键词或清空 Agent 筛选试试。", "Try another keyword or clear the agent filter.")}
        </p>
      </div>
    ) : (
      <div className="lib-card">
        {filteredSkills.map((sk) => (
          <div key={sk.name} className="lib-row is-stacked lib-skill-row">
            <div className="lib-row-main">
              <span className="lib-glyph">
                <Sparkles size={13} />
              </span>
              <div className="lib-who">
                <div className="lib-name-line">
                  <button
                    type="button"
                    className="lib-name-btn"
                    title={sk.name}
                    onClick={async () => {
                      try {
                        const res = await api.getLibrarySkillContent(sk.name);
                        setSkillPreview(res);
                      } catch {
                        setNotice({ kind: "warn", text: L(`技能 ${sk.name} 没有 SKILL.md`, `Skill ${sk.name} has no SKILL.md`) });
                      }
                    }}
                  >
                    {sk.name}
                  </button>
                  {sk.source && <span className="lib-tag">{sk.source}</span>}
                </div>
                {sk.description && (
                  <div className="lib-sub is-clamp2">{sk.description}</div>
                )}
              </div>

              <div className="lib-row-end">
                <div className="lib-rowacts">
                  <button
                    type="button"
                    className="lib-icon-btn"
                    title={L("查看 SKILL.md", "View SKILL.md")}
                    aria-label={L(`查看 ${sk.name} 的 SKILL.md`, `View SKILL.md for ${sk.name}`)}
                    onClick={async () => {
                      try {
                        setSkillPreview(await api.getLibrarySkillContent(sk.name));
                      } catch {
                        setNotice({ kind: "warn", text: L(`技能 ${sk.name} 没有 SKILL.md`, `Skill ${sk.name} has no SKILL.md`) });
                      }
                    }}
                  >
                    <FileText size={13} />
                  </button>
                  <button
                    type="button"
                    className="lib-icon-btn is-danger"
                    title={L("删除技能（自动备份）", "Delete skill (auto-backed up)")}
                    aria-label={L(`删除技能 ${sk.name}`, `Delete skill ${sk.name}`)}
                    disabled={busy}
                    onClick={() =>
                      void runMutation(
                        () => api.deleteLibrarySkill(sk.name),
                        L(`已删除技能「${sk.name}」`, `Deleted skill "${sk.name}"`),
                      )
                    }
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            </div>

            <div className="lib-row-foot">
              <AgentHandChips
                targets={skillTargets}
                selected={sk.agents}
                allAgents={Boolean(sk.allAgents)}
                disabled={busy}
                onChange={(next, all) =>
                  void runMutation(() => api.setLibrarySkillAgents(sk.name, next, all))
                }
              />
            </div>
          </div>
        ))}
      </div>
    )}
  </>

  {/* Skill SKILL.md Preview Modal */}
  {skillPreview && (
    <div className="lib-modal-scrim" onClick={() => setSkillPreview(null)}>
      <div className="lib-modal" onClick={(e) => e.stopPropagation()}>
        <div className="lib-modal-head">
          <span className="lib-modal-title">{skillPreview.name} · SKILL.md</span>
          <button type="button" className="lib-icon-btn" onClick={() => setSkillPreview(null)}>
            <X size={15} />
          </button>
        </div>
        <div className="lib-modal-body">
          <pre className="lib-pre">{skillPreview.content}</pre>
        </div>
      </div>
    </div>
  )}
    </>
  );
}
