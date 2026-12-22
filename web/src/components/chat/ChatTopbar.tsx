import {
  ChevronDown,
  PanelRight,
  Pin,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  STATUS_META,
  isAgentReady,
  type Agent,
  type CompanionSnapshot,
  type DetectedHarness,
  type Project,
  type ProjectWorktrees,
  type Topic,
  type TopicRelation,
} from "../../lib/api";
import { buildCompanionTopbarTooltip } from "../../lib/companionDisplay";
import { useI18n } from "../../lib/i18n";
import { isImeComposing } from "../../lib/ime";
import { AVATAR_SIZE, AgentAvatar } from "../../ui/AgentAvatar";
import { LeadRoster } from "../../ui/LeadRoster";
import { TopicLineagePopover } from "../../ui/TopicLineagePopover";
import { TopicContextToast } from "../../ui/TopicContextMenu";
import { WorkingIndicator } from "../../ui/WorkingIndicator";
import { WorktreePopover, type BrowsingWorktree, type RemoveWorktrees } from "../../ui/WorktreePopover";
import { ChatTopbarRepoMenu } from "./ChatTopbarRepoMenu";

interface ChatTopbarProps {
  topic: Topic;
  projects: Project[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  workingAgents: Agent[];
  endlessRetrying: boolean;
  isCompanionTopic: boolean;
  companionSnapshot: CompanionSnapshot | null;
  companionMainAgent: Agent | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
  sceneOpen: boolean;
  chatRightInset: number;
  openWorkbenchTabCount: number;
  onToggleScene: () => void;
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onTogglePin?: () => Promise<void>;
  onSetLeadAgent: (agentId: string) => Promise<void>;
  onToggleEndless?: (enabled: boolean) => Promise<void>;
  onSaveEndlessGoal?: (goal: string) => Promise<void>;
  onDismissStatus: () => Promise<void>;
  topicRelations: TopicRelation[];
  parentRelation: TopicRelation | null;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  onSelectTopic?: (topicId: string) => void;
  worktreeRepos: ProjectWorktrees[];
  worktreesLoading: boolean;
  onRefreshWorktrees: () => void | Promise<void>;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuoteFile: (refText: string) => void;
  onRemoveWorktrees: RemoveWorktrees;
  onJumpStreaming?: () => void;
}

type LocalizeFn = (zh: string, en: string) => string;

function ChatPinButton({
  pinned,
  onTogglePin,
  L,
}: {
  pinned: boolean;
  onTogglePin: () => Promise<void>;
  L: LocalizeFn;
}) {
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <>
      <button
        type="button"
        className={`chat-pin-btn${pinned ? " is-pinned" : ""}`}
        title={pinned ? L("取消置顶此话题", "Unpin topic") : L("置顶此话题", "Pin topic")}
        aria-label={pinned ? L("取消置顶此话题", "Unpin topic") : L("置顶此话题", "Pin topic")}
        aria-pressed={pinned}
        disabled={busy}
        onClick={async () => {
          if (busy) return;
          setBusy(true);
          try {
            await onTogglePin();
          } catch {
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
            setToast({
              text: L("置顶操作失败，请重试", "Failed to update pin. Retry."),
              isError: true,
            });
            timerRef.current = window.setTimeout(() => {
              setToast(null);
              timerRef.current = null;
            }, 2200);
          } finally {
            setBusy(false);
          }
        }}
      >
        <Pin size={13.5} strokeWidth={1.8} fill={pinned ? "currentColor" : "none"} />
      </button>
      <TopicContextToast toast={toast} />
    </>
  );
}

function CompanionTopbarLeft({
  topicId,
  companionMainAgent,
  companionSnapshot,
  agents,
  onSwitchCompanionMainCat,
  onOpenMemberSettings,
  isEn,
  L,
}: {
  topicId: string;
  companionMainAgent: Agent | null;
  companionSnapshot: CompanionSnapshot | null;
  agents: Agent[];
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
  isEn: boolean;
  L: LocalizeFn;
}) {
  const [mainCatPopOpen, setMainCatPopOpen] = useState(false);
  const mainCatPopRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setMainCatPopOpen(false);
  }, [topicId, companionMainAgent?.id]);

  useEffect(() => {
    if (!mainCatPopOpen) return;
    const onDown = (e: MouseEvent) => {
      if (mainCatPopRef.current && !mainCatPopRef.current.contains(e.target as Node)) {
        setMainCatPopOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMainCatPopOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [mainCatPopOpen]);

  return (
    <div className="comp-topbar-left">
      {companionMainAgent ? (
        <div className="comp-maincat-anchor" ref={mainCatPopRef}>
          <button
            type="button"
            className={`comp-maincat-btn${mainCatPopOpen ? " is-open" : ""}`}
            title={
              mainCatPopOpen
                ? undefined
                : buildCompanionTopbarTooltip(companionMainAgent.displayName, isEn)
            }
            aria-label={L(
              `伙伴 · ${companionMainAgent.displayName}，点击切换常驻主猫`,
              `Companion · ${companionMainAgent.displayName}, click to switch Main Cat`,
            )}
            aria-haspopup="menu"
            aria-expanded={mainCatPopOpen}
            onClick={() => setMainCatPopOpen((v) => !v)}
          >
            <AgentAvatar agent={companionMainAgent} size={AVATAR_SIZE.control} />
            <span className="comp-topbar-title">{L("伙伴", "Companion")}</span>
            <span className="comp-topbar-sep" aria-hidden="true">
              ·
            </span>
            <span className="comp-topbar-catname">{companionMainAgent.displayName}</span>
            <ChevronDown className="comp-topbar-chev" size={12} strokeWidth={2} />
          </button>
          {mainCatPopOpen && onSwitchCompanionMainCat && (
            <div
              className="comp-maincat-pop"
              role="menu"
              aria-label={L("选择常驻主猫", "Choose Main Cat")}
            >
              <div className="comp-maincat-pop-title">{L("选择常驻主猫", "Choose Main Cat")}</div>
              {agents.map((ag) => {
                const active = ag.id === companionMainAgent.id;
                return (
                  <button
                    key={ag.id}
                    type="button"
                    className={`comp-maincat-pop-row${active ? " is-active" : ""}`}
                    onClick={() => {
                      setMainCatPopOpen(false);
                      if (!active) void onSwitchCompanionMainCat(ag.id);
                    }}
                  >
                    <AgentAvatar agent={ag} size={AVATAR_SIZE.control} />
                    <span className="comp-maincat-pop-name">{ag.displayName}</span>
                    <span className="comp-maincat-pop-role">
                      {active
                        ? L("当前主猫", "Active")
                        : !isAgentReady(ag)
                          ? L("未就绪", "Not ready")
                          : ag.adapter}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      ) : (
        <>
          <span className="comp-topbar-title">{L("伙伴", "Companion")}</span>
          {onOpenMemberSettings && (
            <button
              type="button"
              className="comp-maincat-setup-btn"
              title={L("前往成员设置配置主猫", "Open member settings to configure a Main Cat")}
              onClick={() => onOpenMemberSettings("members")}
            >
              {L("去配置主猫", "Set up Main Cat")}
            </button>
          )}
        </>
      )}
      <span className="comp-topbar-status">
        {!companionMainAgent ? (
          <>
            <span className="comp-topbar-dot is-muted" aria-hidden="true" />
            <span>{L("尚未配置成员", "No members yet")}</span>
          </>
        ) : !isAgentReady(companionMainAgent) ? (
          <>
            <span className="comp-topbar-dot is-warn" aria-hidden="true" />
            <span>{L("主猫未就绪 · 自动整理已暂停", "Not ready · auto-organize paused")}</span>
          </>
        ) : companionSnapshot?.organizing ? (
          <>
            <WorkingIndicator size={11} />
            <span>{L("正在整理…", "Organizing…")}</span>
          </>
        ) : (
          <>
            <span className="comp-topbar-dot" aria-hidden="true" />
            <span>
              {companionSnapshot?.config.lastOrganizedAt
                ? L("已整理", "Organized")
                : L("自动整理已开启", "Auto-organize on")}
            </span>
          </>
        )}
      </span>
    </div>
  );
}

function NormalTopbarCrumb({
  topic,
  projects,
  parentRelation,
  topicRelations,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onDeleteProject,
  onSetPrimaryProject,
  onRenameTopic,
  onSelectTopic,
  onSpawnSubtopic,
  onDetachTopic,
  L,
}: {
  topic: Topic;
  projects: Project[];
  parentRelation: TopicRelation | null;
  topicRelations: TopicRelation[];
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onDeleteProject?: (project: Project) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onSelectTopic?: (topicId: string) => void;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  L: LocalizeFn;
}) {
  const [titleDraft, setTitleDraft] = useState(topic.title);
  const [editingTitle, setEditingTitle] = useState(false);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const initializedTopicIdRef = useRef(topic.id);

  useEffect(() => {
    if (initializedTopicIdRef.current !== topic.id) {
      initializedTopicIdRef.current = topic.id;
      setEditingTitle(false);
      setTitleDraft(topic.title);
      return;
    }
    if (!editingTitle) {
      setTitleDraft(topic.title);
    }
  }, [topic.id, topic.title, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
      titleInputRef.current?.select();
    }
  }, [editingTitle]);

  const commitTitle = () => {
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== topic.title) {
      onRenameTopic(trimmed);
    } else {
      setTitleDraft(topic.title);
    }
    setEditingTitle(false);
  };

  return (
    <div className="crumb-wrap">
      <ChatTopbarRepoMenu
        topic={topic}
        projects={projects}
        onOpenFilesPanel={onOpenFilesPanel}
        onAttachRefProject={onAttachRefProject}
        onAttachRefPath={onAttachRefPath}
        onRemoveProject={onRemoveProject}
        onDeleteProject={onDeleteProject}
        onSetPrimaryProject={onSetPrimaryProject}
      />

      <span className="crumb-sep" aria-hidden="true">
        /
      </span>

      {parentRelation && onSelectTopic && (
        <>
          <button
            type="button"
            className="crumb-parent-btn"
            title={L(
              `回到上级话题「${parentRelation.topic.title}」`,
              `Back to parent topic "${parentRelation.topic.title}"`,
            )}
            onClick={() => onSelectTopic(parentRelation.topic.id)}
          >
            {parentRelation.topic.title}
          </button>
          <span className="crumb-sep" aria-hidden="true">
            /
          </span>
        </>
      )}

      {editingTitle ? (
        <input
          ref={titleInputRef}
          className="title-input is-editing"
          value={titleDraft}
          aria-label={L("话题标题", "Topic title")}
          onChange={(e) => setTitleDraft(e.target.value)}
          onBlur={commitTitle}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              commitTitle();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setTitleDraft(topic.title);
              setEditingTitle(false);
            }
          }}
        />
      ) : (
        <button
          type="button"
          className="title-btn"
          title={L("点击重命名话题", "Click to rename topic")}
          onClick={() => {
            setTitleDraft(topic.title);
            setEditingTitle(true);
          }}
        >
          {topic.title}
        </button>
      )}

      {!editingTitle && onSelectTopic && (
        <TopicLineagePopover
          topic={topic}
          relations={topicRelations}
          onSelectTopic={onSelectTopic}
          onSpawnSubtopic={onSpawnSubtopic}
          onDetachTopic={onDetachTopic}
        />
      )}
    </div>
  );
}

function NormalTopbarRight({
  topic,
  agents,
  harnesses,
  workingAgents,
  endlessRetrying,
  sceneOpen,
  openWorkbenchTabCount,
  onToggleScene,
  onTogglePin,
  onSetLeadAgent,
  onToggleEndless,
  onSaveEndlessGoal,
  onDismissStatus,
  onSelectTopic,
  worktreeRepos,
  worktreesLoading,
  onRefreshWorktrees,
  onBrowseWorktree,
  onQuoteFile,
  onRemoveWorktrees,
  onJumpStreaming,
  L,
}: {
  topic: Topic;
  agents: Agent[];
  harnesses: DetectedHarness[];
  workingAgents: Agent[];
  endlessRetrying: boolean;
  sceneOpen: boolean;
  openWorkbenchTabCount: number;
  onToggleScene: () => void;
  onTogglePin?: () => Promise<void>;
  onSetLeadAgent: (agentId: string) => Promise<void>;
  onToggleEndless?: (enabled: boolean) => Promise<void>;
  onSaveEndlessGoal?: (goal: string) => Promise<void>;
  onDismissStatus: () => Promise<void>;
  onSelectTopic?: (topicId: string) => void;
  worktreeRepos: ProjectWorktrees[];
  worktreesLoading: boolean;
  onRefreshWorktrees: () => void | Promise<void>;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onQuoteFile: (refText: string) => void;
  onRemoveWorktrees: RemoveWorktrees;
  onJumpStreaming?: () => void;
  L: LocalizeFn;
}) {
  const st = STATUS_META[topic.status] ?? STATUS_META.idle;
  const statusDismissible = topic.status === "needs_reply" || topic.status === "error";
  const hasGitWorktrees = useMemo(
    () => worktreeRepos.some((r) => r.isGitRepo && r.worktrees.length > 0),
    [worktreeRepos],
  );
  const showLiveCapsule = hasGitWorktrees || topic.status === "working" || workingAgents.length > 0;
  const wbToggleLabel =
    openWorkbenchTabCount > 0
      ? L(
          `展开工作台（${openWorkbenchTabCount} 个已打开标签）`,
          `Open workbench (${openWorkbenchTabCount} open tabs)`,
        )
      : L("展开右侧工作台", "Open right workbench");

  return (
    <>
      <LeadRoster
        topicId={topic.id}
        agents={agents}
        harnesses={harnesses}
        agentEfforts={topic.agentEfforts}
        leadAgentId={topic.leadAgentId}
        endlessMode={Boolean(topic.endlessMode)}
        endlessRounds={topic.endlessRounds ?? 0}
        endlessRetrying={endlessRetrying}
        endlessGoal={topic.endlessGoal ?? ""}
        endlessGoalSource={topic.endlessGoalSource ?? ""}
        placement="topbar"
        onSelect={onSetLeadAgent}
        onToggleEndless={onToggleEndless}
        onSaveEndlessGoal={onSaveEndlessGoal}
      />
      {(agents.some((a) => isAgentReady(a)) || Boolean(topic.leadAgentId)) &&
        (statusDismissible ||
          showLiveCapsule ||
          Boolean(onTogglePin && !topic.archived) ||
          !sceneOpen) && <span className="topbar-divider" aria-hidden="true" />}
      {statusDismissible && (
        <button
          type="button"
          className="status-tag is-dismissible"
          style={{ background: st.tint, color: st.ink }}
          title={L(
            `${topic.needsReplyNote || topic.statusNote || st.label}（点击标记已知晓，移出待我回复）`,
            `${topic.needsReplyNote || topic.statusNote || st.label} (click to mark acknowledged)`,
          )}
          onClick={() => void onDismissStatus()}
        >
          <span className="dot" style={{ background: st.color }} />
          <span>{st.label}</span>
          <X size={11} className="status-tag-dismiss" />
        </button>
      )}
      {onTogglePin && !topic.archived && (
        <ChatPinButton pinned={Boolean(topic.pinned)} onTogglePin={onTogglePin} L={L} />
      )}
      <WorktreePopover
        topic={topic}
        agents={agents}
        workingAgents={workingAgents}
        isRouting={topic.status === "working" && workingAgents.length === 0}
        repos={worktreeRepos}
        loading={worktreesLoading}
        onRefresh={onRefreshWorktrees}
        onSelectTopic={(tid) => onSelectTopic?.(tid)}
        onBrowseWorktree={onBrowseWorktree}
        onQuotePath={onQuoteFile}
        onRemoveWorktrees={onRemoveWorktrees}
        onJumpStreaming={onJumpStreaming}
      />
      {!sceneOpen && (
        <button
          type="button"
          className={`icon-btn${openWorkbenchTabCount > 0 ? " has-wb-badge" : ""}`}
          title={wbToggleLabel}
          aria-label={wbToggleLabel}
          onClick={onToggleScene}
        >
          <PanelRight size={15} strokeWidth={1.7} />
          {openWorkbenchTabCount > 0 && (
            <span className="chat-wb-toggle-count">{openWorkbenchTabCount}</span>
          )}
        </button>
      )}
    </>
  );
}

export function ChatTopbar({
  topic,
  projects,
  agents,
  harnesses,
  workingAgents,
  endlessRetrying,
  isCompanionTopic,
  companionSnapshot,
  companionMainAgent,
  onSwitchCompanionMainCat,
  onOpenMemberSettings,
  sceneOpen,
  chatRightInset,
  openWorkbenchTabCount,
  onToggleScene,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onDeleteProject,
  onSetPrimaryProject,
  onRenameTopic,
  onTogglePin,
  onSetLeadAgent,
  onToggleEndless,
  onSaveEndlessGoal,
  onDismissStatus,
  topicRelations,
  parentRelation,
  onSpawnSubtopic,
  onDetachTopic,
  onSelectTopic,
  worktreeRepos,
  worktreesLoading,
  onRefreshWorktrees,
  onBrowseWorktree,
  onQuoteFile,
  onRemoveWorktrees,
  onJumpStreaming,
}: ChatTopbarProps) {
  const { isEn, L } = useI18n();
  const companionToggleLabel = sceneOpen
    ? L("收起右侧记忆与挂念", "Hide memory & follow-ups")
    : L("展开右侧记忆与挂念", "Show memory & follow-ups");

  return (
    <header
      className={`chat-topbar${!sceneOpen ? " is-scene-closed" : ""}`}
      style={chatRightInset > 0 ? { paddingRight: `${18 + chatRightInset}px` } : undefined}
    >
      <div className="chat-topbar-left">
        {isCompanionTopic ? (
          <CompanionTopbarLeft
            topicId={topic.id}
            companionMainAgent={companionMainAgent}
            companionSnapshot={companionSnapshot}
            agents={agents}
            onSwitchCompanionMainCat={onSwitchCompanionMainCat}
            onOpenMemberSettings={onOpenMemberSettings}
            isEn={isEn}
            L={L}
          />
        ) : (
          <NormalTopbarCrumb
            topic={topic}
            projects={projects}
            parentRelation={parentRelation}
            topicRelations={topicRelations}
            onOpenFilesPanel={onOpenFilesPanel}
            onAttachRefProject={onAttachRefProject}
            onAttachRefPath={onAttachRefPath}
            onRemoveProject={onRemoveProject}
            onDeleteProject={onDeleteProject}
            onSetPrimaryProject={onSetPrimaryProject}
            onRenameTopic={onRenameTopic}
            onSelectTopic={onSelectTopic}
            onSpawnSubtopic={onSpawnSubtopic}
            onDetachTopic={onDetachTopic}
            L={L}
          />
        )}
      </div>

      <div className="chat-topbar-right">
        {isCompanionTopic ? (
          <button
            type="button"
            className={`icon-btn${sceneOpen ? " is-active" : ""}`}
            title={companionToggleLabel}
            aria-label={companionToggleLabel}
            onClick={onToggleScene}
          >
            <PanelRight size={15} strokeWidth={1.7} />
          </button>
        ) : (
          <NormalTopbarRight
            topic={topic}
            agents={agents}
            harnesses={harnesses}
            workingAgents={workingAgents}
            endlessRetrying={endlessRetrying}
            sceneOpen={sceneOpen}
            openWorkbenchTabCount={openWorkbenchTabCount}
            onToggleScene={onToggleScene}
            onTogglePin={onTogglePin}
            onSetLeadAgent={onSetLeadAgent}
            onToggleEndless={onToggleEndless}
            onSaveEndlessGoal={onSaveEndlessGoal}
            onDismissStatus={onDismissStatus}
            onSelectTopic={onSelectTopic}
            worktreeRepos={worktreeRepos}
            worktreesLoading={worktreesLoading}
            onRefreshWorktrees={onRefreshWorktrees}
            onBrowseWorktree={onBrowseWorktree}
            onQuoteFile={onQuoteFile}
            onRemoveWorktrees={onRemoveWorktrees}
            onJumpStreaming={onJumpStreaming}
            L={L}
          />
        )}
      </div>
    </header>
  );
}
