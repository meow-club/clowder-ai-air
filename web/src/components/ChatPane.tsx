import { Upload } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import type {
  ActiveAgentState,
  Agent,
  Approval,
  CompanionSnapshot,
  DeliveryMode,
  DetectedHarness,
  Message,
  Project,
  ProjectWorktrees,
  Topic,
  TopicQueueSnapshot,
  Work,
} from "../lib/api";
import { supportsDesktopFileDrop } from "../lib/desktopBridge";
import { useI18n } from "../lib/i18n";
import {
  DEFAULT_REPLY_FOLD_MODE,
  lastHumanIndex,
  type ReplyFoldMode,
} from "../lib/messageFold";
import {
  collectTopicImages,
  resolveLightboxGallery,
  type LightboxOpenRequest,
} from "../lib/topicImages";
import { computeTopicRelations } from "../lib/topicTags";
import { ChatArchivedBanner } from "./chat/ChatArchivedBanner";
import {
  buildAgentRuntimeMetaMap,
  buildRoutingRefreshKey,
  collectWorkingAgents,
} from "./chat/chatDerived";
import { ChatTimelineView } from "./chat/ChatTimelineView";
import { ChatTopbar } from "./chat/ChatTopbar";
import { useChatDragAndCopy } from "./chat/useChatDragAndCopy";
import { useChatTimelineScroll } from "./chat/useChatTimelineScroll";
import { Composer, type ComposerHandle } from "./Composer";
import type { HarnessLoginRequest } from "./HarnessLoginModal";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import type { OpenWork } from "./MessageWorkCard";
import { ReadingHandles } from "./ReadingHandles";
import type { BrowsingWorktree } from "./WorktreePopover";
import "./ChatPane.css";
import "./CompanionPanel.css";

interface ChatPaneProps {
  readingWidth: number;
  onReadingWidth: (width: number) => void;
  replyFoldMode?: ReplyFoldMode;
  topic: Topic;
  projects: Project[];
  messages: Message[];
  messagesLoaded: boolean;
  agents: Agent[];
  harnesses?: DetectedHarness[];
  activeAgents: string[];
  activeAgentStates?: Record<string, ActiveAgentState>;
  queue?: TopicQueueSnapshot | null;
  onQueueChange?: (next: TopicQueueSnapshot) => void;
  sceneOpen: boolean;
  openWorkbenchTabCount?: number;
  onOpenFileTab: (fileRef: string) => void;
  onToggleScene: () => void;
  onOpenFilesPanel: (openAttachPicker?: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onRenameTopic: (title: string) => void;
  onTogglePin?: () => Promise<void>;
  onSetLeadAgent: (agentId: string) => Promise<void>;
  onToggleEndless?: (enabled: boolean) => Promise<void>;
  onSaveEndlessGoal?: (goal: string) => Promise<void>;
  onSetAgentEfforts?: (agentEfforts: Record<string, string>) => Promise<void>;
  onSend: (content: string, attachmentIds: string[], delivery?: DeliveryMode) => Promise<void>;
  onResolveDecision: (msgId: string, option: string) => Promise<void>;
  approvalsById?: Map<string, Approval>;
  onResolveApproval?: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  onDismissStatus: () => Promise<void>;
  onUnarchiveTopic?: () => Promise<void>;
  onDeleteTopicPermanently?: () => Promise<void>;
  searchTarget?: string | null;
  focusMessageId?: string | null;
  onFocusMessageHandled?: () => void;
  onSelectTopic?: (topicId: string) => void;
  works?: Work[];
  onOpenWork: OpenWork;
  focusComposerTick?: number;
  worktreeRepos: ProjectWorktrees[];
  worktreesLoading: boolean;
  onRefreshWorktrees: () => void | Promise<void>;
  onBrowseWorktree: (wt: BrowsingWorktree) => void;
  onRemoveWorktrees: (projectId: string, paths: string[]) => Promise<string | null>;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  allTopics?: Topic[];
  onSetTopicTags?: (tags: string[]) => Promise<void>;
  onSpawnSubtopic?: (opts?: { title?: string; sourceMessageId?: string }) => Promise<void>;
  companionSnapshot?: CompanionSnapshot | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}

export function ChatPane({
  readingWidth,
  onReadingWidth,
  replyFoldMode = DEFAULT_REPLY_FOLD_MODE,
  topic,
  projects,
  messages,
  messagesLoaded,
  agents,
  harnesses = [],
  activeAgents,
  activeAgentStates,
  queue = null,
  onQueueChange,
  sceneOpen,
  openWorkbenchTabCount = 0,
  onOpenFileTab,
  onToggleScene,
  onOpenFilesPanel,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onSetPrimaryProject,
  onRenameTopic,
  onTogglePin,
  onSetLeadAgent,
  onToggleEndless,
  onSaveEndlessGoal,
  onSetAgentEfforts,
  onSend,
  onResolveDecision,
  approvalsById,
  onResolveApproval,
  onCancel,
  onDismissStatus,
  onUnarchiveTopic,
  onDeleteTopicPermanently,
  searchTarget,
  focusMessageId,
  onFocusMessageHandled,
  onSelectTopic,
  works = [],
  onOpenWork,
  focusComposerTick,
  worktreeRepos,
  worktreesLoading,
  onRefreshWorktrees,
  onBrowseWorktree,
  onRemoveWorktrees,
  onRequestHarnessLogin,
  allTopics = [],
  onSetTopicTags,
  onSpawnSubtopic,
  companionSnapshot = null,
  onSwitchCompanionMainCat,
  onMigrationStarted,
  onOpenMemberSettings,
}: ChatPaneProps) {
  const { L } = useI18n();
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const [sceneOverlayInset, setSceneOverlayInset] = useState(0);

  const chatColRef = useRef<HTMLElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const topicIdRef = useRef(topic.id);
  topicIdRef.current = topic.id;

  const callbacksRef = useRef({
    onOpenFileTab,
    onSend,
    onResolveDecision,
    onResolveApproval,
    onOpenWork,
    onSelectTopic,
    onRequestHarnessLogin,
  });
  callbacksRef.current = {
    onOpenFileTab,
    onSend,
    onResolveDecision,
    onResolveApproval,
    onOpenWork,
    onSelectTopic,
    onRequestHarnessLogin,
  };

  useEffect(() => {
    if (focusComposerTick) composerRef.current?.focus();
  }, [focusComposerTick]);

  // Measure narrow-layout overlay overlap from DOM geometry so the topbar stays reachable.
  useEffect(() => {
    const col = chatColRef.current;
    const parent = col?.parentElement;
    if (!col || !parent) return;
    const sceneEl = parent.querySelector<HTMLElement>(":scope > .scene-col");
    let raf = 0;
    const measure = () => {
      raf = 0;
      const colRect = col.getBoundingClientRect();
      let inset = 0;
      if (sceneEl && !sceneEl.classList.contains("is-expanded")) {
        const sceneRect = sceneEl.getBoundingClientRect();
        const overlap = Math.round(colRect.right - sceneRect.left);
        if (sceneRect.width > 0 && overlap > 0) {
          inset = Math.min(overlap, Math.max(0, Math.round(colRect.width) - 240));
        }
      }
      setSceneOverlayInset((prev) => (prev === inset ? prev : inset));
    };
    const schedule = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(measure);
    };
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(schedule) : null;
    ro?.observe(col);
    ro?.observe(parent);
    if (sceneEl) ro?.observe(sceneEl);
    window.addEventListener("resize", schedule);
    measure();
    return () => {
      window.removeEventListener("resize", schedule);
      if (raf) window.cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [sceneOpen, topic.id]);

  const scroll = useChatTimelineScroll({
    topicId: topic.id,
    topicIdRef,
    messages,
    messagesLoaded,
    focusMessageId,
    onFocusMessageHandled,
  });

  const dragCopy = useChatDragAndCopy({
    topicId: topic.id,
    topicIdRef,
    composerRef,
  });

  const handleOpenFile = useCallback((ref: string) => {
    callbacksRef.current.onOpenFileTab(ref);
  }, []);

  const handleSendWithScroll = useCallback(
    async (content: string, attachmentIds: string[], delivery?: DeliveryMode) => {
      scroll.pinBottomForSend();
      await callbacksRef.current.onSend(content, attachmentIds, delivery);
    },
    [scroll.pinBottomForSend],
  );

  const handleSendFromVisual = useCallback(
    (text: string) => {
      void handleSendWithScroll(text, []);
    },
    [handleSendWithScroll],
  );

  const handleResolveDecisionStable = useCallback((msgId: string, option: string) => {
    return callbacksRef.current.onResolveDecision(msgId, option);
  }, []);

  const handleResolveApprovalStable = useCallback(
    (
      approvalId: string,
      body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
    ) => {
      return callbacksRef.current.onResolveApproval?.(approvalId, body) ?? Promise.resolve();
    },
    [],
  );

  const handleOpenWorkStable = useCallback<OpenWork>((...args) => {
    callbacksRef.current.onOpenWork(...args);
  }, []);

  const handleSelectTopicStable = useCallback((tid: string) => {
    callbacksRef.current.onSelectTopic?.(tid);
  }, []);

  const handleRequestHarnessLoginStable = useCallback((req: HarnessLoginRequest) => {
    callbacksRef.current.onRequestHarnessLogin?.(req);
  }, []);

  const entryReadStateRef = useRef<{
    topicId: string;
    hadUnread: boolean;
    lastReadSeq: number;
  }>({
    topicId: topic.id,
    hadUnread: (topic.unreadCount ?? 0) > 0,
    lastReadSeq: topic.lastReadSeq ?? 0,
  });
  if (entryReadStateRef.current.topicId !== topic.id) {
    entryReadStateRef.current = {
      topicId: topic.id,
      hadUnread: (topic.unreadCount ?? 0) > 0,
      lastReadSeq: topic.lastReadSeq ?? 0,
    };
  }

  const isCompanionTopic = Boolean(
    companionSnapshot && companionSnapshot.config.topicId === topic.id,
  );
  const companionMainAgent = useMemo(
    () =>
      isCompanionTopic
        ? agents.find((a) => a.id === companionSnapshot?.config.mainAgentId) ??
          agents.find((a) => a.id === topic.leadAgentId) ??
          agents[0] ??
          null
        : null,
    [isCompanionTopic, agents, companionSnapshot?.config.mainAgentId, topic.leadAgentId],
  );

  const topicImages = useMemo(() => collectTopicImages(messages, topic.id), [messages, topic.id]);
  const resolvedLightbox = useMemo(
    () => (lightboxImg ? resolveLightboxGallery(lightboxImg, topicImages) : null),
    [lightboxImg, topicImages],
  );

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentRuntimeMetaById = useMemo(
    () => buildAgentRuntimeMetaMap(agents, harnesses, topic.agentEfforts),
    [agents, harnesses, topic.agentEfforts],
  );
  const worksById = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const messageById = useMemo(
    () => new Map(scroll.orderedMessages.map((m) => [m.id, m])),
    [scroll.orderedMessages],
  );

  const workingAgents = useMemo(
    () => collectWorkingAgents(activeAgents, scroll.orderedMessages, agentMap),
    [activeAgents, scroll.orderedMessages, agentMap],
  );

  const lastStreamingPublicMsg = useMemo(() => {
    for (let i = scroll.orderedMessages.length - 1; i >= 0; i -= 1) {
      const m = scroll.orderedMessages[i];
      if (m.status === "streaming" && m.channel !== "dm") return m;
    }
    return null;
  }, [scroll.orderedMessages]);

  const endlessRetrying = Boolean(
    topic.endlessMode &&
      lastStreamingPublicMsg?.toolEvents?.some(
        (ev) => ev.type === "tool_use" && ev.status === "pending" && ev.toolName === "自动重试",
      ),
  );

  const topicRelations = useMemo(
    () => computeTopicRelations(topic, allTopics),
    [topic, allTopics],
  );
  const parentRelation = useMemo(
    () => topicRelations.find((r) => r.role === "parent") ?? null,
    [topicRelations],
  );
  const spawnedByMessage = useMemo(() => {
    const map = new Map<string, Topic[]>();
    for (const t of allTopics) {
      if (t.archived) continue;
      if (t.sourceTopicId === topic.id && t.sourceMessageId) {
        const arr = map.get(t.sourceMessageId);
        if (arr) arr.push(t);
        else map.set(t.sourceMessageId, [t]);
      }
    }
    return map;
  }, [allTopics, topic.id]);

  const handleSpawnFromMessage = useCallback(
    (msg: Message) => {
      if (!onSpawnSubtopic) return;
      const snippet = msg.content
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[#>*`[\]()]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 16);
      const title = snippet ? snippet : `${topic.title.slice(0, 10)} · ${L("子话题", "Subtopic")}`;
      void onSpawnSubtopic({ title, sourceMessageId: msg.id });
    },
    [onSpawnSubtopic, topic.title, L],
  );

  const humanIndex = lastHumanIndex(scroll.timelineItems);
  const searchId =
    searchTarget && searchTarget === focusMessageId
      ? scroll.redirects.get(searchTarget) ?? searchTarget
      : null;
  const chatRightInset = sceneOpen ? sceneOverlayInset : 0;

  return (
    <section
      ref={chatColRef}
      className="chat-col"
      style={
        chatRightInset > 0
          ? ({ "--scene-overlay-inset": `${chatRightInset}px` } as CSSProperties)
          : undefined
      }
      data-file-drop-target="chat"
      {...dragCopy.dragHandlers}
    >
      <ChatTopbar
        topic={topic}
        projects={projects}
        agents={agents}
        harnesses={harnesses}
        workingAgents={workingAgents}
        endlessRetrying={endlessRetrying}
        isCompanionTopic={isCompanionTopic}
        companionSnapshot={companionSnapshot}
        companionMainAgent={companionMainAgent}
        onSwitchCompanionMainCat={onSwitchCompanionMainCat}
        sceneOpen={sceneOpen}
        chatRightInset={chatRightInset}
        openWorkbenchTabCount={openWorkbenchTabCount}
        onToggleScene={onToggleScene}
        onOpenFilesPanel={onOpenFilesPanel}
        onAttachRefProject={onAttachRefProject}
        onAttachRefPath={onAttachRefPath}
        onRemoveProject={onRemoveProject}
        onSetPrimaryProject={onSetPrimaryProject}
        onRenameTopic={onRenameTopic}
        onTogglePin={onTogglePin}
        onSetLeadAgent={onSetLeadAgent}
        onToggleEndless={onToggleEndless}
        onSaveEndlessGoal={onSaveEndlessGoal}
        onDismissStatus={onDismissStatus}
        allTopics={allTopics}
        topicRelations={topicRelations}
        parentRelation={parentRelation}
        onSetTopicTags={onSetTopicTags}
        onSpawnSubtopic={onSpawnSubtopic}
        onSelectTopic={onSelectTopic}
        worktreeRepos={worktreeRepos}
        worktreesLoading={worktreesLoading}
        onRefreshWorktrees={onRefreshWorktrees}
        onBrowseWorktree={onBrowseWorktree}
        onQuoteFile={dragCopy.handleQuoteFile}
        onRemoveWorktrees={onRemoveWorktrees}
        onJumpStreaming={
          lastStreamingPublicMsg
            ? () => scroll.handleJumpToMessage(lastStreamingPublicMsg.id)
            : undefined
        }
      />

      <ChatArchivedBanner
        topicId={topic.id}
        archived={Boolean(topic.archived)}
        onUnarchiveTopic={onUnarchiveTopic}
        onDeleteTopicPermanently={onDeleteTopicPermanently}
      />

      <ChatTimelineView
        topic={topic}
        messagesCount={messages.length}
        messagesLoaded={messagesLoaded}
        agents={agents}
        agentMap={agentMap}
        agentRuntimeMetaById={agentRuntimeMetaById}
        harnesses={harnesses}
        activeAgentStates={activeAgentStates}
        works={works}
        worksById={worksById}
        messageById={messageById}
        approvalsById={approvalsById}
        spawnedByMessage={spawnedByMessage}
        isCompanionTopic={isCompanionTopic}
        replyFoldMode={replyFoldMode}
        searchId={searchId}
        humanIndex={humanIndex}
        entryReadState={entryReadStateRef.current}
        timelineItems={scroll.timelineItems}
        visibleItems={scroll.visibleItems}
        visibleStartIndex={scroll.visibleStartIndex}
        hiddenCount={scroll.hiddenCount}
        highlightedMsgId={scroll.highlightedMsgId}
        copiedMsgId={dragCopy.copiedMsgId}
        showJumpToBottom={scroll.showJumpToBottom}
        hasUnreadBelow={scroll.hasUnreadBelow}
        timelineRef={scroll.timelineRef}
        timelineInnerRef={scroll.timelineInnerRef}
        historyGateRef={scroll.historyGateRef}
        onTimelineScroll={scroll.handleTimelineScroll}
        onUserScrollIntent={scroll.handleUserScrollIntent}
        onLoadEarlier={scroll.handleLoadEarlier}
        onJumpToBottom={scroll.handleJumpToBottom}
        onReleaseBottomPin={scroll.releaseBottomPin}
        onOpenFile={handleOpenFile}
        onFillComposer={dragCopy.handleFillComposer}
        onSendFromVisual={handleSendFromVisual}
        onCopyContent={dragCopy.handleCopyContent}
        onCopyUserMessage={dragCopy.handleCopyUserMessage}
        onReuseUserMessage={dragCopy.handleReuseUserMessage}
        onJumpToMessage={scroll.handleJumpToMessage}
        onResolveDecision={handleResolveDecisionStable}
        onResolveApproval={onResolveApproval ? handleResolveApprovalStable : undefined}
        onOpenWork={handleOpenWorkStable}
        onOpenLightbox={setLightboxImg}
        onRequestHarnessLogin={onRequestHarnessLogin ? handleRequestHarnessLoginStable : undefined}
        onSpawnFromMessage={onSpawnSubtopic ? handleSpawnFromMessage : undefined}
        onSelectTopic={onSelectTopic ? handleSelectTopicStable : undefined}
        onMigrationStarted={onMigrationStarted}
        onOpenMemberSettings={onOpenMemberSettings}
      />

      <div className="composer-stage">
        <ReadingHandles
          hidden={chatRightInset > 0}
          timeline={scroll.timelineRef}
          preference={readingWidth}
          onCommit={onReadingWidth}
        />
        <Composer
          ref={composerRef}
          variant="chat"
          draftKey={topic.id}
          topicId={topic.id}
          leadAgentId={topic.leadAgentId}
          preferredAgentIds={topic.preferredAgentIds}
          participantAgentIds={topic.participantAgentIds}
          messages={messages}
          routingRefreshKey={buildRoutingRefreshKey(topic, activeAgents, messages, agents)}
          hasProjects={topic.projects.length > 0}
          agents={agents}
          works={works}
          harnesses={harnesses}
          agentEfforts={topic.agentEfforts ?? {}}
          onChangeAgentEfforts={onSetAgentEfforts}
          activeAgents={activeAgents}
          endlessMode={Boolean(topic.endlessMode && topic.status === "working")}
          queue={queue}
          onQueueChange={onQueueChange}
          onSend={handleSendWithScroll}
          onCancel={onCancel}
          notice={dragCopy.dropNotice}
          onClearNotice={() => dragCopy.setDropNotice("")}
        />
      </div>

      {dragCopy.dragMode !== "none" && (
        <div className="drop-overlay">
          <div className="drop-overlay-card">
            <Upload size={22} />
            <span>
              {dragCopy.dragMode === "ref" || supportsDesktopFileDrop()
                ? L("松手插入引用到输入框", "Drop to insert reference into composer")
                : L("松手添加图片或文件到消息", "Drop to attach images or files")}
            </span>
          </div>
        </div>
      )}

      {lightboxImg && resolvedLightbox && (
        <ImageLightbox
          src={lightboxImg.src}
          alt={lightboxImg.alt}
          fileRef={lightboxImg.fileRef}
          items={resolvedLightbox.items}
          initialIndex={resolvedLightbox.initialIndex}
          onOpenFile={handleOpenFile}
          onClose={() => setLightboxImg(null)}
        />
      )}
    </section>
  );
}
