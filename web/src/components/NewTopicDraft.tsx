import { RefreshSpinner } from "./WorkingIndicator";
import {
  ChevronDown,
  ChevronRight,
  Folder,
  MessageSquare,
  Settings,
  Upload,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { LegacyMigration } from "./LegacyMigration";
import { api, isAgentReady, type Agent, type DetectedHarness, type Project, type Topic, type Work } from "../lib/api";
import {
  resolveInitialNewTopicLeadAgentId,
  resolveInitialNewTopicProjectId,
  resolveRecentProjectIds,
  writeLastNewTopicLeadAgentId,
  writeLastNewTopicProjectId,
} from "../lib/newTopicPrefs";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { useI18n } from "../lib/i18n";
import { pickRecentWorks } from "../lib/works";
import {
  subscribeDesktopFilesDropped,
  supportsDesktopFileDrop,
} from "../lib/desktopBridge";
import { NEW_TOPIC_DRAFT_KEY } from "../lib/draftStore";
import {
  Composer,
  extractDroppedFiles,
  type ComposerHandle,
} from "./Composer";
import { FolderPickerPopover, shortenHomePath } from "./FolderPickerPopover";
import { LeadRoster } from "./LeadRoster";
import { WorkCard } from "./WorkCard";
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
  onAgentsChanged?: () => Promise<void>;
  onOpenMemberSettings?: () => void;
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

/**
 * Paper-first new-topic draft canvas (bottom-anchored dock matching ChatPane):
 * - Upper stage shows the greeting, optional CLI onboarding bar, and recent published works
 * - Bottom dock keeps directory context, coordinator roster, and Composer aligned at the bottom
 *   so clicking "+ 新话题" at bottom-left moves naturally right without vertical travel or jump on send.
 */
export function NewTopicDraft({
  projects,
  agents,
  harnesses = [],
  topics = [],
  topicTitles,
  onEnsureTopicTitles,
  works,
  focusTick = 0,
  presetProject = null,
  onRegisterProjectPath,
  onAgentsChanged,
  onMigrationStarted,
  onOpenMemberSettings,
  onOpenWork,
  onOpenWorks,
  onCreateAndSend,
}: NewTopicDraftProps) {
  const { uiStyle } = useUIStyle();
  const { L, resolvedLocale } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);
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
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const [dropNotice, setDropNotice] = useState("");
  const [scanningCLIs, setScanningCLIs] = useState(false);
  const [cliScanNote, setCliScanNote] = useState("");

  const handleRescanCLIs = async () => {
    if (scanningCLIs) return;
    setScanningCLIs(true);
    setCliScanNote("");
    try {
      const res = await api.syncDetectedAgents();
      if (onAgentsChanged) {
        await onAgentsChanged();
      }
      if (res.created.length === 0 && res.agents.filter((a) => isAgentReady(a)).length === 0) {
        const skipped = res.skippedUnauthenticated ?? [];
        if (skipped.length > 0) {
          setCliScanNote(
            L(
              `检测到 ${skipped.length} 个本机 CLI 但尚未登录或缺少有效 API Key，请在「设置 → 账号」配置后再试`,
              `Found ${skipped.length} local ${skipped.length === 1 ? "CLI" : "CLIs"}, but none are signed in or have a valid API key. Configure them in Settings → Accounts and retry.`,
            ),
          );
        } else {
          setCliScanNote(
            L(
              "暂未检测到本机 CLI，安装并登录 Claude Code / Codex / DeepSeek (dsh) 等后再试",
              "No local CLIs detected yet. Install and sign in to Claude Code, Codex, DeepSeek (dsh), etc., then scan again.",
            ),
          );
        }
      }
    } catch (e) {
      setCliScanNote(e instanceof Error ? e.message : String(e));
    } finally {
      setScanningCLIs(false);
    }
  };

  const dragDepthRef = useRef(0);
  const composerRef = useRef<ComposerHandle>(null);

  useEffect(() => {
    if (focusTick > 0) {
      composerRef.current?.focus();
    }
  }, [focusTick]);

  useEffect(() => {
    if (!presetProject || presetProject.tick <= 0) return;
    userPickedProjectRef.current = true;
    setSelectedProjectId(presetProject.projectId);
  }, [presetProject]);

  useEffect(() => {
    if (!supportsDesktopFileDrop()) return;
    return subscribeDesktopFilesDropped((ev) => {
      if (ev.target && ev.target !== "draft") return;
      if (ev.items.length === 0) return;
      dragDepthRef.current = 0;
      setDragActive(false);
      setDropNotice("");
      composerRef.current?.insertLocalPaths(ev.items);
      window.requestAnimationFrame(() => {
        composerRef.current?.focus();
      });
    });
  }, []);

  // Sync remembered or latest-topic defaults when async data loads before user picks explicitly.
  useEffect(() => {
    if (userPickedProjectRef.current) return;
    setSelectedProjectId(resolveInitialNewTopicProjectId({ projects, topics }));
  }, [projects, topics]);

  useEffect(() => {
    if (userPickedLeadRef.current) return;
    setLeadAgentId(resolveInitialNewTopicLeadAgentId({ agents, topics }));
  }, [agents, topics]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedProjectId) ?? null,
    [projects, selectedProjectId],
  );
  const recentProjectIds = useMemo(
    () => resolveRecentProjectIds(projects, topics, 3),
    [projects, topics],
  );
  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);
  const unauthInstalledCount = useMemo(
    () => harnesses.filter((h) => h.installed && h.authStatus === "logged_out").length,
    [harnesses],
  );
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const recentWorks = useMemo(() => pickRecentWorks(works, 3), [works]);

  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

  return (
    <section
      className="chat-col"
      data-file-drop-target="draft"
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepthRef.current += 1;
        setDragActive(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setDragActive(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        dragDepthRef.current = 0;
        setDragActive(false);
        // In the native desktop app, Wails delivers real local paths via WindowFilesDropped.
        if (supportsDesktopFileDrop()) {
          return;
        }
        const { files, skippedDirs } = extractDroppedFiles(e.dataTransfer);
        if (skippedDirs > 0) {
          setDropNotice(
            L(
              "浏览器无法读取拖入的文件夹路径，请复制文件夹后粘贴，或使用桌面端直接拖入",
              "Browsers cannot read dropped folder paths. Copy and paste the folder, or drag it in the desktop app.",
            ),
          );
        }
        if (files.length > 0) {
          composerRef.current?.addFiles(files);
        }
      }}
    >
      <div className="draft-stage">
        <div className="draft-stage-inner">
          <h1 className="draft-heading">{styleCopy.draftHeading}</h1>

          <LegacyMigration
            variant="banner"
            agents={agents}
            hideWhenNoReadyAgents
            onStarted={onMigrationStarted}
            onConfigure={onOpenMemberSettings}
          />

          {readyAgents.length === 0 && (
            <div className="draft-no-agents-bar" role="status">
              <div className="draft-no-agents-copy">
                <div className="draft-no-agents-title">
                  {unauthInstalledCount > 0 || agents.length > 0
                    ? L("尚无已就绪的 AI 成员", "No ready AI members")
                    : L("尚未检测到本机 AI CLI", "No local AI CLIs detected")}
                </div>
                <div className="draft-no-agents-sub">
                  {cliScanNote ||
                    (unauthInstalledCount > 0 || agents.length > 0
                      ? L(
                          "已检测到本机 CLI，但尚未登录或未配置有效 API Key / 订阅；完成配置后即可自动上场",
                          "Local CLIs were found, but they aren't signed in or configured with a valid API key yet.",
                        )
                      : L(
                          "安装并登录 Claude Code、Codex、DeepSeek (dsh) 等任意 CLI 后，点右侧即可自动预置团队成员",
                          "Install and sign in to Claude Code, Codex, DeepSeek (dsh), or another supported CLI, then scan to set up your team.",
                        ))}
                </div>
              </div>
              <div className="draft-no-agents-actions">
                <button
                  type="button"
                  className="btn primary"
                  disabled={scanningCLIs}
                  onClick={() => void handleRescanCLIs()}
                >
                  <RefreshSpinner active={scanningCLIs} size={13} />
                  <span>{scanningCLIs ? L("扫描中...", "Scanning…") : L("扫描本机 CLI", "Scan local CLIs")}</span>
                </button>
                {onOpenMemberSettings && (
                  <button
                    type="button"
                    className="btn"
                    onClick={onOpenMemberSettings}
                  >
                    <Settings size={13} />
                    <span>{L("成员设置", "Members")}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {recentWorks.length > 0 && (
            <section className="draft-recent-works" aria-label={L("最近作品", "Recent Works")}>
              <div className="draft-recent-works-head">
                <span className="draft-recent-works-title">{L("最近作品", "Recent Works")}</span>
                {works.length > recentWorks.length && onOpenWorks && (
                  <button
                    type="button"
                    className="draft-recent-works-more"
                    onClick={onOpenWorks}
                  >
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
          )}
        </div>
      </div>

      <div className="draft-dock">
        <div className="draft-dock-inner">
          <div className="draft-context-row">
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
                    <span className="draft-dir-path">
                      {shortenHomePath(selectedProject.path)}
                    </span>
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
                  onSelectProject={(p) => {
                    userPickedProjectRef.current = true;
                    setSelectedProjectId(p.id);
                    writeLastNewTopicProjectId(p.id);
                  }}
                  onSelectPath={async (dirPath) => {
                    userPickedProjectRef.current = true;
                    const registered = await onRegisterProjectPath(dirPath);
                    setSelectedProjectId(registered.id);
                    writeLastNewTopicProjectId(registered.id);
                  }}
                  onSelectNone={() => {
                    userPickedProjectRef.current = true;
                    setSelectedProjectId(null);
                    writeLastNewTopicProjectId(null);
                  }}
                  onClose={() => setPickerOpen(false)}
                />
              )}
            </div>

            <LeadRoster
              agents={agents}
              harnesses={harnesses}
              agentEfforts={agentEfforts}
              leadAgentId={leadAgentId}
              endlessMode={endlessMode}
              placement="hero"
              popUp
              onSelect={(nextId) => {
                userPickedLeadRef.current = true;
                setLeadAgentId(nextId);
                if (!nextId) setEndlessMode(false);
                writeLastNewTopicLeadAgentId(nextId);
              }}
              onToggleEndless={(enabled) => setEndlessMode(enabled)}
            />
          </div>

          <Composer
            ref={composerRef}
            variant="draft"
            draftKey={NEW_TOPIC_DRAFT_KEY}
            autoFocus
            leadAgentId={leadAgentId}
            agents={agents}
            works={works}
            topicTitles={topicTitles}
            onEnsureTopicTitles={onEnsureTopicTitles}
            harnesses={harnesses}
            agentEfforts={agentEfforts}
            onChangeAgentEfforts={(next) => setAgentEfforts(next)}
            notice={dropNotice}
            onClearNotice={() => setDropNotice("")}
            onSend={async (content, attachmentIds) => {
              writeLastNewTopicProjectId(selectedProjectId);
              writeLastNewTopicLeadAgentId(leadAgentId);
              await onCreateAndSend({
                title: "",
                projectId: selectedProjectId,
                leadAgentId,
                endlessMode: Boolean(leadAgentId && endlessMode),
                agentEfforts,
                firstMessage: content,
                attachmentIds,
              });
              setEndlessMode(false);
              setAgentEfforts({});
            }}
          />
        </div>
      </div>

      {dragActive && (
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
      )}
    </section>
  );
}
