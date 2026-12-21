import { Upload } from "lucide-react";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type RefObject,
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
import { computeTopicRelations } from "../lib/topicTree";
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
import type { BrowsingWorktree, RemoveWorktrees } from "./WorktreePopover";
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
  hasMoreMessages?: boolean;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => void;
  onEnsureAllMessagesLoaded?: () => void;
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
  onDeleteProject?: (project: Project) => Promise<void>;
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
  onRemoveWorktrees: RemoveWorktrees;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  allTopics?: Topic[];
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
  companionSnapshot?: CompanionSnapshot | null;
  onSwitchCompanionMainCat?: (agentId: string) => Promise<void>;
  onMigrationStarted?: (topic: Topic) => void;
  onOpenMemberSettings?: (tab?: "members" | "cli") => void;
}

function useSceneOverlayInset(
  chatColRef: RefObject<HTMLElement | null>,
  sceneOpen: boolean,
  topicId: string,
): number {
  const [sceneOverlayInset, setSceneOverlayInset] = useState(0);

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
  }, [chatColRef, sceneOpen, topicId]);

  return sceneOpen ? sceneOverlayInset : 0;
}

function useChatStableCallbacks(
  props: ChatPaneProps,
  pinBottomForSend: () => void,
) {
  const callbacksRef = useRef({
    onOpenFileTab: props.onOpenFileTab,
    onSend: props.onSend,
    onResolveDecision: props.onResolveDecision,
    onResolveApproval: props.onResolveApproval,
    onOpenWork: props.onOpenWork,
    onSelectTopic: props.onSelectTopic,
    onRequestHarnessLogin: props.onRequestHarnessLogin,
  });
  callbacksRef.current = {
    onOpenFileTab: props.onOpenFileTab,
    onSend: props.onSend,
    onResolveDecision: props.onResolveDecision,
    onResolveApproval: props.onResolveApproval,
    onOpenWork: props.onOpenWork,
    onSelectTopic: props.onSelectTopic,
    onRequestHarnessLogin: props.onRequestHarnessLogin,
  };

  const handleOpenFile = useCallback((ref: string) => {
    callbacksRef.current.onOpenFileTab(ref);
  }, []);

  const handleSendWithScroll = useCallback(
    async (content: string, attachmentIds: string[], delivery?: DeliveryMode) => {
      pinBottomForSend();
      await callbacksRef.current.onSend(content, attachmentIds, delivery);
    },
    [pinBottomForSend],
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

  return {
    handleOpenFile,
    handleSendWithScroll,
    handleSendFromVisual,
    handleResolveDecisionStable,
    handleResolveApprovalStable,
    handleOpenWorkStable,
    handleSelectTopicStable,
    handleRequestHarnessLoginStable,
  };
}

function buildSpawnedByMessageMap(allTopics: Topic[], topicId: string): Map<string, Topic[]> {
  const map = new Map<string, Topic[]>();
  for (const t of allTopics) {
    if (t.archived) continue;
    if (t.sourceTopicId === topicId && t.sourceMessageId) {
      const arr = map.get(t.sourceMessageId);
      if (arr) arr.push(t);
      else map.set(t.sourceMessageId, [t]);
    }
  }
  return map;
}

function findLastStreamingPublicMessage(orderedMessages: Message[]): Message | null {
  for (let i = orderedMessages.length - 1; i >= 0; i -= 1) {
    const m = orderedMessages[i];
    if (m.status === "streaming" && m.channel !== "dm") return m;
  }
  return null;
}

function useChatPaneDerived({
  topic,
  messages,
  orderedMessages,
  agents,
  harnesses,
  activeAgents,
  works,
  allTopics,
  companionSnapshot,
  onSpawnSubtopic,
}: {
  topic: Topic;
  messages: Message[];
  orderedMessages: Message[];
  agents: Agent[];
  harnesses: DetectedHarness[];
  activeAgents: string[];
  works: Work[];
  allTopics: Topic[];
  companionSnapshot: CompanionSnapshot | null;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
}) {
  const { L } = useI18n();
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
  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const agentRuntimeMetaById = useMemo(
    () => buildAgentRuntimeMetaMap(agents, harnesses, topic.agentEfforts),
    [agents, harnesses, topic.agentEfforts],
  );
  const worksById = useMemo(() => new Map(works.map((w) => [w.id, w])), [works]);
  const messageById = useMemo(
    () => new Map(orderedMessages.map((m) => [m.id, m])),
    [orderedMessages],
  );
  const workingAgents = useMemo(
    () => collectWorkingAgents(activeAgents, orderedMessages, agentMap),
    [activeAgents, orderedMessages, agentMap],
  );
  const lastStreamingPublicMsg = useMemo(
    () => findLastStreamingPublicMessage(orderedMessages),
    [orderedMessages],
  );
  const endlessRetrying = Boolean(
    topic.endlessMode &&
      lastStreamingPublicMsg?.toolEvents?.some(
        (ev) => ev.type === "tool_use" && ev.status === "pending" && ev.toolName === "自动重试",
      ),
  );
  const topicRelations = useMemo(() => computeTopicRelations(topic, allTopics), [topic, allTopics]);
  const parentRelation = useMemo(
    () => topicRelations.find((r) => r.role === "parent") ?? null,
    [topicRelations],
  );
  const spawnedByMessage = useMemo(
    () => buildSpawnedByMessageMap(allTopics, topic.id),
    [allTopics, topic.id],
  );
  const handleSpawnFromMessage = useCallback(
    (msg: Message) => {
      if (!onSpawnSubtopic) return;
      const snippet = msg.content
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/[#>*`[\]()]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 16);
      void onSpawnSubtopic({ title: snippet || L("新子话题", "New subtopic"), sourceMessageId: msg.id });
    },
    [onSpawnSubtopic, topic.title, L],
  );

  return {
    isCompanionTopic, companionMainAgent, topicImages, agentMap, agentRuntimeMetaById,
    worksById, messageById, workingAgents, lastStreamingPublicMsg, endlessRetrying,
    topicRelations, parentRelation, spawnedByMessage, handleSpawnFromMessage,
  };
}

function ChatComposerAndOverlays({
  props,
  composerRef,
  timelineRef,
  chatRightInset,
  harnesses,
  works,
  dragCopy,
  lightboxImg,
  resolvedLightbox,
  onSendWithScroll,
  onOpenFile,
  onCloseLightbox,
}: {
  props: ChatPaneProps;
  composerRef: RefObject<ComposerHandle | null>;
  timelineRef: RefObject<HTMLDivElement | null>;
  chatRightInset: number;
  harnesses: DetectedHarness[];
  works: Work[];
  dragCopy: ReturnType<typeof useChatDragAndCopy>;
  lightboxImg: LightboxOpenRequest | null;
  resolvedLightbox: ReturnType<typeof resolveLightboxGallery> | null;
  onSendWithScroll: (content: string, attachmentIds: string[], delivery?: DeliveryMode) => Promise<void>;
  onOpenFile: (ref: string) => void;
  onCloseLightbox: () => void;
}) {
  const { L } = useI18n();
  const { topic, messages, agents, activeAgents } = props;
  return (
    <>
      <div className="composer-stage">
        <ReadingHandles
          hidden={chatRightInset > 0}
          timeline={timelineRef}
          preference={props.readingWidth}
          onCommit={props.onReadingWidth}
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
          onChangeAgentEfforts={props.onSetAgentEfforts}
          activeAgents={activeAgents}
          endlessMode={Boolean(topic.endlessMode && topic.status === "working")}
          queue={props.queue ?? null}
          onQueueChange={props.onQueueChange}
          onSend={onSendWithScroll}
          onCancel={props.onCancel}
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
          onOpenFile={onOpenFile}
          onClose={onCloseLightbox}
        />
      )}
    </>
  );
}

interface ChatPaneSectionProps {
  props: ChatPaneProps;
  derived: ReturnType<typeof useChatPaneDerived>;
  scroll: ReturnType<typeof useChatTimelineScroll>;
  dragCopy: ReturnType<typeof useChatDragAndCopy>;
  cbs: ReturnType<typeof useChatStableCallbacks>;
  harnesses: DetectedHarness[];
  works: Work[];
  chatRightInset: number;
  entryReadState: { hadUnread: boolean; lastReadSeq: number };
  humanIndex: number;
  searchId: string | null;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
}

function ChatPaneTopbarSlot({
  props,
  derived,
  scroll,
  dragCopy,
  harnesses,
  chatRightInset,
}: Pick<ChatPaneSectionProps, "props" | "derived" | "scroll" | "dragCopy" | "harnesses" | "chatRightInset">) {
  const { topic, projects, agents, sceneOpen } = props;
  return (
    <>
      <ChatTopbar
        topic={topic}
        projects={projects}
        agents={agents}
        harnesses={harnesses}
        workingAgents={derived.workingAgents}
        endlessRetrying={derived.endlessRetrying}
        isCompanionTopic={derived.isCompanionTopic}
        companionSnapshot={props.companionSnapshot ?? null}
        companionMainAgent={derived.companionMainAgent}
        onSwitchCompanionMainCat={props.onSwitchCompanionMainCat}
        onOpenMemberSettings={props.onOpenMemberSettings}
        sceneOpen={sceneOpen}
        chatRightInset={chatRightInset}
        openWorkbenchTabCount={props.openWorkbenchTabCount ?? 0}
        onToggleScene={props.onToggleScene}
        onOpenFilesPanel={props.onOpenFilesPanel}
        onAttachRefProject={props.onAttachRefProject}
        onAttachRefPath={props.onAttachRefPath}
        onRemoveProject={props.onRemoveProject}
        onDeleteProject={props.onDeleteProject}
        onSetPrimaryProject={props.onSetPrimaryProject}
        onRenameTopic={props.onRenameTopic}
        onTogglePin={props.onTogglePin}
        onSetLeadAgent={props.onSetLeadAgent}
        onToggleEndless={props.onToggleEndless}
        onSaveEndlessGoal={props.onSaveEndlessGoal}
        onDismissStatus={props.onDismissStatus}
        topicRelations={derived.topicRelations}
        parentRelation={derived.parentRelation}
        onSpawnSubtopic={props.onSpawnSubtopic}
        onDetachTopic={props.onDetachTopic}
        onSelectTopic={props.onSelectTopic}
        worktreeRepos={props.worktreeRepos}
        worktreesLoading={props.worktreesLoading}
        onRefreshWorktrees={props.onRefreshWorktrees}
        onBrowseWorktree={props.onBrowseWorktree}
        onQuoteFile={dragCopy.handleQuoteFile}
        onRemoveWorktrees={props.onRemoveWorktrees}
        onJumpStreaming={
          derived.lastStreamingPublicMsg
            ? () => scroll.handleJumpToMessage(derived.lastStreamingPublicMsg!.id)
            : undefined
        }
      />
      <ChatArchivedBanner
        topicId={topic.id}
        archived={Boolean(topic.archived)}
        onUnarchiveTopic={props.onUnarchiveTopic}
        onDeleteTopicPermanently={props.onDeleteTopicPermanently}
      />
    </>
  );
}

function ChatPaneTimelineSlot({
  props,
  derived,
  scroll,
  dragCopy,
  cbs,
  harnesses,
  works,
  entryReadState,
  humanIndex,
  searchId,
  onOpenLightbox,
}: Omit<ChatPaneSectionProps, "chatRightInset">) {
  const { topic, messages, messagesLoaded, agents } = props;
  return (
    <ChatTimelineView
      topic={topic}
      messagesCount={messages.length}
      messagesLoaded={messagesLoaded}
      agents={agents}
      agentMap={derived.agentMap}
      agentRuntimeMetaById={derived.agentRuntimeMetaById}
      harnesses={harnesses}
      activeAgentStates={props.activeAgentStates}
      works={works}
      worksById={derived.worksById}
      messageById={derived.messageById}
      approvalsById={props.approvalsById}
      spawnedByMessage={derived.spawnedByMessage}
      isCompanionTopic={derived.isCompanionTopic}
      replyFoldMode={props.replyFoldMode ?? DEFAULT_REPLY_FOLD_MODE}
      searchId={searchId}
      humanIndex={humanIndex}
      entryReadState={entryReadState}
      timelineItems={scroll.timelineItems}
      visibleItems={scroll.visibleItems}
      visibleStartIndex={scroll.visibleStartIndex}
      hiddenCount={scroll.hiddenCount}
      hasMoreOnServer={props.hasMoreMessages}
      loadingOlderMessages={props.loadingOlderMessages}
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
      onOpenFile={cbs.handleOpenFile}
      onFillComposer={dragCopy.handleFillComposer}
      onSendFromVisual={cbs.handleSendFromVisual}
      onCopyContent={dragCopy.handleCopyContent}
      onCopyUserMessage={dragCopy.handleCopyUserMessage}
      onReuseUserMessage={dragCopy.handleReuseUserMessage}
      onJumpToMessage={scroll.handleJumpToMessage}
      onResolveDecision={cbs.handleResolveDecisionStable}
      onResolveApproval={props.onResolveApproval ? cbs.handleResolveApprovalStable : undefined}
      onOpenWork={cbs.handleOpenWorkStable}
      onOpenLightbox={onOpenLightbox}
      onRequestHarnessLogin={
        props.onRequestHarnessLogin ? cbs.handleRequestHarnessLoginStable : undefined
      }
      onSpawnFromMessage={props.onSpawnSubtopic ? derived.handleSpawnFromMessage : undefined}
      onSelectTopic={props.onSelectTopic ? cbs.handleSelectTopicStable : undefined}
      onMigrationStarted={props.onMigrationStarted}
      onOpenMemberSettings={props.onOpenMemberSettings}
    />
  );
}

function useTopicEntryReadState(topic: Topic) {
  const entryReadStateRef = useRef<{ topicId: string; hadUnread: boolean; lastReadSeq: number }>({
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
  return entryReadStateRef.current;
}

export function ChatPane(props: ChatPaneProps) {
  const {
    topic, messages, messagesLoaded, agents, harnesses = [], activeAgents,
    sceneOpen, works = [], allTopics = [], companionSnapshot = null,
  } = props;
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const chatColRef = useRef<HTMLElement>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const topicIdRef = useRef(topic.id);
  topicIdRef.current = topic.id;

  useEffect(() => {
    if (props.focusComposerTick) composerRef.current?.focus();
  }, [props.focusComposerTick]);

  const chatRightInset = useSceneOverlayInset(chatColRef, sceneOpen, topic.id);
  const scroll = useChatTimelineScroll({
    topicId: topic.id, topicIdRef, messages, messagesLoaded,
    hasMoreOnServer: props.hasMoreMessages,
    loadingOlderMessages: props.loadingOlderMessages,
    onLoadOlderMessages: props.onLoadOlderMessages,
    onEnsureAllMessagesLoaded: props.onEnsureAllMessagesLoaded,
    focusMessageId: props.focusMessageId, onFocusMessageHandled: props.onFocusMessageHandled,
  });
  const dragCopy = useChatDragAndCopy({ topicId: topic.id, topicIdRef, composerRef });
  const cbs = useChatStableCallbacks(props, scroll.pinBottomForSend);
  const entryReadState = useTopicEntryReadState(topic);
  const derived = useChatPaneDerived({
    topic, messages, orderedMessages: scroll.orderedMessages, agents, harnesses,
    activeAgents, works, allTopics, companionSnapshot, onSpawnSubtopic: props.onSpawnSubtopic,
  });
  const resolvedLightbox = useMemo(
    () => (lightboxImg ? resolveLightboxGallery(lightboxImg, derived.topicImages) : null),
    [lightboxImg, derived.topicImages],
  );
  const humanIndex = lastHumanIndex(scroll.timelineItems);
  const searchId =
    props.searchTarget && props.searchTarget === props.focusMessageId
      ? scroll.redirects.get(props.searchTarget) ?? props.searchTarget
      : null;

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
      <ChatPaneTopbarSlot
        props={props}
        derived={derived}
        scroll={scroll}
        dragCopy={dragCopy}
        harnesses={harnesses}
        chatRightInset={chatRightInset}
      />
      <ChatPaneTimelineSlot
        props={props}
        derived={derived}
        scroll={scroll}
        dragCopy={dragCopy}
        cbs={cbs}
        harnesses={harnesses}
        works={works}
        entryReadState={entryReadState}
        humanIndex={humanIndex}
        searchId={searchId}
        onOpenLightbox={setLightboxImg}
      />
      <ChatComposerAndOverlays
        props={props}
        composerRef={composerRef}
        timelineRef={scroll.timelineRef}
        chatRightInset={chatRightInset}
        harnesses={harnesses}
        works={works}
        dragCopy={dragCopy}
        lightboxImg={lightboxImg}
        resolvedLightbox={resolvedLightbox}
        onSendWithScroll={cbs.handleSendWithScroll}
        onOpenFile={cbs.handleOpenFile}
        onCloseLightbox={() => setLightboxImg(null)}
      />
    </section>
  );
}
