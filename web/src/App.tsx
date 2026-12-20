import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { AppWorkspaceShell } from "./components/app/AppWorkspaceShell";
import { DesktopTitlebar } from "./components/DesktopTitlebar";
import { ExternalLinkToast } from "./components/ExternalLinkToast";
import { GlobalTooltip } from "./components/GlobalTooltip";
import { usePluginSlots } from "./components/PluginViewFrame";
import { TopicLinkProvider } from "./components/TopicLinkContext";
import { useAppModals } from "./hooks/useAppModals";
import { useAppPreferences } from "./hooks/useAppPreferences";
import { useCompanionAndExtras } from "./hooks/useCompanionAndExtras";
import { useDesktopWindowAndBadges } from "./hooks/useDesktopWindowAndBadges";
import { useGlobalEventStream } from "./hooks/useGlobalEventStream";
import { useTopicActions } from "./hooks/useTopicActions";
import { useTopicStream } from "./hooks/useTopicStream";
import { useTopicWorkbench } from "./hooks/useTopicWorkbench";
import { useTopicWorktrees } from "./hooks/useTopicWorktrees";
import { useWorkspaceData } from "./hooks/useWorkspaceData";
import type { Approval, Topic } from "./lib/api";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "./lib/cliUpdate";
import {
  getDesktopPlatform,
  hasCustomDesktopTitlebar,
  isDesktopApp,
  supportsDesktopQuickBrowser,
  supportsEmbeddedBrowser,
} from "./lib/desktopBridge";
import { I18nContext } from "./lib/i18n";
import type { FocusContext } from "./lib/notifications";
import { openQuickBrowserLink } from "./lib/openRouter";
import { SCENE_OVERLAY_BREAKPOINT_PX } from "./lib/paneWidth";
import { persistTopicSelection, readInitialTopicSelection } from "./lib/scrollMemory";
import { UIStyleContext } from "./lib/uiStyle";
import { VIEW_CACHE_KEYS, deleteCachedByPrefix } from "./lib/viewCache";

export function App() {
  const [worksOpen, setWorksOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryCount, setLibraryCount] = useState(0);
  const [usageOpen, setUsageOpen] = useState(false);
  const [dataOpen, setDataOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [friendsOpen, setFriendsOpen] = useState(false);
  const [pluginNavKey, setPluginNavKey] = useState<string | null>(null);
  const activeSidebarSlot =
    usePluginSlots("sidebar_nav").find((slot) => slot.key === pluginNavKey) ?? null;

  const [inboxOpen, setInboxOpen] = useState(false);
  const inboxButtonRef = useRef<HTMLButtonElement | null>(null);
  const [activeInboxKey, setActiveInboxKey] = useState<string | null>(null);
  const [activeWorkId, setActiveWorkId] = useState<string | null>(null);
  const [activeWorkVersion, setActiveWorkVersion] = useState<number | null>(null);

  const [initialTopicSelection] = useState(readInitialTopicSelection);
  const [activeTopicId, setActiveTopicId] = useState<string | null>(
    initialTopicSelection.activeTopicId,
  );
  const [creatingNewTopic, setCreatingNewTopic] = useState(
    initialTopicSelection.creatingNewTopic,
  );
  const [newTopicFocusTick, setNewTopicFocusTick] = useState(0);
  const [newTopicPresetProject, setNewTopicPresetProject] = useState<{
    projectId: string | null;
    tick: number;
  } | null>(null);

  const activeTopicIdRef = useRef<string | null>(activeTopicId);
  activeTopicIdRef.current = activeTopicId;
  const creatingNewTopicRef = useRef<boolean>(creatingNewTopic);
  creatingNewTopicRef.current = creatingNewTopic;
  const worksOpenRef = useRef<boolean>(worksOpen);
  worksOpenRef.current = worksOpen;
  const libraryOpenRef = useRef<boolean>(libraryOpen);
  libraryOpenRef.current = libraryOpen;
  const usageOpenRef = useRef<boolean>(usageOpen);
  usageOpenRef.current = usageOpen;
  const dataOpenRef = useRef<boolean>(dataOpen);
  dataOpenRef.current = dataOpen;
  const schedulesOpenRef = useRef<boolean>(schedulesOpen);
  schedulesOpenRef.current = schedulesOpen;
  const friendsOpenRef = useRef<boolean>(friendsOpen);
  friendsOpenRef.current = friendsOpen;
  const pluginNavKeyRef = useRef<string | null>(null);
  pluginNavKeyRef.current = pluginNavKey;
  const windowFocusedRef = useRef<boolean>(true);
  const closeRefPickerRef = useRef<() => void>(() => {});
  const scheduleWorktreeRefreshRef = useRef<(topicId: string | null) => void>(() => {});

  const getCurrentFocusContext = useCallback((): FocusContext => {
    const windowFocusedNow = isDesktopApp()
      ? windowFocusedRef.current
      : typeof document !== "undefined" &&
        document.visibilityState === "visible" &&
        document.hasFocus();
    const viewingChat =
      !worksOpenRef.current &&
      !libraryOpenRef.current &&
      !usageOpenRef.current &&
      !dataOpenRef.current &&
      !schedulesOpenRef.current &&
      !friendsOpenRef.current &&
      !pluginNavKeyRef.current &&
      !creatingNewTopicRef.current;
    return {
      windowFocused: windowFocusedNow,
      viewedTopicId: viewingChat ? activeTopicIdRef.current : null,
    };
  }, []);

  const workspace = useWorkspaceData({
    activeTopicId,
    creatingNewTopic,
    activeTopicIdRef,
    creatingNewTopicRef,
    setActiveTopicId,
    setActiveWorkId,
    getCurrentFocusContext,
  });

  const prefs = useAppPreferences({ onAgentsSnapshot: workspace.setAgents });
  const modals = useAppModals();

  const cliUpdateView = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const cliUpdatableCount = getCLIUpdateBadgeCount(cliUpdateView);

  const { clearManualUnread, refreshSchedules, refreshInbox } = workspace;

  const resetSecondaryViews = useCallback(() => {
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setPluginNavKey(null);
    closeRefPickerRef.current();
  }, []);

  const openTopicById = useCallback(
    (id: string) => {
      clearManualUnread();
      setInboxOpen(false);
      resetSecondaryViews();
      setCreatingNewTopic(false);
      setActiveTopicId(id);
    },
    [clearManualUnread, resetSecondaryViews],
  );

  const openWorkLibrary = useCallback(
    (workId?: string | null, version?: number | null) => {
      setInboxOpen(false);
      setCreatingNewTopic(false);
      resetSecondaryViews();
      setWorksOpen(true);
      setActiveWorkId(workId ?? null);
      setActiveWorkVersion(version ?? null);
    },
    [resetSecondaryViews],
  );

  const openLibraryView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    resetSecondaryViews();
    setLibraryOpen(true);
  }, [resetSecondaryViews]);

  const openUsageView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    resetSecondaryViews();
    setUsageOpen(true);
  }, [resetSecondaryViews]);

  const openDataView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    resetSecondaryViews();
    setDataOpen(true);
  }, [resetSecondaryViews]);

  const openSchedulesView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    resetSecondaryViews();
    setSchedulesOpen(true);
    void refreshSchedules();
  }, [refreshSchedules, resetSecondaryViews]);

  const returnToChatView = useCallback(() => {
    setInboxOpen(false);
    resetSecondaryViews();
  }, [resetSecondaryViews]);

  const extras = useCompanionAndExtras({
    activeTopicIdRef,
    topicsRef: workspace.topicsRef,
    openTopicById,
    refreshTopics: workspace.refreshTopics,
    closeSettings: modals.closeSettings,
  });

  const { refreshFriends, refreshCommonsCount, triggerCommonsUpdatedPulse } = extras;

  const openFriendsView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    resetSecondaryViews();
    setFriendsOpen(true);
    void refreshFriends();
  }, [refreshFriends, resetSecondaryViews]);

  const openPluginSlot = useCallback(
    (slotKey: string) => {
      setInboxOpen(false);
      setCreatingNewTopic(false);
      resetSecondaryViews();
      setPluginNavKey(slotKey);
    },
    [resetSecondaryViews],
  );

  const openLibraryMemory = useCallback(() => {
    extras.setMemoryFocusTick((n) => n + 1);
    openDataView();
  }, [extras, openDataView]);

  const toggleInboxDrawer = useCallback(() => {
    setInboxOpen((prev) => {
      const next = !prev;
      if (next) void refreshInbox();
      return next;
    });
  }, [refreshInbox]);

  const startNewTopic = useCallback(
    (projectId?: string | null) => {
      setInboxOpen(false);
      resetSecondaryViews();
      setCreatingNewTopic(true);
      if (projectId !== undefined) {
        setNewTopicPresetProject((prev) => ({ projectId, tick: (prev?.tick ?? 0) + 1 }));
      }
      setNewTopicFocusTick((t) => t + 1);
    },
    [resetSecondaryViews],
  );

  const chatViewActive =
    !worksOpen &&
    !libraryOpen &&
    !usageOpen &&
    !dataOpen &&
    !schedulesOpen &&
    !friendsOpen &&
    !activeSidebarSlot;
  const viewingActiveChat = Boolean(activeTopicId && !creatingNewTopic && chatViewActive);

  const windowState = useDesktopWindowAndBadges({
    topics: workspace.topics,
    pendingApprovals: workspace.pendingApprovals,
    activeTopicId,
    viewingActiveChat,
    notificationPrefs: prefs.notificationPrefs,
    uiStyle: prefs.uiStyle,
    resolvedLocale: prefs.resolvedLocale,
    onToggleSearch: modals.toggleSearch,
  });
  windowFocusedRef.current = windowState.windowFocused;

  useEffect(() => {
    persistTopicSelection({ activeTopicId, creatingNewTopic });
  }, [activeTopicId, creatingNewTopic]);

  useEffect(() => {
    if (pluginNavKey && !activeSidebarSlot) setPluginNavKey(null);
  }, [pluginNavKey, activeSidebarSlot]);

  useLayoutEffect(() => {
    if (
      pluginNavKey &&
      (worksOpen || libraryOpen || usageOpen || dataOpen || schedulesOpen || friendsOpen || creatingNewTopic)
    ) {
      setPluginNavKey(null);
    }
  }, [pluginNavKey, worksOpen, libraryOpen, usageOpen, dataOpen, schedulesOpen, friendsOpen, creatingNewTopic]);

  useEffect(() => {
    if (modals.searchOpen || modals.settingsOpen) setInboxOpen(false);
  }, [modals.searchOpen, modals.settingsOpen]);

  const activeTopic =
    workspace.topics.find((t) => t.id === activeTopicId) ??
    (workspace.externalTopic?.id === activeTopicId ? workspace.externalTopic : null);

  const scheduleWorktreeRefreshProxy = useCallback((topicId: string | null) => {
    scheduleWorktreeRefreshRef.current(topicId);
  }, []);

  const stream = useTopicStream({
    activeTopic,
    activeTopicId,
    activeTopicIdRef,
    creatingNewTopicRef,
    topicsRef: workspace.topicsRef,
    externalTopicRef: workspace.externalTopicRef,
    activeViewedTopicId: windowState.activeViewedTopicId,
    topics: workspace.topics,
    setTopics: workspace.setTopics,
    setExternalTopic: workspace.setExternalTopic,
    setActiveTopicId,
    setLoginRequest: modals.setLoginRequest,
    markReadIfVisible: workspace.markReadIfVisible,
    refreshTopics: workspace.refreshTopics,
    scheduleWorktreeRefresh: scheduleWorktreeRefreshProxy,
  });

  const worktrees = useTopicWorktrees({
    activeTopic,
    activeTopicId,
    creatingNewTopic,
    fsReconnectTick: stream.fsReconnectTick,
  });
  scheduleWorktreeRefreshRef.current = worktrees.scheduleWorktreeRefresh;

  const approvalsById = useMemo(() => {
    const map = new Map<string, Approval>();
    for (const a of stream.topicApprovals) map.set(a.id, a);
    for (const a of workspace.handledApprovals) map.set(a.id, a);
    for (const a of workspace.pendingApprovals) map.set(a.id, a);
    return map;
  }, [stream.topicApprovals, workspace.pendingApprovals, workspace.handledApprovals]);

  const workbench = useTopicWorkbench({
    activeTopic,
    activeTopicId,
    works: workspace.works,
    approvalsById,
    companion: extras.companion,
    viewportWidth: prefs.viewportWidth,
    sceneMaxWidth: prefs.sceneMaxWidth,
    comfortableReaderWidth: prefs.comfortableReaderWidth,
    defaultSceneWidthPref: prefs.defaultSceneWidthPref,
    onOpenSearch: () => modals.openSearch(""),
  });
  closeRefPickerRef.current = () => workbench.setRefPickerOpen(false);

  const handleFocusComposer = useCallback(() => {
    workbench.setFocusComposerTick((t) => t + 1);
  }, [workbench]);

  const handleCloseInboxAndSettings = useCallback(() => {
    setInboxOpen(false);
    modals.setSettingsOpen(false);
  }, [modals]);

  const actions = useTopicActions({
    activeTopic,
    activeTopicId,
    topics: workspace.topics,
    topicsRef: workspace.topicsRef,
    knownTopicsRef: workspace.knownTopicsRef,
    setTopics: workspace.setTopics,
    setExternalTopic: workspace.setExternalTopic,
    setActiveTopicId,
    updateKnownTopic: workspace.updateKnownTopic,
    refreshTopics: workspace.refreshTopics,
    refreshProjects: workspace.refreshProjects,
    openTopicById,
    removeTopicWorkbenchState: workbench.removeTopicWorkbenchState,
    onFocusComposer: handleFocusComposer,
    onStartNewTopicDraft: () => startNewTopic(),
    onCloseInboxAndSettings: handleCloseInboxAndSettings,
  });

  useGlobalEventStream({
    activeTopicId,
    viewingActiveChat,
    openTopicById,
    openWorkLibrary,
    setSceneExpanded: workbench.setSceneExpanded,
    setActiveTopicId,
    getCurrentFocusContext,
    workspace,
    prefs,
    extras,
    worktrees,
    onCommonsChanged: () => {
      deleteCachedByPrefix(VIEW_CACHE_KEYS.commonsRowsPrefix);
      triggerCommonsUpdatedPulse();
      void refreshCommonsCount(true);
    },
  });

  function handleMigrationStarted(topic: Topic) {
    workspace.updateKnownTopic(topic);
    modals.setSettingsOpen(false);
    openTopicById(topic.id);
    void workspace.refreshTopics();
  }

  const topicLinkCtxValue = useMemo(
    () => ({
      topicTitles: workspace.topicTitles,
      onSelectTopic: openTopicById,
      onEnsureTopicTitles: workspace.ensureTopicTitles,
      loopTitles: extras.loopTitles,
      onSelectLoop: extras.companion ? extras.handleSelectCompanionLoop : undefined,
    }),
    [
      workspace.topicTitles,
      openTopicById,
      workspace.ensureTopicTitles,
      extras.loopTitles,
      extras.companion,
      extras.handleSelectCompanionLoop,
    ],
  );

  const activeTopicWorks = useMemo(
    () => (activeTopic ? workspace.works.filter((w) => w.topicId === activeTopic.id) : []),
    [workspace.works, activeTopic],
  );
  const resolvingTopic =
    !creatingNewTopic && !activeTopic && (!workspace.topicsLoaded || Boolean(activeTopicId));
  const showDraftCanvas =
    chatViewActive && !resolvingTopic && (creatingNewTopic || !activeTopic);

  const customDesktopTitlebar = hasCustomDesktopTitlebar();
  const desktopPlatform = getDesktopPlatform();

  const shellContent = (
    <AppWorkspaceShell
      nav={{
        chatViewActive,
        worksOpen,
        libraryOpen,
        libraryCount,
        setLibraryCount,
        usageOpen,
        dataOpen,
        schedulesOpen,
        friendsOpen,
        activeSidebarSlot,
        clearPluginNav: () => setPluginNavKey(null),
        inboxOpen,
        setInboxOpen,
        inboxButtonRef,
        activeInboxKey,
        setActiveInboxKey,
        activeWorkId,
        activeWorkVersion,
        setActiveWork: (id, version) => {
          setActiveWorkId(id);
          setActiveWorkVersion(version ?? null);
        },
        activeTopicId,
        setActiveTopicId,
        setCreatingNewTopic,
        newTopicFocusTick,
        newTopicPresetProject,
        resolvingTopic,
        showDraftCanvas,
        cliUpdatableCount,
        customDesktopTitlebar,
        openTopicById,
        openWorkLibrary,
        openLibraryView,
        openUsageView,
        openDataView,
        openLibraryMemory,
        openSchedulesView,
        openFriendsView,
        openPluginSlot,
        returnToChatView,
        toggleInboxDrawer,
        startNewTopic,
      }}
      activeTopic={activeTopic}
      activeTopicWorks={activeTopicWorks}
      approvalsById={approvalsById}
      onMigrationStarted={handleMigrationStarted}
      onOpenTopic={(topicId) => {
        openTopicById(topicId);
        if (prefs.viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
          extras.setCompanionPanelOpen(false);
        }
      }}
      workspace={workspace}
      prefs={prefs}
      modals={modals}
      extras={extras}
      workbench={workbench}
      stream={stream}
      worktrees={worktrees}
      actions={actions}
      windowState={windowState}
    />
  );

  return (
    <I18nContext.Provider value={prefs.i18nCtxValue}>
      <UIStyleContext.Provider value={prefs.uiStyleCtxValue}>
        <TopicLinkProvider value={topicLinkCtxValue}>
          {customDesktopTitlebar ? (
            <div className="desktop-frame">
              <DesktopTitlebar
                platform={desktopPlatform}
                notificationsMuted={prefs.notificationPrefs.muted}
                onToggleMute={() =>
                  prefs.setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))
                }
                onOpenSearch={() => modals.openSearch("")}
                onOpenQuickBrowser={
                  supportsDesktopQuickBrowser() && (!supportsEmbeddedBrowser() || activeTopic)
                    ? () => void openQuickBrowserLink()
                    : undefined
                }
              />
              {shellContent}
            </div>
          ) : (
            shellContent
          )}
          <GlobalTooltip />
          <ExternalLinkToast />
        </TopicLinkProvider>
      </UIStyleContext.Provider>
    </I18nContext.Provider>
  );
}
