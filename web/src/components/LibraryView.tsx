import { RefreshSpinner } from "./WorkingIndicator";
import {
  AlertTriangle,
  BookOpen,
  Download,
  FolderGit2,
  Plug,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type Agent,
  type LibraryProblem,
  type LibraryViewData,
  type Project,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../lib/viewCache";
import { groupTwinTargets } from "./LibraryAgentIcons";
import { InstructionsTab } from "./library/InstructionsTab";
import { LibrarySyncBanner } from "./library/LibrarySyncBanner";
import { MagpieImportModal, type MagpieModalState } from "./library/MagpieImportModal";
import { McpTab } from "./library/McpTab";
import { ProjectsTab } from "./library/ProjectsTab";
import { SkillsTab } from "./library/SkillsTab";
import {
  PROBLEM_CODE_SKILL_UNMANAGED,
  libraryProblemKey,
  loadDismissedProblemKeys,
  pruneDismissedProblemKeys,
  saveDismissedProblemKeys,
  type LibraryNotice,
  type LibraryTab,
} from "./library/helpers";
import "./LibraryView.css";
import "./LibraryRouter.css";
import "./LibraryModals.css";

interface LibraryViewProps {
  workspaceProjects: Project[];
  onSummaryChange?: (count: number) => void;
  agents: Agent[];
  onOpenMemorySettings: () => void;
  onOpenMemory?: () => void;
  onOpenWorks: () => void;
  onOpenCLITools: () => void;
}

export function LibraryView({
  agents,
  onOpenMemorySettings,
  workspaceProjects,
  onSummaryChange,
  onOpenMemory,
  onOpenWorks,
  onOpenCLITools,
}: LibraryViewProps) {
  const { L } = useI18n();
  const cachedView = getCached<LibraryViewData>(VIEW_CACHE_KEYS.library) ?? null;
  const [tab, setTab] = useState<LibraryTab>("instructions");
  const [data, setData] = useState<LibraryViewData | null>(cachedView);
  const [loading, setLoading] = useState(!cachedView);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<LibraryNotice | null>(null);
  const [draftResetSeq, setDraftResetSeq] = useState(0);
  const [magpieModal, setMagpieModal] = useState<MagpieModalState | null>(null);
  const [dismissedKeys, setDismissedKeys] = useState<Set<string>>(() => loadDismissedProblemKeys());
  const bannerRef = useRef<HTMLElement | null>(null);

  const applyView = useCallback(
    (v: LibraryViewData, resetDrafts = false) => {
      const normalized: LibraryViewData = {
        ...v,
        targets: v.targets ?? [],
        instrAgents: v.instrAgents ?? [],
        instrSets: (v.instrSets ?? []).map((s) => ({ ...s, agents: s.agents ?? [] })),
        mcp: (v.mcp ?? []).map((m) => ({ ...m, agents: m.agents ?? [] })),
        skills: (v.skills ?? []).map((sk) => ({ ...sk, agents: sk.agents ?? [] })),
        projects: (v.projects ?? []).map((p) => ({
          ...p,
          instrAgents: p.instrAgents ?? [],
          skills: p.skills ?? {},
          servers: p.servers ?? {},
        })),
      };
      setCached(VIEW_CACHE_KEYS.library, normalized);
      setData(normalized);
      setDismissedKeys((prev) => {
        const { next, changed } = pruneDismissedProblemKeys(prev, normalized.problems ?? []);
        if (changed) {
          saveDismissedProblemKeys(next);
        }
        return next;
      });
      const total = normalized.instrSets.length + normalized.skills.length + normalized.mcp.length;
      onSummaryChange?.(total);
      if (resetDrafts) {
        setDraftResetSeq((seq) => seq + 1);
      }
    },
    [onSummaryChange],
  );

  const load = useCallback(
    async (force = false) => {
      if (!getCached<LibraryViewData>(VIEW_CACHE_KEYS.library)) {
        setLoading(true);
      }
      try {
        const v = await fetchCached(VIEW_CACHE_KEYS.library, () => api.getLibrary(), { force });
        if (getCached(VIEW_CACHE_KEYS.library) !== v) return;
        applyView(v);
        return v;
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
      } finally {
        setLoading(false);
      }
    },
    [applyView],
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(
    () =>
      subscribeGlobalEvents({
        onLibraryChanged: async ({ problems, targets }) => {
          const view = await load(true);
          if (!view || problems || !targets?.length) return;
          const names = groupTwinTargets(view.targets)
            .filter((group) => group.ids.some((id) => targets.includes(id)))
            .map((group) => group.primary.name);
          const label = [...new Set(names)].join(", ");
          if (label) {
            setNotice({
              kind: "ok",
              text: L(`已为新增 CLI 同步资源（${label}）`, `Synced resources for ${label}`),
            });
          }
        },
      }),
    [load, L],
  );

  const runMutation = useCallback(
    async (
      fn: () => Promise<{ sync?: { changed: number; problems?: LibraryProblem[] }; view: LibraryViewData }>,
      okText?: string,
      opts?: { resetDrafts?: boolean },
    ) => {
      setBusy(true);
      setNotice(null);
      try {
        const res = await fn();
        const problems = res.view.problems?.length ? res.view.problems : res.sync?.problems;
        applyView({ ...res.view, problems }, opts?.resetDrafts);
        const probCount = problems?.length ?? 0;
        if (probCount === 0 && okText) {
          setNotice({ kind: "ok", text: okText });
        }
        return res;
      } catch (e) {
        setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
        return null;
      } finally {
        setBusy(false);
      }
    },
    [applyView, L],
  );

  const handleOpenMagpieImport = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importMagpieLibrary({ dryRun: true, takeover: false });
      setMagpieModal({ preview: res.result, takeover: true });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmMagpieImport = async () => {
    if (!magpieModal) return;
    const takeover = magpieModal.takeover;
    setMagpieModal(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.importMagpieLibrary({ dryRun: false, takeover });
      applyView(res.view, true);
      if ((res.view.problems?.length ?? 0) === 0) {
        setNotice({
          kind: "ok",
          text: L(
            `已从 Magpie 导入：${res.result.setsImported} 套指令、${res.result.mcpImported} 个 MCP、${res.result.skillsImported} 个技能${takeover ? "，并完成接管同步" : ""}`,
            `Imported from Magpie: ${res.result.setsImported} instruction set(s), ${res.result.mcpImported} MCP(s), ${res.result.skillsImported} skill(s)${takeover ? " and took over sync" : ""}`,
          ),
        });
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const problems = data?.problems ?? [];
  const problemCount = problems.length;
  const visibleProblems = useMemo(
    () => problems.filter((p) => !dismissedKeys.has(libraryProblemKey(p))),
    [problems, dismissedKeys],
  );
  const hasSkillConflict = useMemo(
    () => problems.some((p) => p.code === PROBLEM_CODE_SKILL_UNMANAGED),
    [problems],
  );
  const hasVisibleNonConflict = useMemo(
    () => visibleProblems.some((p) => p.code !== PROBLEM_CODE_SKILL_UNMANAGED),
    [visibleProblems],
  );
  const hiddenCount = problemCount - visibleProblems.length;
  const bannerShowingHere =
    visibleProblems.length > 0 && (tab === "skills" || hasVisibleNonConflict);
  const showReopenButton =
    problemCount > 0 && (hiddenCount > 0 || !bannerShowingHere || (hasSkillConflict && tab !== "skills"));

  const handleDismissProblems = useCallback(() => {
    const next = new Set(dismissedKeys);
    for (const p of problems) {
      next.add(libraryProblemKey(p));
    }
    saveDismissedProblemKeys(next);
    setDismissedKeys(next);
  }, [dismissedKeys, problems]);

  const handleReopenProblems = useCallback(() => {
    const next = new Set(dismissedKeys);
    for (const p of problems) {
      next.delete(libraryProblemKey(p));
    }
    saveDismissedProblemKeys(next);
    setDismissedKeys(next);
    if (hasSkillConflict) {
      setTab("skills");
    }
    window.requestAnimationFrame(() => {
      bannerRef.current?.focus();
      bannerRef.current?.scrollIntoView({ block: "nearest" });
    });
  }, [dismissedKeys, hasSkillConflict, problems]);

  return (
    <div className="lib-island">
      <div className="lib-topbar">
        <div className="lib-topbar-left">
          <span className="lib-topbar-title">{L("资源库", "Library")}</span>
          <div className="lib-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === "instructions"}
              className={`lib-tab${tab === "instructions" ? " is-active" : ""}`}
              onClick={() => setTab("instructions")}
            >
              <BookOpen size={13} />
              <span>{L("指令集", "Instructions")}</span>
              {data && <span className="lib-tab-count">{data.instrSets.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "skills"}
              className={`lib-tab${tab === "skills" ? " is-active" : ""}`}
              onClick={() => setTab("skills")}
            >
              <Sparkles size={13} />
              <span>Skills</span>
              {data && <span className="lib-tab-count">{data.skills.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "mcp"}
              className={`lib-tab${tab === "mcp" ? " is-active" : ""}`}
              onClick={() => setTab("mcp")}
            >
              <Plug size={13} />
              <span>MCP</span>
              {data && <span className="lib-tab-count">{data.mcp.length}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === "projects"}
              className={`lib-tab${tab === "projects" ? " is-active" : ""}`}
              onClick={() => setTab("projects")}
            >
              <FolderGit2 size={13} />
              <span>{L("项目", "Projects")}</span>
              {data && <span className="lib-tab-count">{data.projects.length}</span>}
            </button>
          </div>
        </div>

        <div className="lib-topbar-right">
          {showReopenButton && (
            <button
              type="button"
              className="btn ghost btn-sm lib-warn-pill"
              onClick={handleReopenProblems}
            >
              <AlertTriangle size={13} />
              <span>{L(`同步提醒 (${problemCount})`, `Sync alerts (${problemCount})`)}</span>
            </button>
          )}
          {data?.magpieDetected && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void handleOpenMagpieImport()}
              title={L("从 ~/.config/magpie 导入指令集、MCP 与 Skills", "Import instructions, MCPs, and Skills from ~/.config/magpie")}
            >
              <Download size={13} />
              <span>{L("从 Magpie 导入", "Import from Magpie")}</span>
            </button>
          )}
          <button
            type="button"
            className="btn primary btn-sm"
            disabled={busy || loading}
            onClick={() => void runMutation(() => api.syncLibrary(), L("全量同步完成", "Full sync complete"))}
          >
            <RefreshSpinner active={busy} size={13} />
            <span>{L("立即同步", "Sync now")}</span>
          </button>
        </div>
      </div>

      <div className="lib-body">
        <div className="lib-inner">
          {notice && (
            <div className={`lib-banner is-${notice.kind}`}>
              <span>{notice.text}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label={L("关闭提示", "Dismiss notice")}>
                <X size={13} />
              </button>
            </div>
          )}

          {data && data.targets.length === 0 && (
            <div className="lib-banner">
              <span>{L("尚未检测到可用的 CLI", "No available CLI detected")}</span>
              <button type="button" className="btn btn-sm" onClick={onOpenCLITools}>{L("前往安装 CLI", "Install CLI")}</button>
            </div>
          )}

          {data && visibleProblems.length > 0 && (
            <LibrarySyncBanner
              data={data}
              problems={visibleProblems}
              busy={busy}
              isSkillsTab={tab === "skills"}
              bannerRef={bannerRef}
              onDismiss={handleDismissProblems}
              setBusy={setBusy}
              setNotice={setNotice}
              applyView={applyView}
              runMutation={runMutation}
            />
          )}

          {loading && !data ? (
            <div className="lib-empty">{L("正在读取本机 Agent 与资源库...", "Loading local agents and library...")}</div>
          ) : !data ? (
            <div className="lib-empty">{L("无法加载资源库", "Unable to load library")}</div>
          ) : (
            <>
              {tab === "instructions" && (
                <InstructionsTab
                  data={data}
                  busy={busy}
                  draftResetSeq={draftResetSeq}
                  setBusy={setBusy}
                  setNotice={setNotice}
                  applyView={applyView}
                  runMutation={runMutation}
                />
              )}
              {tab === "skills" && (
                <SkillsTab
                  data={data}
                  busy={busy}
                  setBusy={setBusy}
                  setNotice={setNotice}
                  applyView={applyView}
                  runMutation={runMutation}
                />
              )}
              {tab === "mcp" && (
                <McpTab
                  data={data}
                  agents={agents}
                  busy={busy}
                  setBusy={setBusy}
                  setNotice={setNotice}
                  applyView={applyView}
                  runMutation={runMutation}
                  onOpenMemorySettings={onOpenMemorySettings}
                  onOpenMemory={onOpenMemory}
                  onOpenWorks={onOpenWorks}
                  onOpenCLITools={onOpenCLITools}
                />
              )}
              {tab === "projects" && (
                <ProjectsTab
                  data={data}
                  workspaceProjects={workspaceProjects}
                  busy={busy}
                  draftResetSeq={draftResetSeq}
                  runMutation={runMutation}
                />
              )}
            </>
          )}
        </div>
      </div>

      <MagpieImportModal
        magpieModal={magpieModal}
        setMagpieModal={setMagpieModal}
        onConfirm={handleConfirmMagpieImport}
      />
    </div>
  );
}
