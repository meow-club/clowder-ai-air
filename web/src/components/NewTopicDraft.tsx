import { ChevronDown, ChevronRight, Folder, KeyRound, MessageSquare, Plus, Settings, Terminal, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  api,
  isAgentReady,
  type Agent,
  type DetectedHarness,
  type Project,
  type Topic,
  type Work,
} from "../lib/api";
import { subscribeDesktopFilesDropped, supportsDesktopFileDrop } from "../lib/desktopBridge";
import { NEW_TOPIC_DRAFT_KEY } from "../lib/draftStore";
import { useI18n } from "../lib/i18n";
import { classifyOnboardingState } from "../lib/onboardingState";
import {
  resolveInitialNewTopicLeadAgentId,
  resolveInitialNewTopicProjectId,
  resolveRecentProjectIds,
  writeLastNewTopicLeadAgentId,
  writeLastNewTopicProjectId,
} from "../lib/newTopicPrefs";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { pickRecentWorks } from "../lib/works";
import { AgentAvatar, HarnessGlyph, getHarnessInfo } from "./AgentAvatar";
import { Composer, extractDroppedFiles, type ComposerHandle } from "./Composer";
import { FolderPickerPopover, shortenHomePath } from "./FolderPickerPopover";
import type { HarnessLoginRequest } from "./HarnessLoginModal";
import { LeadRoster } from "./LeadRoster";
import { LegacyMigration } from "./LegacyMigration";
import { WorkCard } from "./WorkCard";
import { RefreshSpinner } from "./WorkingIndicator";
import "./NewTopicDraft.css";

interface NewTopicDraftProps {
  onMigrationStarted: (topic: Topic) => void;
  projects: Project[];
  agents: Agent[];
  harnesses?: DetectedHarness[];
  topics?: Topic[];
  topicTitles?: ReadonlyMap<string, string>;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  works: Work[];
  focusTick?: number;
  presetProject?: { projectId: string | null; tick: number } | null;
  onRegisterProjectPath: (dirPath: string) => Promise<Project>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onAgentsChanged?: () => Promise<void>;
  onOpenMemberSettings?: () => void;
  onOpenSettingsTab?: (tab: "cli" | "accounts" | "members", focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOpenWork: (workId: string, version?: number | null) => void;
  onOpenWorks?: () => void;
  onCreateAndSend: (opts: {
    title: string;
    projectId: string | null;
    leadAgentId: string;
    endlessMode?: boolean;
    agentEfforts?: Record<string, string>;
    firstMessage: string;
    attachmentIds: string[];
  }) => Promise<void>;
}

function DraftNoAgentsBanner({
  agents,
  harnesses,
  onAgentsChanged,
  onOpenMemberSettings,
  onOpenSettingsTab,
  onRequestHarnessLogin,
}: {
  agents: Agent[];
  harnesses: DetectedHarness[];
  onAgentsChanged?: () => Promise<void>;
  onOpenMemberSettings?: () => void;
  onOpenSettingsTab?: (tab: "cli" | "accounts" | "members", focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
}) {
  const { L } = useI18n();
  const [scanningCLIs, setScanningCLIs] = useState(false);
  const [cliScanNote, setCliScanNote] = useState("");
  const [cliScanIsError, setCliScanIsError] = useState(false);

  const onboarding = useMemo(
    () => classifyOnboardingState(agents, harnesses),
    [agents, harnesses],
  );

  const openTab = (tab: "cli" | "accounts" | "members", focusAdapter?: string) => {
    if (onOpenSettingsTab) {
      onOpenSettingsTab(tab, focusAdapter);
      return;
    }
    onOpenMemberSettings?.();
  };

  const handleRescanCLIs = async () => {
    if (scanningCLIs) return;
    setScanningCLIs(true);
    setCliScanNote("");
    setCliScanIsError(false);
    try {
      const res = await api.syncDetectedAgents();
      if (onAgentsChanged) await onAgentsChanged();
      if (res.created.length === 0 && res.agents.filter((a) => isAgentReady(a)).length === 0) {
        const skipped = res.skippedUnauthenticated ?? [];
        if (skipped.length > 0) {
          setCliScanNote(
            L(
              `检测到 ${skipped.length} 个本机 CLI 待登录或缺少有效凭证，点右侧即可直接配置`,
              `Found ${skipped.length} local ${skipped.length === 1 ? "CLI" : "CLIs"} awaiting sign-in or credentials. Use the action to configure.`,
            ),
          );
        } else if (res.installedAdapters.length === 0) {
          setCliScanNote(
            L(
              "暂未检测到本机 CLI，点右侧前往安装 Claude Code / Codex / DeepSeek (dsh) 等",
              "No local CLIs detected yet. Open CLI Tools to install Claude Code, Codex, DeepSeek (dsh), etc.",
            ),
          );
        }
      }
    } catch (e) {
      setCliScanIsError(true);
      setCliScanNote(e instanceof Error ? e.message : String(e));
    } finally {
      setScanningCLIs(false);
    }
  };

  const harnessById = useMemo(
    () => new Map(harnesses.map((h) => [h.id, h])),
    [harnesses],
  );

  if (onboarding.state === "ready") return null;

  const firstUnauth = onboarding.unauthInstalledHarnesses[0];
  const firstUnavailable = onboarding.unavailableAgents[0];
  const firstUnavailableHarness = firstUnavailable ? harnessById.get(firstUnavailable.adapter) : undefined;
  const firstUnavailableMissingCLI = firstUnavailableHarness?.installed === false;

  const title =
    onboarding.state === "members_unavailable"
      ? L(
          `当前 ${onboarding.unavailableAgents.length} 位成员暂不可用`,
          `${onboarding.unavailableAgents.length} member(s) are currently unavailable`,
        )
      : onboarding.state === "ready_no_members"
        ? L(
            `已检测到 ${onboarding.readyUnaddedHarnesses.length} 个可用 CLI，尚未加入成员`,
            `Found ${onboarding.readyUnaddedHarnesses.length} ready CLI(s), not yet added as members`,
          )
        : onboarding.state === "installed_unauth"
          ? L(
              `已检测到 ${onboarding.unauthInstalledHarnesses.length} 个 CLI，待登录或配置凭证`,
              `Found ${onboarding.unauthInstalledHarnesses.length} CLI(s) awaiting sign-in or credentials`,
            )
          : L("尚未检测到本机 AI CLI", "No local AI CLIs detected");

  const defaultSub =
    onboarding.state === "members_unavailable"
      ? L(
          "完成安装、登录或修复绑定账号后即可恢复对话，当前草稿会保留",
          "Finish installing, signing in, or fixing bound accounts to continue. Your draft is preserved.",
        )
      : onboarding.state === "ready_no_members"
        ? L(
            "点击右侧一键添加到当前团队，配置与模型默认跟随各 CLI 自身设置",
            "Click to add them to your team. Models and defaults follow each CLI's own settings.",
          )
        : onboarding.state === "installed_unauth"
          ? L(
              "选择下面任意 CLI 登录或配置 API Key，完成后会自动加入团队并保留当前草稿",
              "Sign in or configure an API key for any CLI below. It will join your team automatically and preserve your draft.",
            )
          : L(
              "先安装 Claude Code、Codex、DeepSeek (dsh) 等任意 CLI，完成后会自动同步到团队",
              "Install Claude Code, Codex, DeepSeek (dsh), or another supported CLI first. It will sync to your team automatically.",
            );

  return (
    <div className="draft-no-agents-bar" role="status">
      <div className="draft-no-agents-copy">
        <div className="draft-no-agents-title">{title}</div>
        <div className={`draft-no-agents-sub${cliScanIsError ? " is-error" : ""}`}>
          {cliScanNote || defaultSub}
        </div>
        {onboarding.state === "installed_unauth" && (
          <div className="draft-no-agents-chips">
            {onboarding.unauthInstalledHarnesses.map((h) => (
              <button
                key={h.id}
                type="button"
                className="draft-onboarding-chip"
                onClick={() => openTab("accounts", h.id)}
              >
                <HarnessGlyph adapter={h.id} size={13} />
                <span>{h.label}</span>
              </button>
            ))}
          </div>
        )}
        {onboarding.state === "members_unavailable" && (
          <div className="draft-no-agents-chips">
            {onboarding.unavailableAgents.map((a) => {
              const h = harnessById.get(a.adapter);
              const missingCLI = h?.installed === false;
              const reason =
                a.runtimeUnavailableReason ||
                (missingCLI
                  ? L("CLI 未安装", "CLI not installed")
                  : L("未登录或缺少凭证", "Not signed in or missing credentials"));
              return (
                <button
                  key={a.id}
                  type="button"
                  className="draft-onboarding-chip"
                  onClick={() => openTab(missingCLI ? "cli" : "accounts", a.adapter)}
                >
                  <AgentAvatar agent={a} size={15} />
                  <span>{a.displayName}</span>
                  <span className="draft-onboarding-chip-meta">{reason}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="draft-no-agents-actions">
        {onboarding.state === "no_cli" && (
          <>
            <button type="button" className="btn primary" onClick={() => openTab("cli")}>
              <Terminal size={13} />
              <span>{L("安装 CLI", "Install CLI")}</span>
            </button>
            <button
              type="button"
              className="btn"
              disabled={scanningCLIs}
              onClick={() => void handleRescanCLIs()}
            >
              <RefreshSpinner active={scanningCLIs} size={13} />
              <span>{scanningCLIs ? L("扫描中...", "Scanning…") : L("重新扫描", "Rescan")}</span>
            </button>
          </>
        )}
        {onboarding.state === "installed_unauth" && firstUnauth && (
          <>
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                if (onRequestHarnessLogin) {
                  onRequestHarnessLogin({
                    adapter: firstUnauth.id,
                    reason: firstUnauth.authDetail || undefined,
                  });
                } else {
                  openTab("accounts", firstUnauth.id);
                }
              }}
            >
              <KeyRound size={13} />
              <span>
                {onRequestHarnessLogin
                  ? L(`登录 ${getHarnessInfo(firstUnauth.id).label}`, `Sign in to ${getHarnessInfo(firstUnauth.id).label}`)
                  : L("配置账号", "Configure accounts")}
              </span>
            </button>
            <button type="button" className="btn" onClick={() => openTab("accounts", firstUnauth.id)}>
              <Settings size={13} />
              <span>{L("账号设置", "Accounts")}</span>
            </button>
          </>
        )}
        {onboarding.state === "ready_no_members" && (
          <>
            <button
              type="button"
              className="btn primary"
              disabled={scanningCLIs}
              onClick={() => void handleRescanCLIs()}
            >
              {scanningCLIs ? <RefreshSpinner active size={13} /> : <Plus size={13} />}
              <span>
                {scanningCLIs
                  ? L("添加中...", "Adding…")
                  : L("添加检测到的成员", "Add detected members")}
              </span>
            </button>
            {(onOpenSettingsTab || onOpenMemberSettings) && (
              <button type="button" className="btn" onClick={() => openTab("members")}>
                <Settings size={13} />
                <span>{L("成员设置", "Members")}</span>
              </button>
            )}
          </>
        )}
        {onboarding.state === "members_unavailable" && firstUnavailable && (
          <>
            <button
              type="button"
              className="btn primary"
              onClick={() => openTab(firstUnavailableMissingCLI ? "cli" : "accounts", firstUnavailable.adapter)}
            >
              {firstUnavailableMissingCLI ? <Terminal size={13} /> : <KeyRound size={13} />}
              <span>
                {firstUnavailableMissingCLI
                  ? L("去安装", "Install CLI")
                  : firstUnavailable.accountId
                    ? L("修复绑定账号", "Fix account")
                    : L("修复配置", "Fix config")}
              </span>
            </button>
            {(onOpenSettingsTab || onOpenMemberSettings) && (
              <button type="button" className="btn" onClick={() => openTab("members")}>
                <Settings size={13} />
                <span>{L("成员设置", "Members")}</span>
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function DraftRecentWorksSection({
  works,
  recentWorks,
  agentMap,
  onOpenWork,
  onOpenWorks,
}: {
  works: Work[];
  recentWorks: Work[];
  agentMap: Map<string, Agent>;
  onOpenWork: (workId: string, version?: number | null) => void;
  onOpenWorks?: () => void;
}) {
  const { L } = useI18n();
  if (recentWorks.length === 0) return null;
  return (
    <section className="draft-recent-works" aria-label={L("最近作品", "Recent Works")}>
      <div className="draft-recent-works-head">
        <span className="draft-recent-works-title">{L("最近作品", "Recent Works")}</span>
        {works.length > recentWorks.length && onOpenWorks && (
          <button type="button" className="draft-recent-works-more" onClick={onOpenWorks}>
            <span>{L(`全部 ${works.length} 件`, `All ${works.length}`)}</span>
            <ChevronRight size={12} />
          </button>
        )}
      </div>
      <div className="draft-recent-works-grid">
        {recentWorks.map((w) => (
          <WorkCard
            key={w.id}
            work={w}
            agent={w.agentId ? agentMap.get(w.agentId) : undefined}
            onClick={() => onOpenWork(w.id, w.latestVersion)}
          />
        ))}
      </div>
    </section>
  );
}

function DraftDirectoryPicker({
  projects,
  selectedProject,
  recentProjectIds,
  onSelectProject,
  onSelectPath,
  onSelectNone,
  onDeleteProject,
}: {
  projects: Project[];
  selectedProject: Project | null;
  recentProjectIds: string[];
  onSelectProject: (p: Project) => void;
  onSelectPath: (dirPath: string) => Promise<void>;
  onSelectNone: () => void;
  onDeleteProject?: (p: Project) => Promise<void>;
}) {
  const { L } = useI18n();
  const [pickerOpen, setPickerOpen] = useState(false);

  return (
    <div className="draft-dir-anchor">
      <button
        type="button"
        className={`draft-dir-trigger${pickerOpen ? " is-open" : ""}${selectedProject ? "" : " is-none"}`}
        aria-expanded={pickerOpen}
        aria-haspopup="menu"
        title={
          selectedProject
            ? L(`主工作目录：${selectedProject.path}`, `Primary folder: ${selectedProject.path}`)
            : L("纯对话（不关联本地目录）", "Chat only (no local folder)")
        }
        onClick={() => setPickerOpen((v) => !v)}
      >
        {selectedProject ? (
          <Folder size={13.5} className="draft-dir-ico is-accent" />
        ) : (
          <MessageSquare size={13.5} className="draft-dir-ico" />
        )}
        <span className="draft-dir-text">
          <span className="draft-dir-prefix">
            {selectedProject ? L("工作目录", "Folder") : L("模式", "Mode")}
          </span>
          <span className="draft-dir-name">
            {selectedProject ? selectedProject.name : L("纯对话（不关联目录）", "Chat only (no folder)")}
          </span>
          {selectedProject && (
            <span className="draft-dir-path">{shortenHomePath(selectedProject.path)}</span>
          )}
        </span>
        <ChevronDown size={13} className="draft-dir-chev" />
      </button>

      {pickerOpen && (
        <FolderPickerPopover
          projects={projects}
          selectedPaths={selectedProject ? [selectedProject.path] : []}
          recentProjectIds={recentProjectIds}
          allowNone
          alignUp
          onSelectProject={onSelectProject}
          onSelectPath={onSelectPath}
          onSelectNone={onSelectNone}
          onDeleteProject={onDeleteProject}
          onClose={() => setPickerOpen(false)}
        />
      )}
    </div>
  );
}

function useDraftFileDrop(composerRef: RefObject<ComposerHandle | null>) {
  const { L } = useI18n();
  const [dragActive, setDragActive] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (!supportsDesktopFileDrop()) return;
    return subscribeDesktopFilesDropped((ev) => {
      if (ev.target && ev.target !== "draft") return;
      if (ev.items.length === 0) return;
      dragDepthRef.current = 0;
      setDragActive(false);
      setDropNotice("");
      composerRef.current?.insertLocalPaths(ev.items);
      window.requestAnimationFrame(() => composerRef.current?.focus());
    });
  }, [composerRef]);

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  const dragHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragActive(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragActive(false);
    },
    onDrop: (e: React.DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragActive(false);
      if (supportsDesktopFileDrop()) return;
      const { files, skippedDirs } = extractDroppedFiles(e.dataTransfer);
      if (skippedDirs > 0) {
        setDropNotice(
          L(
            "浏览器无法读取拖入的文件夹路径，请复制文件夹后粘贴，或使用桌面端直接拖入",
            "Browsers cannot read dropped folder paths. Copy and paste the folder, or drag it in the desktop app.",
          ),
        );
      }
      if (files.length > 0) composerRef.current?.addFiles(files);
    },
  };

  return { dragActive, dropNotice, setDropNotice, dragHandlers };
}

interface DraftBottomDockProps {
  composerRef: RefObject<ComposerHandle | null>;
  projects: Project[];
  selectedProject: Project | null;
  selectedProjectId: string | null;
  recentProjectIds: string[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  works: Work[];
  topicTitles?: ReadonlyMap<string, string>;
  onEnsureTopicTitles?: (topicIds: readonly string[]) => void;
  leadAgentId: string;
  endlessMode: boolean;
  agentEfforts: Record<string, string>;
  dropNotice: string;
  onClearDropNotice: () => void;
  onPickProject: (p: Project) => void;
  onRegisterPath: (dirPath: string) => Promise<void>;
  onPickNone: () => void;
  onDeleteProject?: (p: Project) => Promise<void>;
  onSelectLead: (nextId: string) => void;
  onToggleEndless: (enabled: boolean) => void;
  onChangeEfforts: (next: Record<string, string>) => void;
  onSend: (content: string, attachmentIds: string[]) => Promise<void>;
}

function DraftBottomDock(d: DraftBottomDockProps) {
  return (
    <div className="draft-dock">
      <div className="draft-dock-inner">
        <div className="draft-context-row">
          <DraftDirectoryPicker
            projects={d.projects}
            selectedProject={d.selectedProject}
            recentProjectIds={d.recentProjectIds}
            onSelectProject={d.onPickProject}
            onSelectPath={d.onRegisterPath}
            onSelectNone={d.onPickNone}
            onDeleteProject={
              d.onDeleteProject
                ? async (p) => {
                    await d.onDeleteProject!(p);
                    if (d.selectedProjectId === p.id) d.onPickNone();
                  }
                : undefined
            }
          />
          <LeadRoster
            agents={d.agents}
            harnesses={d.harnesses}
            agentEfforts={d.agentEfforts}
            leadAgentId={d.leadAgentId}
            endlessMode={d.endlessMode}
            placement="hero"
            popUp
            onSelect={d.onSelectLead}
            onToggleEndless={d.onToggleEndless}
          />
        </div>

        <Composer
          ref={d.composerRef}
          variant="draft"
          draftKey={NEW_TOPIC_DRAFT_KEY}
          autoFocus
          leadAgentId={d.leadAgentId}
          agents={d.agents}
          works={d.works}
          topicTitles={d.topicTitles}
          onEnsureTopicTitles={d.onEnsureTopicTitles}
          harnesses={d.harnesses}
          agentEfforts={d.agentEfforts}
          onChangeAgentEfforts={d.onChangeEfforts}
          notice={d.dropNotice}
          onClearNotice={d.onClearDropNotice}
          onSend={d.onSend}
        />
      </div>
    </div>
  );
}

function useNewTopicDraftSelection({
  projects,
  agents,
  topics,
  presetProject,
  onRegisterProjectPath,
}: Pick<NewTopicDraftProps, "projects" | "agents" | "presetProject" | "onRegisterProjectPath"> & {
  topics: Topic[];
}) {
  const userPickedProjectRef = useRef(Boolean(presetProject && presetProject.tick > 0));
  const userPickedLeadRef = useRef(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(() =>
    presetProject && presetProject.tick > 0
      ? presetProject.projectId
      : resolveInitialNewTopicProjectId({ projects, topics }),
  );
  const [leadAgentId, setLeadAgentId] = useState(() =>
    resolveInitialNewTopicLeadAgentId({ agents, topics }),
  );
  const [endlessMode, setEndlessMode] = useState(false);
  const [agentEfforts, setAgentEfforts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!presetProject || presetProject.tick <= 0) return;
    userPickedProjectRef.current = true;
    setSelectedProjectId(presetProject.projectId);
  }, [presetProject]);
  useEffect(() => {
    if (!userPickedProjectRef.current) {
      setSelectedProjectId(resolveInitialNewTopicProjectId({ projects, topics }));
    }
  }, [projects, topics]);
  useEffect(() => {
    if (!userPickedLeadRef.current) {
      setLeadAgentId(resolveInitialNewTopicLeadAgentId({ agents, topics }));
    }
  }, [agents, topics]);

  const pickProject = (p: Project) => {
    userPickedProjectRef.current = true;
    setSelectedProjectId(p.id);
    writeLastNewTopicProjectId(p.id);
  };
  const registerPath = async (dirPath: string) => {
    userPickedProjectRef.current = true;
    const registered = await onRegisterProjectPath(dirPath);
    setSelectedProjectId(registered.id);
    writeLastNewTopicProjectId(registered.id);
  };
  const pickNone = () => {
    userPickedProjectRef.current = true;
    setSelectedProjectId(null);
    writeLastNewTopicProjectId(null);
  };
  const selectLead = (nextId: string) => {
    userPickedLeadRef.current = true;
    setLeadAgentId(nextId);
    if (!nextId) setEndlessMode(false);
    writeLastNewTopicLeadAgentId(nextId);
  };

  return {
    selectedProjectId,
    leadAgentId,
    endlessMode,
    setEndlessMode,
    agentEfforts,
    setAgentEfforts,
    pickProject,
    registerPath,
    pickNone,
    selectLead,
  };
}

function DraftDropOverlay() {
  const { L } = useI18n();
  return (
    <div className="drop-overlay">
      <div className="drop-overlay-card">
        <Upload size={22} />
        <span>
          {supportsDesktopFileDrop()
            ? L("松手插入文件路径到输入框", "Drop to insert file paths")
            : L("松手添加图片或文件到首条消息", "Drop to attach images or files")}
        </span>
      </div>
    </div>
  );
}

function DraftStageContent({
  heading,
  agents,
  harnesses,
  readyAgentsCount,
  works,
  recentWorks,
  agentMap,
  onMigrationStarted,
  onOpenMemberSettings,
  onOpenSettingsTab,
  onRequestHarnessLogin,
  onAgentsChanged,
  onOpenWork,
  onOpenWorks,
}: {
  heading: string;
  agents: Agent[];
  harnesses: DetectedHarness[];
  readyAgentsCount: number;
  works: Work[];
  recentWorks: Work[];
  agentMap: Map<string, Agent>;
  onMigrationStarted: (topic: Topic) => void;
  onOpenMemberSettings?: () => void;
  onOpenSettingsTab?: (tab: "cli" | "accounts" | "members", focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onAgentsChanged?: () => Promise<void>;
  onOpenWork: (workId: string, version?: number | null) => void;
  onOpenWorks?: () => void;
}) {
  return (
    <div className="draft-stage">
      <div className="draft-stage-inner">
        <h1 className="draft-heading">{heading}</h1>
        <LegacyMigration
          variant="banner"
          agents={agents}
          hideWhenNoReadyAgents
          onStarted={onMigrationStarted}
          onConfigure={onOpenMemberSettings}
        />
        {readyAgentsCount === 0 && (
          <DraftNoAgentsBanner
            agents={agents}
            harnesses={harnesses}
            onAgentsChanged={onAgentsChanged}
            onOpenMemberSettings={onOpenMemberSettings}
            onOpenSettingsTab={onOpenSettingsTab}
            onRequestHarnessLogin={onRequestHarnessLogin}
          />
        )}
        <DraftRecentWorksSection
          works={works}
          recentWorks={recentWorks}
          agentMap={agentMap}
          onOpenWork={onOpenWork}
          onOpenWorks={onOpenWorks}
        />
      </div>
    </div>
  );
}

/**
 * Paper-first new-topic draft canvas (bottom-anchored dock matching ChatPane):
 * - Upper stage shows the greeting, optional CLI onboarding bar, and recent published works
 * - Bottom dock keeps directory context, coordinator roster, and Composer aligned at the bottom
 *   so clicking "+ 新话题" at bottom-left moves naturally right without vertical travel or jump on send.
 */
export function NewTopicDraft(props: NewTopicDraftProps) {
  const {
    projects, agents, harnesses = [], topics = [], works, focusTick = 0,
    presetProject = null, onRegisterProjectPath, onCreateAndSend,
  } = props;
  const { uiStyle } = useUIStyle();
  const { resolvedLocale } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
  const composerRef = useRef<ComposerHandle>(null);
  const sel = useNewTopicDraftSelection({
    projects, agents, topics, presetProject, onRegisterProjectPath,
  });
  const drop = useDraftFileDrop(composerRef);

  useEffect(() => {
    if (focusTick > 0) composerRef.current?.focus();
  }, [focusTick]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === sel.selectedProjectId) ?? null,
    [projects, sel.selectedProjectId],
  );
  const recentProjectIds = useMemo(() => resolveRecentProjectIds(projects, topics, 3), [projects, topics]);
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const recentWorks = useMemo(() => pickRecentWorks(works, 3), [works]);

  const handleSend = async (content: string, attachmentIds: string[]) => {
    writeLastNewTopicProjectId(sel.selectedProjectId);
    writeLastNewTopicLeadAgentId(sel.leadAgentId);
    await onCreateAndSend({
      title: "", projectId: sel.selectedProjectId, leadAgentId: sel.leadAgentId,
      endlessMode: Boolean(sel.leadAgentId && sel.endlessMode),
      agentEfforts: sel.agentEfforts, firstMessage: content, attachmentIds,
    });
    sel.setEndlessMode(false);
    sel.setAgentEfforts({});
  };

  return (
    <section className="chat-col" data-file-drop-target="draft" {...drop.dragHandlers}>
      <DraftStageContent
        heading={styleCopy.draftHeading}
        agents={agents}
        harnesses={harnesses}
        readyAgentsCount={readyAgents.length}
        works={works}
        recentWorks={recentWorks}
        agentMap={agentMap}
        onMigrationStarted={props.onMigrationStarted}
        onOpenMemberSettings={props.onOpenMemberSettings}
        onOpenSettingsTab={props.onOpenSettingsTab}
        onRequestHarnessLogin={props.onRequestHarnessLogin}
        onAgentsChanged={props.onAgentsChanged}
        onOpenWork={props.onOpenWork}
        onOpenWorks={props.onOpenWorks}
      />
      <DraftBottomDock
        composerRef={composerRef}
        projects={projects}
        selectedProject={selectedProject}
        selectedProjectId={sel.selectedProjectId}
        recentProjectIds={recentProjectIds}
        agents={agents}
        harnesses={harnesses}
        works={works}
        topicTitles={props.topicTitles}
        onEnsureTopicTitles={props.onEnsureTopicTitles}
        leadAgentId={sel.leadAgentId}
        endlessMode={sel.endlessMode}
        agentEfforts={sel.agentEfforts}
        dropNotice={drop.dropNotice}
        onClearDropNotice={() => drop.setDropNotice("")}
        onPickProject={sel.pickProject}
        onRegisterPath={sel.registerPath}
        onPickNone={sel.pickNone}
        onDeleteProject={props.onDeleteProject}
        onSelectLead={sel.selectLead}
        onToggleEndless={sel.setEndlessMode}
        onChangeEfforts={sel.setAgentEfforts}
        onSend={handleSend}
      />
      {drop.dragActive && <DraftDropOverlay />}
    </section>
  );
}
