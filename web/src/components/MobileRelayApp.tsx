import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type TopicFilePreview } from "../lib/api";
import { I18nContext } from "../lib/i18n";
import { parseFileRefRange } from "../lib/mobileSheet";
import { relayClient } from "../lib/relayClient";
import { resolveAgentRuntimeDisplay } from "../lib/topicEffort";
import { collectTopicImages, resolveLightboxGallery, type LightboxOpenRequest } from "../lib/topicImages";
import { UIStyleContext } from "../lib/uiStyle";
import { resolveFormattedAgentRuntime } from "./AgentAvatar";
import { groupMobileTimelineItems, type AgentRuntimeBadgeMeta } from "./MobileMessageItem";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { MobileDevicesSheet } from "./mobile/MobileDevicesSheet";
import { MobileFilePreviewSheet } from "./mobile/MobileFilePreviewSheet";
import { MobileHeader } from "./mobile/MobileHeader";
import { MobileInboxSheet } from "./mobile/MobileInboxSheet";
import { MobileTimelineView } from "./mobile/MobileTimelineView";
import { MobileNewTopicSheet, MobileTopicSettingsSheet } from "./mobile/MobileTopicSettingsSheet";
import { MobileTopicsSheet } from "./mobile/MobileTopicsSheet";
import {
  topicStatusClass,
  type MobileRelayAppProps,
  type MobileSheet,
} from "./mobile/mobileTypes";
import { useMobileHostSync } from "./mobile/useMobileHostSync";
import { useMobileTimelineScroll } from "./mobile/useMobileTimelineScroll";
import { useMobileTopicSession } from "./mobile/useMobileTopicSession";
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

export function MobileRelayApp({ initialPairError }: MobileRelayAppProps) {
  const [sheet, setSheet] = useState<MobileSheet>(() =>
    relayClient.getSnapshot().hosts.length === 0 ? "devices" : "none",
  );
  const [composerFocused, setComposerFocused] = useState(false);
  const [externalFillRequest, setExternalFillRequest] = useState<{ id: number; text: string } | null>(
    null,
  );
  const [filePreview, setFilePreview] = useState<FilePreviewState>(EMPTY_FILE_PREVIEW);
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const [toastMsg, setToastMsg] = useState("");

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? "" : cur));
    }, 2400);
  }, []);

  const ensureDefaultTopicRef = useRef<(topics: import("../lib/api").Topic[]) => void>(() => {});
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
  const L = host.i18nCtxValue.L;

  const closeSheet = useCallback(() => setSheet("none"), []);

  const session = useMobileTopicSession({
    activeHostId: host.activeHostId,
    activeHostSessionReady: host.activeHostSessionReady,
    topics: host.topics,
    setTopics: host.setTopics,
    refreshAllHostsInbox: host.refreshAllHostsInbox,
    showToast,
    L,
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

  useEffect(() => {
    if (sheet === "inbox") {
      void host.refreshAllHostsInbox();
    }
  }, [sheet, host.refreshAllHostsInbox]);

  const handleOpenFilePreview = useCallback(
    (rawRef: string) => {
      if (!session.activeTopic) return;
      const parsed = parseFileRefRange(rawRef);
      setFilePreview({ ref: rawRef, data: null, loading: true, error: "" });
      setSheet("filePreview");
      void api
        .getTopicFile(session.activeTopic.id, parsed.path, {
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
    [session.activeTopic, L],
  );

  const handleFillComposer = useCallback((text: string) => {
    setExternalFillRequest({ id: Date.now(), text });
  }, []);

  const handleRetryConnection = useCallback(() => {
    relayClient.wakeAndVerify();
    void host.loadActiveHostData();
  }, [host.loadActiveHostData]);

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

  const agentRuntimeMetaById = useMemo(() => {
    const map = new Map<string, AgentRuntimeBadgeMeta>();
    for (const a of host.agents) {
      const ov = session.activeTopic?.agentEfforts?.[a.id];
      const display = resolveAgentRuntimeDisplay(a, host.harnesses, ov);
      const formatted = resolveFormattedAgentRuntime(a, host.harnesses, ov);
      map.set(a.id, {
        line: formatted.fullText,
        modelBadge: display.modelShortLabel,
        effortBadge: display.effortLabel,
        effortTier: display.effortTier,
        effortOverridden: display.effortSource === "topic",
      });
    }
    return map;
  }, [host.agents, host.harnesses, session.activeTopic?.agentEfforts]);

  const timelineItems = useMemo(
    () =>
      session.messagesTopicId === session.activeTopic?.id
        ? groupMobileTimelineItems(session.messages)
        : [],
    [session.messages, session.messagesTopicId, session.activeTopic?.id],
  );

  const isWorking =
    session.activeTopic?.status === "working" || session.effectiveActiveAgents.length > 0;
  const statusDismissible =
    session.activeTopic?.status === "needs_reply" || session.activeTopic?.status === "error";
  const hostConnecting = Boolean(host.activeHost && !host.activeHost.statusKnown);
  const hostConfirmedOffline = Boolean(
    host.activeHost && host.activeHost.statusKnown && !host.activeHost.online,
  );
  const hasLoadedContent = timelineItems.length > 0 || host.topics.length > 0;
  const headerDotClass = hostConnecting
    ? "is-working"
    : !host.activeHost?.online
      ? "is-idle"
      : session.activeTopic && session.activeTopic.status !== "idle"
        ? topicStatusClass(session.activeTopic.status)
        : "is-on";

  return (
    <I18nContext.Provider value={host.i18nCtxValue}>
      <UIStyleContext.Provider value={host.styleCtxVal}>
        <div className="m-shell" style={host.viewportStyle}>
          <MobileHeader
            activeHost={host.activeHost}
            activeTopic={session.activeTopic}
            leadAgent={leadAgent}
            totalPendingCount={host.totalPendingCount}
            hostLoadError={host.hostLoadError}
            hostConnecting={hostConnecting}
            hostConfirmedOffline={hostConfirmedOffline}
            hasLoadedContent={hasLoadedContent}
            statusDismissible={statusDismissible}
            headerDotClass={headerDotClass}
            resolvedLocale={host.resolvedLocale}
            L={L}
            onOpenTopics={() => setSheet("topics")}
            onOpenInbox={() => setSheet("inbox")}
            onOpenTopicSettings={() => setSheet("topicSettings")}
            onRetryConnection={handleRetryConnection}
            onDismissStatus={() => void session.handleDismissStatus()}
          />

          <MobileTimelineView
            activeHost={host.activeHost}
            activeTopic={session.activeTopic}
            topics={host.topics}
            agents={host.agents}
            harnesses={host.harnesses}
            agentById={host.agentById}
            worksById={session.worksById}
            agentRuntimeMetaById={agentRuntimeMetaById}
            activeAgentStates={session.activeAgentStates}
            topicApprovals={session.topicApprovals}
            timelineItems={timelineItems}
            hasLoadedContent={hasLoadedContent}
            hostConnecting={hostConnecting}
            hostConfirmedOffline={hostConfirmedOffline}
            hostLoadError={host.hostLoadError}
            messagesLoading={session.messagesLoading}
            hasMoreMessages={session.hasMoreMessages}
            loadingOlder={session.loadingOlder}
            showJumpToBottom={scroll.showJumpToBottom}
            hasUnreadBelow={scroll.hasUnreadBelow}
            composerFocused={composerFocused}
            totalPendingCount={host.totalPendingCount}
            effectiveActiveAgents={session.effectiveActiveAgents}
            recentResponderId={session.recentResponderId}
            isWorking={isWorking}
            topicQueue={session.topicQueue}
            externalFillRequest={externalFillRequest}
            timelineRef={scroll.timelineRef}
            timelineInnerRef={scroll.timelineInnerRef}
            topSentinelRef={scroll.topSentinelRef}
            L={L}
            onScroll={scroll.handleTimelineScroll}
            onJumpToBottom={() => scroll.jumpToBottom(true)}
            onLoadOlder={() => void session.handleLoadOlderMessages()}
            onOpenDevices={() => setSheet("devices")}
            onOpenTopics={() => setSheet("topics")}
            onOpenInbox={() => setSheet("inbox")}
            onOpenNewTopic={() => setSheet("newTopic")}
            onRetryConnection={handleRetryConnection}
            onSelectTopic={(tid) => session.selectTopic(tid)}
            onResolveApproval={session.handleResolveApproval}
            onResolveDecision={session.handleResolveDecision}
            onOpenFile={handleOpenFilePreview}
            onFillComposer={handleFillComposer}
            onOpenLightbox={setLightboxImg}
            onToast={showToast}
            onChangeAgentEfforts={session.handleChangeAgentEfforts}
            onQueueChange={session.setTopicQueue}
            onSend={session.handleSendMessage}
            onCancel={session.handleCancelTopic}
            onComposerFocusChange={setComposerFocused}
          />

          <MobileTopicsSheet
            open={sheet === "topics"}
            hosts={host.snap.hosts}
            activeHost={host.activeHost}
            activeTopic={session.activeTopic}
            topics={host.topics}
            agentById={host.agentById}
            pendingByHost={host.pendingByHost}
            L={L}
            onClose={closeSheet}
            onSelectTopic={(tid) => session.selectTopic(tid)}
            onOpenNewTopic={() => setSheet("newTopic")}
            onOpenDevices={() => setSheet("devices")}
          />

          <MobileNewTopicSheet
            open={sheet === "newTopic"}
            activeHost={host.activeHost}
            activeTopic={session.activeTopic}
            projects={host.projects}
            L={L}
            onClose={closeSheet}
            setTopics={host.setTopics}
            onTopicCreated={(tid) => {
              session.selectTopic(tid);
              session.markTopicCreatedOpen(tid);
            }}
            showToast={showToast}
          />

          <MobileTopicSettingsSheet
            open={sheet === "topicSettings"}
            activeTopic={session.activeTopic}
            topics={host.topics}
            leadAgent={leadAgent}
            readyAgents={host.readyAgents}
            harnesses={host.harnesses}
            L={L}
            onClose={closeSheet}
            setTopics={host.setTopics}
            onArchivedFallback={(nextTopicId) => {
              if (nextTopicId) session.selectTopic(nextTopicId);
              else session.setActiveTopicId("");
            }}
            showToast={showToast}
          />

          <MobileFilePreviewSheet
            open={sheet === "filePreview"}
            filePreviewRef={filePreview.ref}
            filePreviewData={filePreview.data}
            filePreviewLoading={filePreview.loading}
            filePreviewError={filePreview.error}
            L={L}
            onClose={closeSheet}
            onOpenLightbox={setLightboxImg}
            showToast={showToast}
          />

          <MobileInboxSheet
            open={sheet === "inbox"}
            hosts={host.snap.hosts}
            activeHost={host.activeHost}
            agents={host.agents}
            pendingByHost={host.pendingByHost}
            handledApprovals={host.handledApprovals}
            L={L}
            onClose={closeSheet}
            onSelectTopic={session.selectTopic}
            setTopicApprovals={session.setTopicApprovals}
            refreshAllHostsInbox={host.refreshAllHostsInbox}
            showToast={showToast}
          />

          <MobileDevicesSheet
            open={sheet === "devices"}
            initialPairError={initialPairError}
            hosts={host.snap.hosts}
            activeHost={host.activeHost}
            themeChoice={host.themeChoice}
            onChangeTheme={host.setThemeChoice}
            L={L}
            onClose={closeSheet}
            showToast={showToast}
          />

          {lightboxImg && resolvedLightbox && (
            <ImageLightbox
              src={lightboxImg.src}
              alt={lightboxImg.alt}
              fileRef={lightboxImg.fileRef}
              items={resolvedLightbox.items}
              initialIndex={resolvedLightbox.initialIndex}
              onOpenFile={(ref) => {
                setLightboxImg(null);
                handleOpenFilePreview(ref);
              }}
              onClose={() => setLightboxImg(null)}
            />
          )}

          {toastMsg && <div className="m-toast">{toastMsg}</div>}
        </div>
      </UIStyleContext.Provider>
    </I18nContext.Provider>
  );
}
