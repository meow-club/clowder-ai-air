import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type TopicFilePreview } from "../../lib/api";
import { I18nContext } from "../../lib/i18n";
import { parseFileRefRange } from "../../lib/mobileSheet";
import { relayClient } from "../../lib/relayClient";
import { resolveAgentRuntimeDisplay } from "../../lib/topicEffort";
import { collectTopicImages, resolveLightboxGallery, type LightboxOpenRequest } from "../../lib/topicImages";
import { UIStyleContext } from "../../lib/uiStyle";
import { resolveFormattedAgentRuntime } from "../../ui/AgentAvatar";
import { groupMobileTimelineItems, type AgentRuntimeBadgeMeta } from "./MobileMessageItem";
import { ImageLightbox } from "../markdown/FilePreviewModal";
import { MobileDevicesSheet } from "./MobileDevicesSheet";
import { MobileFilePreviewSheet } from "./MobileFilePreviewSheet";
import { MobileHeader } from "./MobileHeader";
import { MobileInboxSheet } from "./MobileInboxSheet";
import { MobileTimelineView } from "./MobileTimelineView";
import { MobileNewTopicSheet, MobileTopicSettingsSheet } from "./MobileTopicSettingsSheet";
import { MobileTopicsSheet } from "./MobileTopicsSheet";
import {
  topicStatusClass,
  type MobileRelayAppProps,
  type MobileSheet,
} from "./mobileTypes";
import { useMobileHostSync } from "./useMobileHostSync";
import { useMobileTimelineScroll } from "./useMobileTimelineScroll";
import { useMobileTopicSession } from "./useMobileTopicSession";
import "./MobileRelayApp.css";

interface FilePreviewState {
  ref: string;
  data: TopicFilePreview | null;
  loading: boolean;
  error: string;
}

const EMPTY_FILE_PREVIEW: FilePreviewState = {
  ref: "",
  data: null,
  loading: false,
  error: "",
};

function buildAgentRuntimeMetaMap(
  agents: import("../../lib/api").Agent[],
  harnesses: import("../../lib/api").DetectedHarness[],
  agentEfforts: Record<string, string> | undefined,
): Map<string, AgentRuntimeBadgeMeta> {
  const map = new Map<string, AgentRuntimeBadgeMeta>();
  for (const a of agents) {
    const ov = agentEfforts?.[a.id];
    const display = resolveAgentRuntimeDisplay(a, harnesses, ov);
    const formatted = resolveFormattedAgentRuntime(a, harnesses, ov);
    map.set(a.id, {
      line: formatted.fullText,
      modelBadge: display.modelShortLabel,
      effortBadge: display.effortLabel,
      effortTier: display.effortTier,
      effortOverridden: display.effortSource === "topic",
    });
  }
  return map;
}

function useMobileFilePreview(
  activeTopicId: string | undefined,
  L: (zh: string, en: string) => string,
  setSheet: (s: MobileSheet) => void,
) {
  const [filePreview, setFilePreview] = useState<FilePreviewState>(EMPTY_FILE_PREVIEW);
  const handleOpenFilePreview = useCallback(
    (rawRef: string) => {
      if (!activeTopicId) return;
      const parsed = parseFileRefRange(rawRef);
      setFilePreview({ ref: rawRef, data: null, loading: true, error: "" });
      setSheet("filePreview");
      void api
        .getTopicFile(activeTopicId, parsed.path, {
          start: parsed.startLine,
          end: parsed.endLine,
        })
        .then((data) => {
          setFilePreview((prev) => ({ ...prev, data, loading: false }));
        })
        .catch((e) => {
          setFilePreview((prev) => ({
            ...prev,
            error: e instanceof Error ? e.message : L("读取文件失败", "Failed to load file"),
            loading: false,
          }));
        });
    },
    [activeTopicId, L, setSheet],
  );
  return { filePreview, handleOpenFilePreview };
}

interface MobileRelayOverlaysProps {
  sheet: MobileSheet;
  initialPairError?: string;
  host: ReturnType<typeof useMobileHostSync>;
  session: ReturnType<typeof useMobileTopicSession>;
  leadAgent: import("../../lib/api").Agent | undefined;
  filePreview: FilePreviewState;
  lightboxImg: LightboxOpenRequest | null;
  resolvedLightbox: ReturnType<typeof resolveLightboxGallery> | null;
  toastMsg: string;
  L: (zh: string, en: string) => string;
  closeSheet: () => void;
  setSheet: (s: MobileSheet) => void;
  setLightboxImg: (req: LightboxOpenRequest | null) => void;
  handleOpenFilePreview: (ref: string) => void;
  showToast: (msg: string) => void;
}

function MobileRelayTopicSheets({
  sheet,
  host,
  session,
  leadAgent,
  L,
  closeSheet,
  setSheet,
  showToast,
}: Pick<
  MobileRelayOverlaysProps,
  "sheet" | "host" | "session" | "leadAgent" | "L" | "closeSheet" | "setSheet" | "showToast"
>) {
  return (
    <>
      {sheet === "friends" && (
        <Suspense fallback={null}>
          <MobileFriendsSheet key={host.activeHostId} agents={host.agents} onClose={closeSheet}
            onOpenTopic={(topic) => {
              host.setTopics(prev => [topic, ...prev.filter(t => t.id !== topic.id)]);
              session.selectTopic(topic.id);
            }} />
        </Suspense>
      )}
      <MobileTopicsSheet
        onOpenFriends={() => setSheet("friends")}
        open={sheet === "topics"} hosts={host.snap.hosts} activeHost={host.activeHost}
        activeTopic={session.activeTopic} topics={host.topics} agentById={host.agentById}
        pendingByHost={host.pendingByHost} L={L} onClose={closeSheet}
        onSelectTopic={(tid) => session.selectTopic(tid)}
        onOpenNewTopic={() => setSheet("newTopic")} onOpenDevices={() => setSheet("devices")}
      />
      <MobileNewTopicSheet
        open={sheet === "newTopic"} activeHost={host.activeHost} activeTopic={session.activeTopic}
        projects={host.projects} L={L} onClose={closeSheet} setTopics={host.setTopics}
        onTopicCreated={(tid) => {
          session.selectTopic(tid);
          session.markTopicCreatedOpen(tid);
        }}
        showToast={showToast}
      />
      <MobileTopicSettingsSheet
        open={sheet === "topicSettings"} activeTopic={session.activeTopic} topics={host.topics}
        leadAgent={leadAgent} readyAgents={host.readyAgents} harnesses={host.harnesses} L={L}
        onClose={closeSheet} setTopics={host.setTopics}
        onArchivedFallback={(nextTopicId) => {
          if (nextTopicId) session.selectTopic(nextTopicId);
          else session.setActiveTopicId("");
        }}
        showToast={showToast}
      />
    </>
  );
}

function MobileRelayOverlays(props: MobileRelayOverlaysProps) {
  const {
    sheet, initialPairError, host, session, leadAgent, filePreview, lightboxImg,
    resolvedLightbox, toastMsg, L, closeSheet, setSheet, setLightboxImg,
    handleOpenFilePreview, showToast,
  } = props;
  return (
    <>
      <MobileRelayTopicSheets
        sheet={sheet} host={host} session={session} leadAgent={leadAgent}
        L={L} closeSheet={closeSheet} setSheet={setSheet} showToast={showToast}
      />
      <MobileFilePreviewSheet
        open={sheet === "filePreview"} filePreviewRef={filePreview.ref}
        filePreviewData={filePreview.data} filePreviewLoading={filePreview.loading}
        filePreviewError={filePreview.error} L={L} onClose={closeSheet}
        onOpenLightbox={setLightboxImg} showToast={showToast}
      />
      <MobileInboxSheet
        open={sheet === "inbox"} hosts={host.snap.hosts} activeHost={host.activeHost}
        agents={host.agents} pendingByHost={host.pendingByHost}
        handledApprovals={host.handledApprovals} L={L} onClose={closeSheet}
        onSelectTopic={session.selectTopic} setTopicApprovals={session.setTopicApprovals}
        refreshAllHostsInbox={host.refreshAllHostsInbox} showToast={showToast}
      />
      <MobileDevicesSheet
        open={sheet === "devices"} initialPairError={initialPairError} hosts={host.snap.hosts}
        activeHost={host.activeHost} themeChoice={host.themeChoice}
        onChangeTheme={host.setThemeChoice} L={L} onClose={closeSheet} showToast={showToast}
      />
      {lightboxImg && resolvedLightbox && (
        <ImageLightbox
          src={lightboxImg.src} alt={lightboxImg.alt} fileRef={lightboxImg.fileRef}
          items={resolvedLightbox.items} initialIndex={resolvedLightbox.initialIndex}
          onOpenFile={(ref) => {
            setLightboxImg(null);
            handleOpenFilePreview(ref);
          }}
          onClose={() => setLightboxImg(null)}
        />
      )}
      {toastMsg && <div className="m-toast">{toastMsg}</div>}
    </>
  );
}

function useMobileRelayState(showToast: (msg: string) => void, closeSheet: () => void) {
  const ensureDefaultTopicRef = useRef<(topics: import("../../lib/api").Topic[]) => void>(() => {});
  const resetEmptyHostRef = useRef<() => void>(() => {});
  const scrollActionsRef = useRef({
    capturePrependAnchor: () => {},
    clearPrependAnchor: () => {},
    pinToBottomNext: () => {},
    resetScrollForTopic: () => {},
  });

  const host = useMobileHostSync({
    onSelectDefaultTopic: (tpList) => ensureDefaultTopicRef.current(tpList),
    onResetEmptyHost: () => resetEmptyHostRef.current(),
  });
  const session = useMobileTopicSession({
    activeHostId: host.activeHostId,
    activeHostSessionReady: host.activeHostSessionReady,
    topics: host.topics,
    setTopics: host.setTopics,
    refreshAllHostsInbox: host.refreshAllHostsInbox,
    showToast,
    L: host.i18nCtxValue.L,
    onCapturePrependAnchor: () => scrollActionsRef.current.capturePrependAnchor(),
    onClearPrependAnchor: () => scrollActionsRef.current.clearPrependAnchor(),
    onPinToBottomNext: () => scrollActionsRef.current.pinToBottomNext(),
    onResetScrollForTopic: () => scrollActionsRef.current.resetScrollForTopic(),
    onCloseSheet: closeSheet,
  });
  ensureDefaultTopicRef.current = session.ensureDefaultTopic;
  resetEmptyHostRef.current = session.resetForEmptyHost;

  const scroll = useMobileTimelineScroll({
    activeTopicId: session.activeTopic?.id ?? "",
    messagesTopicId: session.messagesTopicId,
    messages: session.messages,
    hasMoreMessages: session.hasMoreMessages,
    loadingOlder: session.loadingOlder,
    onLoadOlder: session.handleLoadOlderMessages,
  });
  scrollActionsRef.current = {
    capturePrependAnchor: scroll.capturePrependAnchor,
    clearPrependAnchor: scroll.clearPrependAnchor,
    pinToBottomNext: scroll.pinToBottomNext,
    resetScrollForTopic: scroll.resetScrollForTopic,
  };

  return { host, session, scroll };
}

function deriveMobileShellStatus(
  host: ReturnType<typeof useMobileHostSync>,
  session: ReturnType<typeof useMobileTopicSession>,
  timelineCount: number,
) {
  const isWorking =
    session.activeTopic?.status === "working" || session.effectiveActiveAgents.length > 0;
  const statusDismissible =
    session.activeTopic?.status === "needs_reply" || session.activeTopic?.status === "error";
  const hostConnecting = Boolean(host.activeHost && !host.activeHost.statusKnown);
  const hostConfirmedOffline = Boolean(
    host.activeHost && host.activeHost.statusKnown && !host.activeHost.online,
  );
  const hasLoadedContent = timelineCount > 0 || host.topics.length > 0;
  const headerDotClass = hostConnecting
    ? "is-working"
    : !host.activeHost?.online
      ? "is-idle"
      : session.activeTopic && session.activeTopic.status !== "idle"
        ? topicStatusClass(session.activeTopic.status)
        : "is-on";
  return {
    isWorking,
    statusDismissible,
    hostConnecting,
    hostConfirmedOffline,
    hasLoadedContent,
    headerDotClass,
  };
}

function useMobileRelayDerived(
  host: ReturnType<typeof useMobileHostSync>,
  session: ReturnType<typeof useMobileTopicSession>,
  lightboxImg: LightboxOpenRequest | null,
) {
  const topicImages = useMemo(
    () => collectTopicImages(session.messages, session.activeTopicId || undefined),
    [session.messages, session.activeTopicId],
  );
  const resolvedLightbox = useMemo(
    () => (lightboxImg ? resolveLightboxGallery(lightboxImg, topicImages) : null),
    [lightboxImg, topicImages],
  );
  const leadAgent = useMemo(
    () =>
      session.activeTopic?.leadAgentId
        ? host.agents.find((a) => a.id === session.activeTopic?.leadAgentId)
        : undefined,
    [session.activeTopic?.leadAgentId, host.agents],
  );
  const agentRuntimeMetaById = useMemo(
    () => buildAgentRuntimeMetaMap(host.agents, host.harnesses, session.activeTopic?.agentEfforts),
    [host.agents, host.harnesses, session.activeTopic?.agentEfforts],
  );
  const timelineItems = useMemo(
    () =>
      session.messagesTopicId === session.activeTopic?.id
        ? groupMobileTimelineItems(session.messages, session.activeTopic?.externalKey)
        : [],
    [session.messages, session.messagesTopicId, session.activeTopic?.id, session.activeTopic?.externalKey],
  );
  const status = deriveMobileShellStatus(host, session, timelineItems.length);
  return { resolvedLightbox, leadAgent, agentRuntimeMetaById, timelineItems, status };
}

export function MobileRelayApp({ initialPairError }: MobileRelayAppProps) {
  const [sheet, setSheet] = useState<MobileSheet>(() =>
    relayClient.getSnapshot().hosts.length === 0 ? "devices" : "none",
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [externalFillRequest, setExternalFillRequest] = useState<{ id: number; text: string } | null>(
    null,
  );
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const [toastMsg, setToastMsg] = useState("");

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => setToastMsg((cur) => (cur === msg ? "" : cur)), 2400);
  }, []);
  const closeSheet = useCallback(() => setSheet("none"), []);

  const { host, session, scroll } = useMobileRelayState(showToast, closeSheet);
  const L = host.i18nCtxValue.L;

  useEffect(() => {
    if (sheet === "inbox") void host.refreshAllHostsInbox();
  }, [sheet, host.refreshAllHostsInbox]);

  const { filePreview, handleOpenFilePreview } = useMobileFilePreview(
    session.activeTopic?.id, L, setSheet,
  );
  const handleFillComposer = useCallback((text: string) => {
    setExternalFillRequest({ id: Date.now(), text });
  }, []);
  const handleRetryConnection = useCallback(() => {
    relayClient.wakeAndVerify();
    void host.loadActiveHostData();
  }, [host.loadActiveHostData]);

  const { resolvedLightbox, leadAgent, agentRuntimeMetaById, timelineItems, status } =
    useMobileRelayDerived(host, session, lightboxImg);

  return (
    <I18nContext.Provider value={host.i18nCtxValue}>
      <UIStyleContext.Provider value={host.styleCtxVal}>
        <div className="m-shell" style={host.viewportStyle}>
          <MobileHeader
            activeHost={host.activeHost} activeTopic={session.activeTopic} leadAgent={leadAgent}
            totalPendingCount={host.totalPendingCount} hostLoadError={host.hostLoadError}
            hostConnecting={status.hostConnecting} hostConfirmedOffline={status.hostConfirmedOffline}
            hasLoadedContent={status.hasLoadedContent} statusDismissible={status.statusDismissible}
            headerDotClass={status.headerDotClass} resolvedLocale={host.resolvedLocale} L={L}
            onOpenTopics={() => setSheet("topics")} onOpenInbox={() => setSheet("inbox")}
            onOpenTopicSettings={() => setSheet("topicSettings")} onRetryConnection={handleRetryConnection}
            onDismissStatus={() => void session.handleDismissStatus()}
          />

          <MobileTimelineView
            activeHost={host.activeHost} activeTopic={session.activeTopic} topics={host.topics}
            agents={host.agents} harnesses={host.harnesses} agentById={host.agentById}
            worksById={session.worksById} agentRuntimeMetaById={agentRuntimeMetaById}
            activeAgentStates={session.activeAgentStates} topicApprovals={session.topicApprovals}
            timelineItems={timelineItems} hasLoadedContent={status.hasLoadedContent}
            hostConnecting={status.hostConnecting} hostConfirmedOffline={status.hostConfirmedOffline}
            hostLoadError={host.hostLoadError} messagesLoading={session.messagesLoading}
            hasMoreMessages={session.hasMoreMessages} loadingOlder={session.loadingOlder}
            showJumpToBottom={scroll.showJumpToBottom} hasUnreadBelow={scroll.hasUnreadBelow}
            composerFocused={composerFocused} totalPendingCount={host.totalPendingCount}
            effectiveActiveAgents={session.effectiveActiveAgents} recentResponderId={session.recentResponderId}
            isWorking={status.isWorking} topicQueue={session.topicQueue}
            externalFillRequest={externalFillRequest} timelineRef={scroll.timelineRef}
            timelineInnerRef={scroll.timelineInnerRef} topSentinelRef={scroll.topSentinelRef} L={L}
            onScroll={scroll.handleTimelineScroll} onJumpToBottom={() => scroll.jumpToBottom(true)}
            onLoadOlder={() => void session.handleLoadOlderMessages()}
            onOpenDevices={() => setSheet("devices")} onOpenTopics={() => setSheet("topics")}
            onOpenInbox={() => setSheet("inbox")} onOpenNewTopic={() => setSheet("newTopic")}
            onRetryConnection={handleRetryConnection} onSelectTopic={(tid) => session.selectTopic(tid)}
            onResolveApproval={session.handleResolveApproval}
            onOpenFile={handleOpenFilePreview} onFillComposer={handleFillComposer}
            onOpenLightbox={setLightboxImg} onToast={showToast}
            onChangeAgentEfforts={session.handleChangeAgentEfforts} onQueueChange={session.setTopicQueue}
            onSend={session.handleSendMessage} onCancel={session.handleCancelTopic}
            onComposerFocusChange={setComposerFocused}
          />

          <MobileRelayOverlays
            sheet={sheet} initialPairError={initialPairError} host={host} session={session}
            leadAgent={leadAgent} filePreview={filePreview} lightboxImg={lightboxImg}
            resolvedLightbox={resolvedLightbox} toastMsg={toastMsg} L={L} closeSheet={closeSheet}
            setSheet={setSheet} setLightboxImg={setLightboxImg}
            handleOpenFilePreview={handleOpenFilePreview} showToast={showToast}
          />
        </div>
      </UIStyleContext.Provider>
    </I18nContext.Provider>
  );
}

const MobileFriendsSheet = lazy(() => import("./MobileFriendsSheet"));
