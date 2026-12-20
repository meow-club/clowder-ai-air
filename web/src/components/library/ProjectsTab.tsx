import {
  ChevronRight,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  Plus,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api, type LibraryProject, type LibraryViewData, type Project } from "../../lib/api";
import { isImeComposing } from "../../lib/ime";
import { useI18n } from "../../lib/i18n";
import { AgentHandChips } from "../LibraryAgentIcons";
import { tildePath, type RunLibraryMutation } from "./helpers";

interface ProjectsTabProps {
  data: LibraryViewData;
  workspaceProjects: Project[];
  busy: boolean;
  draftResetSeq: number;
  runMutation: RunLibraryMutation;
}

export function ProjectsTab({
  data,
  workspaceProjects,
  busy,
  draftResetSeq,
  runMutation,
}: ProjectsTabProps) {
  const { L } = useI18n();
  const [openProjectDir, setOpenProjectDir] = useState<string | null>(null);
  const [projPathInput, setProjPathInput] = useState("");
  const [projInstrDrafts, setProjInstrDrafts] = useState<Record<string, string>>(() => {
    const init: Record<string, string> = {};
    for (const p of data.projects) {
      init[p.dir] = p.instr;
    }
    return init;
  });

  useEffect(() => {
    setProjInstrDrafts((prev) => {
      const next: Record<string, string> = { ...prev };
      for (const p of data.projects) {
        if (!(p.dir in next)) {
          next[p.dir] = p.instr;
        }
      }
      return next;
    });
  }, [data.projects]);

  useEffect(() => {
    if (draftResetSeq === 0) return;
    const next: Record<string, string> = {};
    for (const p of data.projects) {
      next[p.dir] = p.instr;
    }
    setProjInstrDrafts(next);
  }, [draftResetSeq, data.projects]);

const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

const renderProjectRow = (p: LibraryProject) => {
  const isOpen = openProjectDir === p.dir;
  const projInstrTargets = (data?.targets ?? []).filter((t) => Boolean(t.projectInstr));
  const projSkillTargets = (data?.targets ?? []).filter((t) => Boolean(t.projectSkills));
  const projMcpTargets = (data?.targets ?? []).filter((t) => Boolean(t.projectMcp));
  const draftInstr = projInstrDrafts[p.dir] ?? p.instr;
  const instrCount = (p.instrAgents ?? []).length;
  const skillCount = Object.keys(p.skills ?? {}).length;
  const mcpCount = Object.keys(p.servers ?? {}).length;

  return (
    <div key={p.dir} className="lib-group-item">
      <div
        className={`lib-row is-clickable${isOpen ? " is-open" : ""}`}
        onClick={() => setOpenProjectDir(isOpen ? null : p.dir)}
      >
        <span className="lib-glyph">
          <FolderGit2 size={14} />
        </span>
        <div className="lib-who">
          <div className="lib-name-line">
            <span className="lib-name">{p.name}</span>
            {p.inGit && <span className="lib-tag is-green">.git/info/exclude</span>}
            {!p.exists && <span className="lib-tag is-warn">{L("目录不存在", "Folder missing")}</span>}
          </div>
          <div className="lib-sub is-mono">{tildePath(p.dir)}</div>
        </div>
        <div className="lib-tags">
          <span className="lib-tag">
            {L(`指令 ${instrCount} · Skills ${skillCount} · MCP ${mcpCount}`, `Instr ${instrCount} · Skills ${skillCount} · MCP ${mcpCount}`)}
          </span>
        </div>
        <div className="lib-rowacts" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            className="lib-icon-btn is-danger"
            title={L("移除项目配置并安全清理已写入文件", "Remove project overrides and clean up synced files")}
            aria-label={L(`移除项目 ${p.name}`, `Remove project ${p.name}`)}
            disabled={busy}
            onClick={() =>
              void runMutation(() => api.deleteLibraryProject(p.dir), L(`已清理并移除项目「${p.name}」`, `Cleaned up and removed project "${p.name}"`))
            }
          >
            <Trash2 size={13} />
          </button>
        </div>
        <span className="lib-chev">
          <ChevronRight size={13} />
        </span>
      </div>

      {isOpen && (
        <div className="lib-detail" onClick={(e) => e.stopPropagation()}>
          <div className="lib-detail-block">
            <div className="lib-detail-row-head">
              <span className="lib-lab">{L("项目专属指令（安全写回仓库 AGENTS.md / CLAUDE.md 标记块）", "Project instructions (written inside marker blocks in AGENTS.md / CLAUDE.md)")}</span>
              <AgentHandChips
                targets={projInstrTargets}
                selected={p.instrAgents}
                disabled={busy}
                onChange={(next) =>
                  void runMutation(() => api.setLibraryProjectInstr(p.dir, draftInstr, next))
                }
              />
            </div>
            <textarea
              className="lib-textarea"
              style={{ minHeight: 110 }}
              value={draftInstr}
              placeholder={L("只适用于这个项目的规则（保留仓库原有 AGENTS.md / CLAUDE.md 内容）...", "Rules for this project only (preserves existing AGENTS.md / CLAUDE.md content)...")}
              onChange={(e) => setProjInstrDrafts((prev) => ({ ...prev, [p.dir]: e.target.value }))}
            />
            <div className="lib-detail-acts" style={{ justifyContent: "flex-end" }}>
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={busy || draftInstr === p.instr}
                onClick={() =>
                  void runMutation(
                    () => api.setLibraryProjectInstr(p.dir, draftInstr, p.instrAgents),
                    L("已保存并同步项目指令", "Saved and synced project instructions"),
                  )
                }
              >
                {L("保存项目指令", "Save project instructions")}
              </button>
            </div>
          </div>

          <div className="lib-detail-block">
            <span className="lib-lab">{L("项目专属 Skills", "Project Skills")}</span>
            {data && data.skills.length > 0 ? (
              <div className="lib-subcard">
                {data.skills.map((sk) => (
                  <div key={sk.name} className="lib-row is-compact">
                    <div className="lib-who">
                      <div className="lib-name">{sk.name}</div>
                    </div>
                    <AgentHandChips
                      targets={projSkillTargets}
                      selected={p.skills[sk.name] ?? []}
                      disabled={busy}
                      onChange={(next) =>
                        void runMutation(() => api.setLibraryProjectSkill(p.dir, sk.name, next))
                      }
                    />
                  </div>
                ))}
              </div>
            ) : (
              <div className="lib-aside">{L("先在 Skills 页导入技能，即可按项目分发。", "Import skills in the Skills tab first to assign them per project.")}</div>
            )}
          </div>

          <div className="lib-detail-block">
            <span className="lib-lab">{L("项目专属 MCP 服务器", "Project MCP Servers")}</span>
            {data && data.mcp.length > 0 ? (
              <div className="lib-subcard">
                {data.mcp.map((srv) => (
                  <div key={srv.name} className="lib-row is-compact">
                    <div className="lib-who">
                      <div className="lib-name">{srv.name}</div>
                    </div>
                    <AgentHandChips
                      targets={projMcpTargets}
                      selected={p.servers[srv.name] ?? []}
                      disabled={busy}
                      onChange={(next) =>
                        void runMutation(() => api.setLibraryProjectMCP(p.dir, srv.name, next))
                      }
                    />
                  </div>
                ))}
              </div>
            ) : (
              <div className="lib-aside">{L("先在 MCP 页添加服务器，即可按项目分发。", "Add servers in the MCP tab first to assign them per project.")}</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

  return (
  <>
    <p className="lib-intro">
      {L(
        <>为指定仓库配置项目级指令、Skills 与 MCP；新建的文件与链接自动写入 <span className="lib-mono">.git/info/exclude</span>，绝不污染项目 Git 历史。</>,
        <>Configure per-repo instructions, Skills, and MCPs. Generated files and symlinks are added to <span className="lib-mono">.git/info/exclude</span> automatically without touching Git history.</>,
      )}
    </p>

    <div className="lib-card">
      <div className="lib-find-row">
        <input
          className="lib-find-input"
          value={projPathInput}
          onChange={(e) => setProjPathInput(e.target.value)}
          placeholder={L("输入本机项目绝对路径...", "Enter absolute local project path...")}
        />
        <button
          type="button"
          className="btn ghost btn-sm"
          onClick={async () => {
            try {
              const r = await api.pickFolder();
              if (r.path) setProjPathInput(r.path);
            } catch {
              // user cancelled
            }
          }}
        >
          <FolderPlus size={13} />
          <span>{L("选目录", "Browse")}</span>
        </button>
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={busy || !projPathInput.trim()}
          onClick={async () => {
            const dir = projPathInput.trim();
            const res = await runMutation(() => api.addLibraryProject(dir), L("已添加项目", "Project added"));
            if (res) {
              setOpenProjectDir(dir);
              setProjPathInput("");
            }
          }}
        >
          {L("添加项目", "Add project")}
        </button>
      </div>

      {workspaceProjects.filter((wp) => !data.projects.some((lp) => lp.dir === wp.path))
        .length > 0 && (
        <div className="lib-quick-row">
          <span className="lib-lab">{L("从猫咖项目快选：", "Quick add from Clowder projects:")}</span>
          {workspaceProjects
            .filter((wp) => !data.projects.some((lp) => lp.dir === wp.path))
            .map((wp) => (
              <button
                key={wp.id}
                type="button"
                className="lib-quick-pill"
                disabled={busy}
                onClick={async () => {
                  const res = await runMutation(
                    () => api.addLibraryProject(wp.path),
                    L(`已加入项目「${wp.name}」`, `Added project "${wp.name}"`),
                  );
                  if (res) setOpenProjectDir(wp.path);
                }}
              >
                <Plus size={11} />
                <span>{wp.name}</span>
              </button>
            ))}
        </div>
      )}
    </div>

    {data.projects.length === 0 ? (
      <div className="lib-empty">
        <b>{L("还没有配置项目级覆盖", "No project overrides yet")}</b>
        <p>{L("可从上方快选猫咖项目，或直接输入任意本机仓库目录。", "Pick a Clowder project above or enter any local repo directory.")}</p>
      </div>
    ) : (
      <div className="lib-card">{data.projects.map(renderProjectRow)}</div>
    )}
  </>
  );
}
