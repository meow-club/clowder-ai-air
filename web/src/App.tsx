import { InboxFeedback } from "./components/ApprovalWorks";
import { SaveWorkProvider } from "./components/SaveWork";
import { ExternalLinkToast } from "./components/ExternalLinkToast";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  CenterTabViewer,
  makeFileCenterTab,
  makeWorkCenterTab,
} from "./components/CenterTabViewer";
import { WorkPreviewSurface } from "./components/WorkPreviewSurface";
import { HtmlVisualFrame, OpenVisualContext } from "./components/markdown/HtmlVisualFrame";
import { workQuote } from "./lib/works";
import type { OpenWork } from "./components/MessageWorkCard";
import { ChatPane } from "./components/ChatPane";
import { TopicLinkProvider } from "./components/TopicLinkContext";
import {
  NEW_TOPIC_DRAFT_KEY,
  deleteTopicDraft,
  insertDraftInlineTokens,
  updateTopicDraft,
} from "./lib/draftStore";
import { buildLoopMarkdownLink } from "./lib/loopLink";
import { buildTopicDeepLink } from "./lib/topicLink";
import { DataView } from "./components/DataView";
import { InboxDrawer } from "./components/InboxDrawer";
import {
  buildInboxPendingEntries,
  countUnreadBadgeTopics,
  formatDocumentTitleWithBadge,
} from "./lib/inbox";
import { DesktopTitlebar } from "./components/DesktopTitlebar";
import { FileActionProvider } from "./components/FileContextMenu";
import { GlobalTooltip } from "./components/GlobalTooltip";
import {
  fetchDesktopWindowState,
  getDesktopPlatform,
  hasCustomDesktopTitlebar,
  isDesktopApp,
  setDesktopBadgeCount,
  browserCommand,
  subscribeBrowser,
  supportsEmbeddedBrowser,
  subscribeDesktopQuickBrowserQuote,
  subscribeDesktopWindowState,
  supportsDesktopQuickBrowser,
  syncDesktopWindowAppearance,
} from "./lib/desktopBridge";
import {
  formatQuickBrowserQuote,
  installDesktopExternalLinkInterceptor,
} from "./lib/externalLink";
import { BrowserTabView } from "./components/BrowserTabView";
import { registerEmbeddedBrowser, openQuickBrowserLink, tryQuickBrowser } from "./lib/openRouter";
import { LibraryView } from "./components/LibraryView";
import { NavRail } from "./components/NavRail";
import { SchedulesView } from "./components/SchedulesView";
import { FriendsView } from "./components/FriendsView";
import { NewTopicDraft } from "./components/NewTopicDraft";
import { PaneResizer } from "./components/PaneResizer";
import { PluginViewFrame, usePluginSlots } from "./components/PluginViewFrame";
import {
  readNewTopicButtonPosition,
  writeLastNewTopicLeadAgentId,
  writeNewTopicButtonPosition,
  type NewTopicButtonPosition,
} from "./lib/newTopicPrefs";
import {
  clearSessionFoldOverrides,
  readReplyFoldMode,
  writeReplyFoldMode,
  type ReplyFoldMode,
} from "./lib/messageFold";
import {
  SCENE_OVERLAY_BREAKPOINT_PX,
  SCENE_WIDTH_SPEC,
  SIDEBAR_WIDTH_SPEC,
  clampPaneWidth,
  getEffectiveSceneMaxWidth,
  getEffectiveSidebarMaxWidth,
  readSavedPaneWidth,
  writeSavedPaneWidth,
  CHAT_WIDTH_SPEC,
} from "./lib/paneWidth";
import { collectActiveScheduleTopicIds } from "./lib/scheduleTopics";
import {
  EMPTY_TOPIC_WORKBENCH,
  closeTab,
  returnToApproval,
  type PreviewTab,
  type WorkbenchTab,
  removeTopicWorkbench,
  sceneWidthFromRatio,
  sceneWidthRatioFromWidth,
  selectTab,
  setBrowseWidthRatio,
  setSceneOpen as setWorkbenchSceneOpen,
  setSceneWidthRatio,
  toggleTabPinned,
  upsertTab,
  readWorkbenchStore,
  writeTopicWorkbench,
  type TopicWorkbench,
} from "./lib/workbenchTabs";
import { CompanionPanel } from "./components/CompanionPanel";
import { ScenePanel } from "./components/ScenePanel";
import { SearchModal } from "./components/SearchModal";
import {
  HarnessLoginModal,
  type HarnessLoginRequest,
} from "./components/HarnessLoginModal";
import { syncDetectedHarnesses } from "./components/AgentAvatar";
import { SettingsModal, type SettingsTab, type ThemePref } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { UpdateNotice } from "./components/UpdateNotice";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "./lib/cliUpdate";
import { touchActiveAgentEvent } from "./lib/agentSilence";
import { UsagePage } from "./components/UsagePage";
import { WorksLibrary } from "./components/WorksLibrary";
import { type BrowsingWorktree } from "./components/WorktreePopover";
import {
  ApiError,
  api,
  subscribeGlobalEvents,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type CatCafePreset,
  type CompanionSnapshot,
  type FriendsSnapshot,
  type DeliveryMode,
  type DetectedHarness,
  type Locale,
  type LocalePref,
  type Message,
  type Project,
  type ProjectWorktrees,
  type PaseoSchedulePreview,
  type Schedule,
  type Topic,
  type TopicQueueSnapshot,
  type TreeListing,
  type UIStyle,
  type UIStyleSnapshot,
  type Work,
  type WorkVersion,
} from "./lib/api";
import {
  applyManualTopicOrder,
  compareTopics,
  upsertActiveTopic,
} from "./lib/topicFilter";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  type TopicStreamEvent,
} from "./lib/topicStream";
import {
  deleteCached,
  deleteCachedByPrefix,
  fetchCached,
  getCached,
  setCached,
  VIEW_CACHE_KEYS,
} from "./lib/viewCache";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  UIStyleContext,
  getStyleCopy,
  localizeCatCafePresets,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "./lib/uiStyle";
import {
  I18nContext,
  createI18nContextValue,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  tr,
  writeCachedLocale,
} from "./lib/i18n";
import {
  deleteTopicScrollSnapshot,
  persistTopicSelection,
  readInitialTopicSelection,
} from "./lib/scrollMemory";
import {
  NOTIFICATION_PREFS_KEY,
  NotificationDispatcher,
  detectTopicAlert,
  detectWorkAlert,
  installAudioUnlocker,
  loadNotificationPrefs,
  normalizeNotificationPrefs,
  refreshDesktopPermissionState,
  saveNotificationPrefs,
  updateBrowserAttentionBadge,
  type FocusContext,
  type NotificationPrefs,
} from "./lib/notifications";

function makeWatchClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readInitialTheme(): ThemePref {
  const saved = localStorage.getItem("clowder-theme");
  if (saved === "dark" || saved === "system" || saved === "light") return saved;
  return "light";
}

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_ACTIVE_AGENT_STATES: Record<string, ActiveAgentState> = {};

export function App() {
  const [themePref, setThemePref] = useState<ThemePref>(readInitialTheme);
  const [newTopicButtonPosition, setNewTopicButtonPosition] = useState<NewTopicButtonPosition>(
    () => readNewTopicButtonPosition(),
  );
  const [replyFoldMode, setReplyFoldMode] = useState<ReplyFoldMode>(() => readReplyFoldMode());
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== "undefined" ? window.innerWidth : 1440,
  );
  const [sidebarWidthPref, setSidebarWidthPref] = useState<number>(() =>
    readSavedPaneWidth(SIDEBAR_WIDTH_SPEC),
  );
  const [defaultSceneWidthPref] = useState<number>(() =>
    readSavedPaneWidth(SCENE_WIDTH_SPEC),
  );
  const [hostOS, setHostOS] = useState<string>("");
  const [revealTreeTarget, setRevealTreeTarget] = useState<{ path: string; seq: number } | null>(null);
  const initialLocaleCache = useMemo(() => readCachedLocale("local"), []);
  const [uiStyle, setUIStyle] = useState<UIStyle>(readCachedUIStyle);
  const [localePref, setLocalePref] = useState<LocalePref>(initialLocaleCache.locale);
  const [resolvedLocale, setResolvedLocale] = useState<Locale>(initialLocaleCache.resolvedLocale);
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(() =>
    localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, initialLocaleCache.resolvedLocale),
  );
  const [notificationPrefs, setNotificationPrefs] = useState<NotificationPrefs>(loadNotificationPrefs);
  const notificationPrefsRef = useRef<NotificationPrefs>(notificationPrefs);
  notificationPrefsRef.current = notificationPrefs;
  const [agents, setAgents] = useState<Agent[]>([]);
  const [companion, setCompanion] = useState<CompanionSnapshot | null>(null);
  const [companionPanelOpen, setCompanionPanelOpen] = useState<boolean>(true);
  const [focusCompanionLoopId, setFocusCompanionLoopId] = useState<string | null>(null);
  const [focusCompanionRhythm, setFocusCompanionRhythm] = useState<boolean>(false);
  const [projects, setProjects] = useState<Project[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [archivedTopics, setArchivedTopics] = useState<Topic[]>([]);
  const [topicsLoaded, setTopicsLoaded] = useState(false);
  const [works, setWorks] = useState<Work[]>([]);
  const [worksOpen, setWorksOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [libraryCount, setLibraryCount] = useState(0);
  const [usageOpen, setUsageOpen] = useState(false);
  const [dataOpen, setDataOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [friendsOpen, setFriendsOpen] = useState(false);
  const [friendsSnapshot, setFriendsSnapshot] = useState<FriendsSnapshot | null>(null);
  const [pluginNavKey, setPluginNavKey] = useState<string | null>(null);
  const activeSidebarSlot = usePluginSlots("sidebar_nav").find((slot) => slot.key === pluginNavKey) ?? null;
  const [feedback, setFeedback] = useState<React.ContextType<typeof InboxFeedback>>(null);
  const [inboxOpen, setInboxOpen] = useState(false);
  const inboxButtonRef = useRef<HTMLButtonElement | null>(null);
  const [activeInboxKey, setActiveInboxKey] = useState<string | null>(null);
  const [pendingApprovals, setPendingApprovals] = useState<Approval[]>([]);
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);
  const [topicApprovals, setTopicApprovals] = useState<Approval[]>([]);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [paseoAvailable, setPaseoAvailable] = useState<PaseoSchedulePreview[]>([]);
  const [schedulesRevision, setSchedulesRevision] = useState(0);
  const [commonsTableCount, setCommonsTableCount] = useState(0);
  const [commonsRevision, setCommonsRevision] = useState(0);
  const [commonsJustUpdated, setCommonsJustUpdated] = useState(false);
  const [memorySettingsTick, setMemorySettingsTick] = useState(0);
  const [memoryFocusTick, setMemoryFocusTick] = useState(0);
  const commonsPulseTimerRef = useRef<number | null>(null);
  const commonsCountReqSeqRef = useRef(0);
  const [activeWorkId, setActiveWorkId] = useState<string | null>(null);
  const [activeWorkVersion, setActiveWorkVersion] = useState<number | null>(null);
  const [externalTopic, setExternalTopic] = useState<Topic | null>(null);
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
  const [archiveToast, setArchiveToast] = useState<{ topicIds: string[]; label: string } | null>(null);
  const archiveToastTimerRef = useRef<number | null>(null);
  const externalTopicRef = useRef<Topic | null>(null);
  externalTopicRef.current = externalTopic;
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
  const topicsRef = useRef<Topic[]>(topics);
  topicsRef.current = topics;
  const reorderSeqRef = useRef(0);
  const knownTopicsRef = useRef<Map<string, Topic>>(new Map());
  const initialTopicsSeededRef = useRef(false);
  const suppressedStopUntilRef = useRef<Map<string, number>>(new Map());
  const lastPingNoteByTopicRef = useRef<Map<string, string>>(new Map());
  const dispatcherRef = useRef<NotificationDispatcher | null>(null);

  const [topicMessages, setTopicMessages] = useState<{
    topicId: string | null;
    items: Message[];
    loaded: boolean;
  }>({ topicId: null, items: [], loaded: false });
  const [topicActive, setTopicActive] = useState<{
    topicId: string | null;
    agents: string[];
    states: Record<string, ActiveAgentState>;
  }>({ topicId: null, agents: [], states: {} });
  const [topicQueue, setTopicQueue] = useState<TopicQueueSnapshot | null>(null);
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  const [workbenchByTopic, setWorkbenchByTopic] = useState<Record<string, TopicWorkbench>>(
    () => readWorkbenchStore(),
  );
  const workbenchByTopicRef = useRef<Record<string, TopicWorkbench>>(workbenchByTopic);
  workbenchByTopicRef.current = workbenchByTopic;

  const applyTopicWorkbench = useCallback(
    (
      topicId: string,
      updater: (curr: TopicWorkbench) => TopicWorkbench,
      persist = true,
    ) => {
      const existed = topicId in workbenchByTopicRef.current;
      const curr = workbenchByTopicRef.current[topicId] ?? EMPTY_TOPIC_WORKBENCH;
      const next = updater(curr);
      if (next !== curr) {
        const merged = { ...workbenchByTopicRef.current, [topicId]: next };
        workbenchByTopicRef.current = merged;
        setWorkbenchByTopic(merged);
      }
      if (persist && (next !== curr || existed)) writeTopicWorkbench(topicId, next);
    },
    [],
  );

  const selectWorkbenchTab = useCallback(
    (topicId: string, tabId?: string) => {
      applyTopicWorkbench(topicId, (curr) => selectTab(curr, tabId));
    },
    [applyTopicWorkbench],
  );

  const closeWorkbenchTab = useCallback(
    (topicId: string, tabId: string) => {
      const tab = workbenchByTopicRef.current[topicId]?.tabs.find(t => t.id === tabId);
      if (tab?.kind === "browser" && !tab.pinned) void browserCommand("destroy", tabId).catch(console.error);
      applyTopicWorkbench(topicId, (curr) => closeTab(curr, tabId));
    },
    [applyTopicWorkbench],
  );

  const toggleWorkbenchTabPin = useCallback(
    (topicId: string, tabId: string) => {
      applyTopicWorkbench(topicId, (curr) => toggleTabPinned(curr, tabId));
      const tab = workbenchByTopicRef.current[topicId]?.tabs.find(t => t.id === tabId);
      if (tab?.kind === "browser") void browserCommand("state", tabId, { pinned: tab.pinned }).catch(console.error);
    },
    [applyTopicWorkbench],
  );

  const removeTopicWorkbenchState = useCallback((topicId: string) => {
    if (topicId in workbenchByTopicRef.current) {
      const merged = { ...workbenchByTopicRef.current };
      for (const tab of merged[topicId].tabs) {
        if (tab.kind === "browser") void browserCommand("destroy", tab.id).catch(console.error);
      }
      delete merged[topicId];
      workbenchByTopicRef.current = merged;
      setWorkbenchByTopic(merged);
    }
    removeTopicWorkbench(topicId);
  }, []);

  const [quotaTarget, setQuotaTarget] = useState<string>();
  const [settingsProvider, setSettingsProvider] = useState<import("./lib/api").ProviderFocus>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab>("general");
  const [settingsPluginId, setSettingsPluginId] = useState<string>();
  const openPreviewPlugins = (fileName: string) => {
    setSettingsPluginId(/\.(docx|pptx|xlsx)$/i.test(fileName) ? "genoffice" : undefined);
    setSettingsInitialTab("plugins");
    setSettingsOpen(true);
  };
  const [settingsMemberId, setSettingsMemberId] = useState<string>();
  const [settingsFocusMemberAdd, setSettingsFocusMemberAdd] = useState(false);
  const cliUpdateView = useSyncExternalStore(
    subscribeCLIUpdateState,
    getCLIUpdateState,
    getCLIUpdateState,
  );
  const cliUpdatableCount = getCLIUpdateBadgeCount(cliUpdateView);
  const [loginRequest, setLoginRequest] = useState<HarnessLoginRequest | null>(null);
  const [harnessesRefreshTick, setHarnessesRefreshTick] = useState(0);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>([]);

  useEffect(() => {
    let cancelled = false;
    const force = harnessesRefreshTick > 0;
    void fetchCached(VIEW_CACHE_KEYS.harnesses, () => api.listHarnesses(force), { force })
      .then((list) => {
        if (cancelled) return;
        syncDetectedHarnesses(list);
        setHarnesses(list);
      })
      .catch(() => {
        // Fallback options inside ModelPickerPopover/TopicEffortPicker still apply on transient errors.
      });
    return () => {
      cancelled = true;
    };
  }, [harnessesRefreshTick]);
  const promptedAuthMsgIdsRef = useRef<Set<string>>(new Set());
  const [fsReconnectTick, setFsReconnectTick] = useState(0);
  const fsTreeListenerRef = useRef<((listing: TreeListing) => void) | null>(null);
  const watchClientId = useMemo(
    () => (activeTopicId ? makeWatchClientId() : ""),
    [activeTopicId],
  );
  const subscribeFSTree = useCallback((listener: (listing: TreeListing) => void) => {
    fsTreeListenerRef.current = listener;
    return () => {
      if (fsTreeListenerRef.current === listener) {
        fsTreeListenerRef.current = null;
      }
    };
  }, []);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchTarget, setSearchTarget] = useState<string | null>(null);
  const [searchInitialQuery, setSearchInitialQuery] = useState("");
  const [readingWidth, setReadingWidth] = useState(() => readSavedPaneWidth(CHAT_WIDTH_SPEC));
  const [focusMessageId, setFocusMessageId] = useState<string | null>(null);
  const [worktreeRepos, setWorktreeRepos] = useState<ProjectWorktrees[]>([]);
  const [worktreesLoading, setWorktreesLoading] = useState(false);
  const [browseWorktree, setBrowseWorktree] = useState<BrowsingWorktree | null>(null);
  const worktreeRefreshTimerRef = useRef<number | null>(null);
  const worktreeTopicRef = useRef<string | null>(null);

  const loadWorktrees = useCallback(async (topicId: string | null, silent = false) => {
    if (!topicId) {
      setWorktreeRepos([]);
      return;
    }
    worktreeTopicRef.current = topicId;
    if (!silent) setWorktreesLoading(true);
    try {
      const repos = await api.getTopicWorktrees(topicId);
      if (worktreeTopicRef.current === topicId) {
        setWorktreeRepos(repos);
      }
    } catch {
      // keep last known worktree snapshot on transient errors
    } finally {
      if (!silent && worktreeTopicRef.current === topicId) {
        setWorktreesLoading(false);
      }
    }
  }, []);

  const scheduleWorktreeRefresh = useCallback(
    (topicId: string | null) => {
      if (!topicId) return;
      if (worktreeRefreshTimerRef.current !== null) {
        window.clearTimeout(worktreeRefreshTimerRef.current);
      }
      worktreeRefreshTimerRef.current = window.setTimeout(() => {
        worktreeRefreshTimerRef.current = null;
        void loadWorktrees(topicId, true);
      }, 450);
    },
    [loadWorktrees],
  );

  useEffect(() => {
    return () => {
      if (worktreeRefreshTimerRef.current !== null) {
        window.clearTimeout(worktreeRefreshTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const sidebarMaxWidth = getEffectiveSidebarMaxWidth(viewportWidth);
  const effectiveSidebarWidth = clampPaneWidth(
    sidebarWidthPref,
    SIDEBAR_WIDTH_SPEC,
    sidebarMaxWidth,
  );
  const sceneMaxWidth = getEffectiveSceneMaxWidth(viewportWidth, effectiveSidebarWidth);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchInitialQuery("");
        setSearchOpen((prev) => !prev);
        return;
      }
      if (
        (e.metaKey || e.ctrlKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "b" &&
        supportsDesktopQuickBrowser()
      ) {
        e.preventDefault();
        void openQuickBrowserLink();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    localStorage.setItem("clowder-theme", themePref);
    const apply = () => {
      const resolved =
        themePref === "system"
          ? window.matchMedia("(prefers-color-scheme: dark)").matches
            ? "dark"
            : "light"
          : themePref;
      document.documentElement.dataset.theme = resolved;
      const shellHex = getComputedStyle(document.documentElement).getPropertyValue("--shell").trim();
      void syncDesktopWindowAppearance(resolved === "dark", shellHex);
    };
    apply();
    if (themePref !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themePref, uiStyle]);

  useEffect(() => { if (pluginNavKey && !activeSidebarSlot) setPluginNavKey(null); }, [pluginNavKey, activeSidebarSlot]);
  useLayoutEffect(() => { if (pluginNavKey && (worksOpen || libraryOpen || usageOpen || dataOpen || schedulesOpen || friendsOpen || creatingNewTopic)) setPluginNavKey(null); }, [pluginNavKey, worksOpen, libraryOpen, usageOpen, dataOpen, schedulesOpen, friendsOpen, creatingNewTopic]);
  useEffect(() => {
    if (searchOpen || settingsOpen) setInboxOpen(false);
  }, [searchOpen, settingsOpen]);

  useEffect(() => {
    writeCachedUIStyle(uiStyle);
    document.documentElement.dataset.uiStyle = uiStyle;
  }, [uiStyle]);

  useEffect(() => {
    writeCachedLocale(localePref, resolvedLocale, "local");
    syncDocumentLang(resolvedLocale);
  }, [localePref, resolvedLocale]);

  const applyUIStyleSnapshot = useCallback((snap: UIStyleSnapshot) => {
    if (snap.style) {
      setUIStyle(snap.style);
    }
    if (snap.locale !== undefined) {
      setLocalePref(normalizeLocalePref(snap.locale));
    }
    if (snap.resolvedLocale !== undefined) {
      setResolvedLocale(normalizeResolvedLocale(snap.resolvedLocale));
    }
    if (snap.presets?.length) {
      setCatPresets(snap.presets);
    }
    if (snap.agents) {
      setAgents(snap.agents);
    }
  }, []);

  const refreshUIStyle = useCallback(async () => {
    try {
      const snap = await api.getUIStyle();
      applyUIStyleSnapshot(snap);
    } catch {
      // keep cached fallback
    }
  }, [applyUIStyleSnapshot]);

  const handleChangeUIStyle = useCallback(
    async (next: UIStyle) => {
      const snap = await api.setUIStyle(next);
      applyUIStyleSnapshot(snap);
    },
    [applyUIStyleSnapshot],
  );

  const handleChangeLocale = useCallback(
    async (next: LocalePref) => {
      const snap = await api.setLocale(next);
      applyUIStyleSnapshot(snap);
    },
    [applyUIStyleSnapshot],
  );

  const uiStyleCtxValue = useMemo(
    () => ({ uiStyle, presets: catPresets }),
    [uiStyle, catPresets],
  );

  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localePref, resolvedLocale),
    [localePref, resolvedLocale],
  );

  const refreshAgents = useCallback(async (nextAgents?: Agent[]) => {
    if (nextAgents) {
      setAgents(nextAgents);
      return;
    }
    setAgents(await api.listAgents());
  }, []);

  const applyGroups = useCallback((result: Project | import("./lib/api").GroupResult) => {
    const project = "project" in result ? result.project : result;
    const changes = new Map(("updatedTopics" in result ? result.updatedTopics : []).map(t => [t.topicId, t.groupName]));
    setProjects(prev => prev.map(p => p.id === project.id ? project : p));
    const update = (list: Topic[]) => list.map(t => t.projects[0]?.id === project.id
      ? {...t, projects: [project, ...t.projects.slice(1)], groupName: changes.get(t.id) ?? t.groupName}
      : t);
    setTopics(update);
    setArchivedTopics(update);
  }, []);

  const refreshProjects = useCallback(async () => {
    setProjects(await api.listProjects());
  }, []);

  const refreshWorks = useCallback(async () => {
    const res = await api.listWorks();
    setWorks(res.works ?? []);
  }, []);

  const refreshCommonsCount = useCallback(async (force = false) => {
    const seq = ++commonsCountReqSeqRef.current;
    try {
      const ov = await fetchCached(
        VIEW_CACHE_KEYS.commonsOverview,
        () => api.getCommonsOverview(),
        { force },
      );
      if (seq !== commonsCountReqSeqRef.current) return;
      setCommonsTableCount(ov.tables.length);
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshSchedules = useCallback(async () => {
    try {
      const res = await api.listSchedules();
      setSchedules(res.schedules ?? []);
      setPaseoAvailable(res.paseoAvailable ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const refreshInbox = useCallback(async () => {
    try {
      const snap = await api.getInbox();
      setPendingApprovals(snap.pendingApprovals ?? []);
      setHandledApprovals(snap.handledApprovals ?? []);
    } catch {
      // ignore transient errors
    }
  }, []);

  const upsertApproval = useCallback((a: Approval) => {
    if (a.status === "pending") {
      setPendingApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)]);
      setHandledApprovals((prev) => prev.filter((item) => item.id !== a.id));
    } else {
      setPendingApprovals((prev) => prev.filter((item) => item.id !== a.id));
      setHandledApprovals((prev) => [a, ...prev.filter((item) => item.id !== a.id)].slice(0, 100));
    }
  }, []);

  const approvalsById = useMemo(() => {
    const map = new Map<string, Approval>();
    for (const a of topicApprovals) map.set(a.id, a);
    for (const a of handledApprovals) map.set(a.id, a);
    for (const a of pendingApprovals) map.set(a.id, a);
    return map;
  }, [topicApprovals, pendingApprovals, handledApprovals]);

  const [windowFixed, setWindowFixed] = useState(false);
  const [windowFocused, setWindowFocused] = useState<boolean>(() => {
    if (typeof document === "undefined") return true;
    if (isDesktopApp()) return document.visibilityState === "visible";
    return document.visibilityState === "visible" && document.hasFocus();
  });
  const windowFocusedRef = useRef<boolean>(windowFocused);
  windowFocusedRef.current = windowFocused;

  useEffect(() => {
    if (isDesktopApp()) {
      let nativeFocused = true;
      const sync = () => {
        setWindowFocused(nativeFocused && document.visibilityState === "visible");
      };
      void fetchDesktopWindowState().then((st) => {
        if (!st) return;
        setWindowFixed(st.maximised || st.fullscreen);
        nativeFocused = st.focused;
        sync();
      });
      const unsub = subscribeDesktopWindowState((st) => {
        setWindowFixed(st.maximised || st.fullscreen);
        nativeFocused = st.focused;
        sync();
      });
      const onVis = () => sync();
      document.addEventListener("visibilitychange", onVis);
      return () => {
        unsub();
        document.removeEventListener("visibilitychange", onVis);
      };
    }
    const sync = () => {
      setWindowFocused(document.visibilityState === "visible" && document.hasFocus());
    };
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  const inboxPendingCount = useMemo(
    () => buildInboxPendingEntries(pendingApprovals, topics).length,
    [pendingApprovals, topics],
  );

  const viewingActiveChat = Boolean(
    activeTopicId &&
    !creatingNewTopic &&
    !worksOpen &&
    !libraryOpen &&
    !usageOpen &&
    !dataOpen &&
    !schedulesOpen &&
    !friendsOpen &&
    !pluginNavKey,
  );
  const activeViewedTopicId = windowFocused && viewingActiveChat ? activeTopicId : null;

  const unreadBadgeCount = useMemo(
    () => countUnreadBadgeTopics(pendingApprovals, topics, { activeViewedTopicId }),
    [pendingApprovals, topics, activeViewedTopicId],
  );

  const desktopBadgeCount = notificationPrefs.desktopBadgeEnabled ? unreadBadgeCount : 0;
  const [badgeFailed, setBadgeFailed] = useState(false);
  const [badgeRetry, setBadgeRetry] = useState(0);
  useEffect(() => {
    if (!isDesktopApp()) return;
    let current = true;
    void setDesktopBadgeCount(desktopBadgeCount).then((ok) => {
      if (current) setBadgeFailed(!ok);
    });
    return () => { current = false; };
  }, [desktopBadgeCount, badgeRetry]);

  useEffect(() => {
    document.title = formatDocumentTitleWithBadge(unreadBadgeCount);
    if (isDesktopApp()) return;
    const nav = navigator as Navigator & {
      setAppBadge?: (count?: number) => Promise<void>;
      clearAppBadge?: () => Promise<void>;
    };
    if (unreadBadgeCount > 0) {
      void nav.setAppBadge?.(unreadBadgeCount)?.catch(() => {});
    } else {
      void nav.clearAppBadge?.()?.catch(() => {});
    }
  }, [unreadBadgeCount]);

  const topicPendingCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const a of pendingApprovals) {
      if (a.status === "pending") {
        map.set(a.topicId, (map.get(a.topicId) ?? 0) + 1);
      }
    }
    return map;
  }, [pendingApprovals]);

  const upsertWork = useCallback((w: Work) => {
    setWorks((prev) => {
      const rest = prev.filter((item) => item.id !== w.id);
      return [w, ...rest];
    });
  }, []);

  const removeWork = useCallback((workId: string) => {
    setWorks((prev) => prev.filter((item) => item.id !== workId));
    setActiveWorkId((curr) => (curr === workId ? null : curr));
  }, []);

  useEffect(() => {
    persistTopicSelection({ activeTopicId, creatingNewTopic });
  }, [activeTopicId, creatingNewTopic]);

  useEffect(() => {
    saveNotificationPrefs(notificationPrefs);
  }, [notificationPrefs]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== NOTIFICATION_PREFS_KEY || !e.newValue) return;
      try {
        setNotificationPrefs(normalizeNotificationPrefs(JSON.parse(e.newValue)));
      } catch {
        // ignore malformed storage sync
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => installAudioUnlocker(), []);
  useEffect(() => installDesktopExternalLinkInterceptor(tryQuickBrowser), []);

  useEffect(() => {
    void api
      .getHealth()
      .then((h) => {
        if (h.os) setHostOS(h.os);
      })
      .catch(() => {
        // fallback to client navigator platform
      });
  }, []);

  useEffect(() => {
    let urgentCount = 0;
    let hasError = false;
    for (const t of topics) {
      if (t.archived) continue;
      if (t.status === "needs_reply" || t.status === "error") {
        urgentCount++;
        if (t.status === "error") hasError = true;
      }
    }
    updateBrowserAttentionBadge(
      urgentCount,
      hasError,
      getStyleCopy(uiStyle, resolvedLocale).brandTitle,
    );
  }, [topics, uiStyle]);

  const refreshTopics = useCallback(async () => {
    try {
      const [list, archivedList] = await Promise.all([
        api.listTopics(),
        api.listTopics({ archived: "only" }).catch(() => [] as Topic[]),
      ]);
      const map = new Map<string, Topic>();
      for (const t of list) {
        map.set(t.id, t);
        if (t.needsReplyNote) {
          lastPingNoteByTopicRef.current.set(t.id, t.needsReplyNote.trim());
        } else {
          lastPingNoteByTopicRef.current.delete(t.id);
        }
      }
      knownTopicsRef.current = map;
      initialTopicsSeededRef.current = true;
      setTopics(list);
      setArchivedTopics(archivedList);
      setActiveTopicId((prev) => {
        if (prev) return prev;
        if (creatingNewTopicRef.current) return null;
        return list[0]?.id ?? null;
      });
      setTopicsLoaded(true);
    } catch {
      // Keep topicsLoaded unchanged on transient startup/restart errors so we never
      // discard a restored activeTopicId before the backend finishes coming up.
    }
  }, []);

  const openTopicById = useCallback((id: string) => {
    if (manuallyUnreadTopicIdRef.current !== null) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
    setInboxOpen(false);
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setPluginNavKey(null);
    setCreatingNewTopic(false);
    setRefPickerOpen(false);
    setActiveTopicId(id);
  }, []);

  function handleMigrationStarted(topic: Topic) {
    updateKnownTopic(topic);
    setSettingsOpen(false);
    openTopicById(topic.id);
    void refreshTopics();
  }

  const openWorkLibrary = useCallback((workId?: string | null, version?: number | null) => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setRefPickerOpen(false);
    setLibraryOpen(false);
    setWorksOpen(true);
    setActiveWorkId(workId ?? null);
    setActiveWorkVersion(version ?? null);
  }, []);

  const openLibraryView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    setRefPickerOpen(false);
    setWorksOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setLibraryOpen(true);
  }, []);

  const openUsageView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    setRefPickerOpen(false);
    setWorksOpen(false);
    setLibraryOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setUsageOpen(true);
  }, []);

  const openDataView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    setRefPickerOpen(false);
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setDataOpen(true);
  }, []);
  const consumeMemoryFocus = useCallback(() => setMemoryFocusTick(0), []);
  const openLibraryMemory = useCallback(() => {
    setMemoryFocusTick((n) => n + 1);
    openDataView();
  }, [openDataView]);
  const openMemberSettings = useCallback((id?: string) => {
    setSettingsMemberId(id);
    setSettingsInitialTab("members");
    setSettingsFocusMemberAdd(!id);
    setSettingsOpen(true);
  }, []);

  const openSchedulesView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    setRefPickerOpen(false);
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setFriendsOpen(false);
    setSchedulesOpen(true);
    void refreshSchedules();
  }, [refreshSchedules]);

  const refreshFriends = useCallback(async () => {
    try {
      const snap = await api.getFriends();
      setFriendsSnapshot(snap);
    } catch {
      // keep previous friends state if unavailable
    }
  }, []);

  const openFriendsView = useCallback(() => {
    setInboxOpen(false);
    setCreatingNewTopic(false);
    setRefPickerOpen(false);
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(true);
    void refreshFriends();
  }, [refreshFriends]);

  const toggleInboxDrawer = useCallback(() => {
    setInboxOpen((prev) => {
      const next = !prev;
      if (next) {
        void refreshInbox();
      }
      return next;
    });
  }, [refreshInbox]);

  const handleQuoteWork = useCallback(
    (w: Work, ver: WorkVersion) => {
      const refToken = workQuote(w, ver.version);
      if (!refToken) return;
      if (w.topicId) {
        insertDraftInlineTokens(w.topicId, [refToken]);
        openTopicById(w.topicId);
        setFocusComposerTick((t) => t + 1);
      } else {
        insertDraftInlineTokens(NEW_TOPIC_DRAFT_KEY, [refToken]);
        setWorksOpen(false);
        setLibraryOpen(false);
        setDataOpen(false);
        setSchedulesOpen(false);
        setFriendsOpen(false);
        setCreatingNewTopic(true);
        setNewTopicFocusTick((t) => t + 1);
      }
    },
    [openTopicById],
  );

  const showArchiveToast = useCallback((topicIds: string[], label: string) => {
    if (archiveToastTimerRef.current !== null) {
      window.clearTimeout(archiveToastTimerRef.current);
    }
    setArchiveToast({ topicIds, label });
    archiveToastTimerRef.current = window.setTimeout(() => {
      setArchiveToast(null);
      archiveToastTimerRef.current = null;
    }, 5500);
  }, []);

  useEffect(() => {
    return () => {
      if (archiveToastTimerRef.current !== null) {
        window.clearTimeout(archiveToastTimerRef.current);
      }
    };
  }, []);

  const refreshCompanion = useCallback(async () => {
    try {
      const snap = await api.getCompanion();
      setCompanion(snap);
    } catch {
      // keep previous companion state if unavailable
    }
  }, []);

  useEffect(() => {
    void refreshUIStyle();
    void refreshAgents();
    void refreshProjects();
    void refreshTopics();
    void refreshWorks();
    void refreshCommonsCount();
    void refreshSchedules();
    void refreshInbox();
    void refreshCompanion();
  }, [refreshUIStyle, refreshAgents, refreshProjects, refreshTopics, refreshWorks, refreshCommonsCount, refreshSchedules, refreshInbox, refreshCompanion]);

  useEffect(() => {
    return () => {
      if (commonsPulseTimerRef.current !== null) {
        window.clearTimeout(commonsPulseTimerRef.current);
      }
    };
  }, []);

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

  useEffect(() => {
    const dispatcher = new NotificationDispatcher((alert) => {
      if (alert.kind === "work" && alert.workId) {
        openWorkLibrary(alert.workId, alert.workVersion ?? null);
        return;
      }
      if (alert.topicId) {
        openTopicById(alert.topicId);
        setSceneExpanded(false);
      }
    });
    dispatcherRef.current = dispatcher;
    return () => {
      dispatcher.destroy();
      if (dispatcherRef.current === dispatcher) {
        dispatcherRef.current = null;
      }
    };
  }, [openTopicById, openWorkLibrary]);

  useEffect(() => {
    const syncNativePerm = () => {
      if (document.visibilityState === "visible") {
        void refreshDesktopPermissionState();
      }
    };
    window.addEventListener("focus", syncNativePerm);
    document.addEventListener("visibilitychange", syncNativePerm);
    return () => {
      window.removeEventListener("focus", syncNativePerm);
      document.removeEventListener("visibilitychange", syncNativePerm);
    };
  }, []);

  useEffect(() => {
    if (!activeTopicId || worksOpen || libraryOpen || usageOpen || dataOpen || schedulesOpen || friendsOpen || creatingNewTopic) return;
    dispatcherRef.current?.clearTopicPopup(activeTopicId);
    const onFocus = () => {
      if (document.visibilityState === "visible") {
        dispatcherRef.current?.clearTopicPopup(activeTopicId);
      }
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [activeTopicId, worksOpen, libraryOpen, usageOpen, dataOpen, schedulesOpen, friendsOpen, creatingNewTopic]);

  // Keep sidebar status & unread counts fresh across all background topics.
  useEffect(() => {
    let sawDisconnectBeforeFirstReady = false;
    const syncAfterReconnect = () => {
      void refreshUIStyle();
      void refreshAgents();
      void refreshProjects();
      void refreshTopics();
      void refreshWorks();
      deleteCachedByPrefix(VIEW_CACHE_KEYS.commonsRowsPrefix);
      void refreshCommonsCount(true);
      void refreshSchedules();
      void refreshInbox();
      void refreshCompanion();
      setCommonsRevision((n) => n + 1);
    };
    return subscribeGlobalEvents({
      onReady: () => {
        if (sawDisconnectBeforeFirstReady) {
          sawDisconnectBeforeFirstReady = false;
          syncAfterReconnect();
        }
      },
      onDisconnect: () => {
        sawDisconnectBeforeFirstReady = true;
      },
      onReconnect: () => {
        sawDisconnectBeforeFirstReady = false;
        syncAfterReconnect();
      },
      onUIStyleChanged: (snap) => {
        applyUIStyleSnapshot(snap);
        if (!snap.agents) {
          void refreshAgents();
        }
        if (!snap.presets?.length) {
          void refreshUIStyle();
        }
      },
      onCompanionUpdated: (snap) => {
        setCompanion(snap);
      },
      onFriendsUpdated: (snap) => {
        setFriendsSnapshot(snap);
      },
      onGroupsChanged: applyGroups,
      onAgentsChanged: ({ agents: nextAgents }) => {
        if (nextAgents) {
          setAgents(nextAgents);
        } else {
          void refreshAgents();
        }
      },
      onPluginsUpdated: ({ presets }) => {
        if (presets && presets.length > 0) {
          setCatPresets(presets);
        } else {
          void refreshUIStyle();
        }
        setHarnessesRefreshTick((n) => n + 1);
        void refreshAgents();
      },
      onTopicUpdated: (updated) => {
        if (initialTopicsSeededRef.current) {
          const prev = knownTopicsRef.current.get(updated.id);
          const stopUntil = suppressedStopUntilRef.current.get(updated.id) ?? 0;
          const suppressedStop = stopUntil > Date.now();
          if (!suppressedStop && stopUntil > 0) {
            suppressedStopUntilRef.current.delete(updated.id);
          }
          const alert = detectTopicAlert(prev, updated, {
            suppressedStop,
            lastPingNote: lastPingNoteByTopicRef.current.get(updated.id),
          });
          const trimmedPingNote = (updated.needsReplyNote ?? "").trim();
          if (trimmedPingNote) {
            lastPingNoteByTopicRef.current.set(updated.id, trimmedPingNote);
          } else {
            lastPingNoteByTopicRef.current.delete(updated.id);
          }
          if (alert) {
            dispatcherRef.current?.dispatch(
              alert,
              notificationPrefsRef.current,
              getCurrentFocusContext(),
            );
          }
        }
        knownTopicsRef.current.set(updated.id, updated);

        if (updated.archived) {
          setTopics((prev) => prev.filter((t) => t.id !== updated.id));
          setArchivedTopics((prev) => {
            const exists = prev.some((t) => t.id === updated.id);
            if (!exists) return [updated, ...prev];
            return prev.map((t) => (t.id === updated.id ? updated : t));
          });
          setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
        } else {
          setArchivedTopics((prev) => prev.filter((t) => t.id !== updated.id));
          setTopics((prev) => upsertActiveTopic(prev, updated));
          setExternalTopic((prev) => (prev?.id === updated.id ? null : prev));
        }
        if (worktreeTopicRef.current) {
          scheduleWorktreeRefresh(worktreeTopicRef.current);
        }
      },
      onTopicsReordered: ({ topics: reordered }) => {
        if (!Array.isArray(reordered)) return;
        for (const t of reordered) {
          knownTopicsRef.current.set(t.id, t);
        }
        setTopics(reordered);
      },
      onTopicDeleted: ({ topicId }) => {
        knownTopicsRef.current.delete(topicId);
        lastPingNoteByTopicRef.current.delete(topicId);
        suppressedStopUntilRef.current.delete(topicId);
        deleteTopicScrollSnapshot(topicId);
        deleteTopicDraft(topicId);
        setTopics((prev) => {
          const next = prev.filter((t) => t.id !== topicId);
          setActiveTopicId((curr) => (curr === topicId ? next[0]?.id ?? null : curr));
          return next;
        });
        setArchivedTopics((prev) => prev.filter((t) => t.id !== topicId));
        setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
      },
      onWorkPublished: (work) => {
        upsertWork(work);
        if (initialTopicsSeededRef.current) {
          const topicTitle = work.topicId ? knownTopicsRef.current.get(work.topicId)?.title : undefined;
          const alert = detectWorkAlert(work, topicTitle);
          dispatcherRef.current?.dispatch(
            alert,
            notificationPrefsRef.current,
            getCurrentFocusContext(),
          );
        }
      },
      onWorkUpdated: (work) => {
        upsertWork(work);
      },
      onWorkDeleted: ({ id }) => {
        removeWork(id);
      },
      onCommonsChanged: () => {
        deleteCachedByPrefix(VIEW_CACHE_KEYS.commonsRowsPrefix);
        setCommonsRevision((n) => n + 1);
        void refreshCommonsCount(true);
        setCommonsJustUpdated(true);
        if (commonsPulseTimerRef.current !== null) {
          window.clearTimeout(commonsPulseTimerRef.current);
        }
        commonsPulseTimerRef.current = window.setTimeout(() => {
          setCommonsJustUpdated(false);
          commonsPulseTimerRef.current = null;
        }, 2600);
      },
      onSchedulesChanged: () => {
        setSchedulesRevision((n) => n + 1);
        void refreshSchedules();
      },
      onApprovalUpdated: (a) => {
        upsertApproval(a);
      },
    });
  }, [refreshUIStyle, refreshAgents, refreshProjects, refreshTopics, refreshWorks, refreshCommonsCount, refreshSchedules, refreshInbox, upsertWork, removeWork, upsertApproval, scheduleWorktreeRefresh, getCurrentFocusContext]);

  // Load topic metadata directly when viewing an archived topic (not in active sidebar list).
  useEffect(() => {
    if (!activeTopicId || creatingNewTopic || !topicsLoaded) return;
    if (topics.some((t) => t.id === activeTopicId)) {
      setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
      return;
    }
    if (externalTopicRef.current?.id === activeTopicId) return;
    let cancelled = false;
    void api
      .getTopic(activeTopicId)
      .then((res) => {
        if (cancelled) return;
        if (res.topic.archived) {
          setExternalTopic(res.topic);
        } else {
          setExternalTopic(null);
          setTopics((prev) => upsertActiveTopic(prev, res.topic));
        }
      })
      .catch((err) => {
        if (cancelled) return;
        // Only fall back when the topic is confirmed gone (404); transient restart/network
        // errors must not wipe the restored activeTopicId.
        if (err instanceof ApiError && err.status === 404) {
          setExternalTopic((prev) => (prev?.id === activeTopicId ? null : prev));
          setActiveTopicId((curr) => {
            if (curr !== activeTopicId) return curr;
            return topicsRef.current.find((t) => t.id !== activeTopicId)?.id ?? null;
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeTopicId, creatingNewTopic, topics, topicsLoaded]);

  const [manuallyUnreadTopicId, setManuallyUnreadTopicId] = useState<string | null>(null);
  const manuallyUnreadTopicIdRef = useRef<string | null>(null);
  const [extraTopicTitles, setExtraTopicTitles] = useState<Record<string, string>>({});
  const fetchedTopicTitleIdsRef = useRef<Set<string>>(new Set());

  const topicTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const [id, title] of Object.entries(extraTopicTitles)) {
      if (title) map.set(id, title);
    }
    for (const t of archivedTopics) {
      if (t.title) map.set(t.id, t.title);
    }
    for (const t of topics) {
      if (t.title) map.set(t.id, t.title);
    }
    if (externalTopic?.title) {
      map.set(externalTopic.id, externalTopic.title);
    }
    return map;
  }, [extraTopicTitles, archivedTopics, topics, externalTopic]);

  const ensureTopicTitles = useCallback((ids: readonly string[]) => {
    for (const rawId of ids) {
      const id = rawId.trim();
      if (!id || fetchedTopicTitleIdsRef.current.has(id)) continue;
      fetchedTopicTitleIdsRef.current.add(id);
      void api
        .getTopic(id)
        .then((res) => {
          const title = res.topic?.title?.trim();
          if (title) {
            setExtraTopicTitles((prev) => (prev[id] === title ? prev : { ...prev, [id]: title }));
          }
        })
        .catch(() => {
          // keep marked as attempted so missing/deleted topic IDs never refetch in a loop
        });
    }
  }, []);

  const loopTitles = useMemo(() => {
    const map = new Map<string, string>();
    for (const lp of companion?.loops ?? []) {
      const title = lp.title?.trim();
      if (title) map.set(lp.id, title);
    }
    return map;
  }, [companion?.loops]);

  const handleSelectCompanionLoop = useCallback(
    (loopId: string) => {
      const dailyTopicId = companion?.config.topicId;
      if (dailyTopicId && activeTopicIdRef.current !== dailyTopicId) {
        openTopicById(dailyTopicId);
      }
      setCompanionPanelOpen(true);
      setFocusCompanionLoopId(loopId);
    },
    [companion?.config.topicId, openTopicById],
  );

  const handleOpenCompanionSettings = useCallback(() => {
    setSettingsOpen(false);
    setCompanionPanelOpen(true);
    setFocusCompanionRhythm(true);
    void (async () => {
      let snap = companion;
      if (!snap || !snap.config.topicId) {
        try {
          snap = await api.getCompanion();
          setCompanion(snap);
        } catch {
          return;
        }
      }
      const tid = snap.config.topicId;
      if (!tid) return;
      if (!topicsRef.current.some((t) => t.id === tid)) {
        await refreshTopics();
      }
      openTopicById(tid);
    })();
  }, [companion, refreshTopics, openTopicById]);

  const handleOrganizeCompanion = useCallback(async () => {
    if (companion?.organizing) return;
    setCompanion((prev) => (prev ? { ...prev, organizing: true } : prev));
    try {
      await api.organizeCompanion(true);
    } catch (e) {
      api
        .getCompanion()
        .then((next) => setCompanion(next))
        .catch(() => {});
      throw e;
    }
  }, [companion?.organizing]);

  const handleEnableCompanionAutoOrganize = useCallback(async () => {
    const next = await api.updateCompanionConfig({ autoOrganize: true });
    setCompanion(next);
  }, []);

  const topicLinkCtxValue = useMemo(
    () => ({
      topicTitles,
      onSelectTopic: openTopicById,
      onEnsureTopicTitles: ensureTopicTitles,
      loopTitles,
      onSelectLoop: companion ? handleSelectCompanionLoop : undefined,
    }),
    [topicTitles, openTopicById, ensureTopicTitles, loopTitles, companion, handleSelectCompanionLoop],
  );

  const handleMarkTopicUnread = useCallback(async (t: Topic) => {
    if (t.id === activeTopicIdRef.current) {
      manuallyUnreadTopicIdRef.current = t.id;
      setManuallyUnreadTopicId(t.id);
    }
    try {
      const updated = await api.markTopicUnread(t.id);
      setTopics((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch {
      if (manuallyUnreadTopicIdRef.current === t.id) {
        manuallyUnreadTopicIdRef.current = null;
        setManuallyUnreadTopicId(null);
      }
    }
  }, []);

  const handleMarkTopicRead = useCallback(async (t: Topic) => {
    if (manuallyUnreadTopicIdRef.current === t.id) {
      manuallyUnreadTopicIdRef.current = null;
      setManuallyUnreadTopicId(null);
    }
    try {
      const updated = await api.markTopicRead(t.id);
      setTopics((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch {
      // ignore transient read-sync errors
    }
  }, []);

  const markReadIfVisible = useCallback(
    (topicId: string, upToSeq?: number) => {
      if (manuallyUnreadTopicIdRef.current === topicId) return;
      const ctx = getCurrentFocusContext();
      if (!ctx.windowFocused || ctx.viewedTopicId !== topicId) return;
      void api
        .markTopicRead(topicId, upToSeq)
        .then((updated) => {
          setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
        })
        .catch(() => {
          // ignore transient read-sync errors
        });
    },
    [getCurrentFocusContext],
  );

  useEffect(() => {
    if (!activeTopicId) {
      setTopicMessages({ topicId: null, items: [], loaded: false });
      setTopicActive({ topicId: null, agents: [], states: {} });
      setTopicQueue(null);
      return;
    }
    const topicId = activeTopicId;
    let cancelled = false;
    let fetchedOnce = false;
    let syncToken = 0;
    let activeSync: { token: number; events: TopicStreamEvent[] } | null = {
      token: 0,
      events: [],
    };

    const topicCacheKey = `${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`;
    const cachedTopic = getCached<{
      items: Message[];
      activeAgents: string[];
      activeAgentStates?: Record<string, ActiveAgentState>;
    }>(topicCacheKey);
    const topicMeta =
      topicsRef.current.find((t) => t.id === topicId) ??
      (externalTopicRef.current?.id === topicId ? externalTopicRef.current : null);
    const initialActiveAgents =
      topicMeta?.activeAgentIds !== undefined
        ? topicMeta.activeAgentIds
        : topicMeta?.status === "working"
          ? (cachedTopic?.activeAgents ?? [])
          : [];
    const initialActiveStates =
      initialActiveAgents.length > 0 ? (cachedTopic?.activeAgentStates ?? {}) : {};
    setTopicMessages((prev) => {
      if (prev.topicId === topicId) return prev;
      if (cachedTopic) {
        return { topicId, items: cachedTopic.items, loaded: true };
      }
      return { topicId, items: [], loaded: false };
    });
    setTopicActive((prev) =>
      prev.topicId === topicId
        ? prev
        : { topicId, agents: initialActiveAgents, states: initialActiveStates },
    );
    setTopicQueue((prev) => (prev?.topicId === topicId ? prev : null));

    const syncMessagesSnapshot = async (): Promise<boolean> => {
      const token = ++syncToken;
      const priorEvents = activeSync && activeSync.token === 0 ? activeSync.events : [];
      activeSync = { token, events: priorEvents };
      try {
        const msgRes = await api.listMessages(topicId);
        if (cancelled || activeTopicIdRef.current !== topicId) return false;
        const buffered = activeSync && activeSync.token === token ? activeSync.events : [];
        if (activeSync && activeSync.token === token) {
          activeSync = null;
        }
        const items = reconcileTopicMessagesSnapshot(msgRes.messages, buffered);
        const nextStates = msgRes.activeAgentStates ?? {};
        setCached(
          topicCacheKey,
          { items, activeAgents: msgRes.activeAgents, activeAgentStates: nextStates },
          { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: 12 },
        );
        setTopicMessages({
          topicId,
          items,
          loaded: true,
        });
        setTopicActive({
          topicId,
          agents: msgRes.activeAgents,
          states: nextStates,
        });
        if (msgRes.queue) {
          setTopicQueue(msgRes.queue);
        }
        if (items.some((m) => Boolean(m.approvalId))) {
          void api
            .listApprovals({ topicId })
            .then((res) => {
              if (!cancelled && activeTopicIdRef.current === topicId) {
                setTopicApprovals(res.approvals ?? []);
              }
            })
            .catch(() => {});
        } else {
          setTopicApprovals([]);
        }
        return true;
      } catch {
        if (activeSync && activeSync.token === token) {
          activeSync = null;
        }
        return false;
      }
    };

    const dispatchStreamEvent = (ev: TopicStreamEvent) => {
      if (activeSync) {
        activeSync.events.push(ev);
      }
      setTopicMessages((prev) => {
        if (prev.topicId !== topicId) return prev;
        const nextItems = applyTopicStreamEvent(prev.items, ev);
        if (prev.loaded) {
          const prevCached = getCached<{
            items: Message[];
            activeAgents: string[];
            activeAgentStates?: Record<string, ActiveAgentState>;
          }>(topicCacheKey);
          setCached(
            topicCacheKey,
            {
              items: nextItems,
              activeAgents: prevCached?.activeAgents ?? [],
              activeAgentStates: prevCached?.activeAgentStates,
            },
            { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: 12 },
          );
        }
        return { ...prev, items: nextItems };
      });
    };

    const fetchAndMarkRead = () => {
      fetchedOnce = true;
      void syncMessagesSnapshot().then((ok) => {
        if (!cancelled && ok && !creatingNewTopicRef.current) {
          markReadIfVisible(topicId);
        }
      });
    };

    const fallbackTimer = window.setTimeout(() => {
      if (!cancelled && !fetchedOnce) {
        fetchAndMarkRead();
      }
    }, 350);

    const unsub = subscribeTopicEvents(
      topicId,
      {
        onReady: () => {
          window.clearTimeout(fallbackTimer);
          if (!cancelled) {
            fetchAndMarkRead();
          }
        },
        onReconnect: () => {
          if (!cancelled) {
            void syncMessagesSnapshot();
            setFsReconnectTick((n) => n + 1);
          }
        },
        onMessageCreated: (m) => {
          dispatchStreamEvent({ type: "message_created", message: m });
          if (
            !creatingNewTopicRef.current &&
            m.senderType === "event" &&
            m.channel !== "dm" &&
            m.status === "complete"
          ) {
            markReadIfVisible(topicId, m.seq);
          }
          void refreshTopics();
        },
        onDelta: (d) => {
          dispatchStreamEvent({ type: "delta", delta: d });
          setTopicActive((prev) => {
            if (prev.topicId !== topicId) return prev;
            const nextStates = touchActiveAgentEvent(prev.states, d.agentId, d.timestamp, d.messageId);
            return nextStates === prev.states ? prev : { ...prev, states: nextStates };
          });
        },
        onToolEvent: (d) => {
          dispatchStreamEvent({ type: "tool_event", data: d });
          setTopicActive((prev) => {
            if (prev.topicId !== topicId) return prev;
            const nextStates = touchActiveAgentEvent(prev.states, d.agentId, d.event.timestamp, d.messageId);
            return nextStates === prev.states ? prev : { ...prev, states: nextStates };
          });
          if (d.event.type === "tool_use") {
            scheduleWorktreeRefresh(topicId);
          }
        },
        onToolProgress: (d) => {
          dispatchStreamEvent({ type: "tool_progress", data: d });
          setTopicActive((prev) => {
            if (prev.topicId !== topicId) return prev;
            const nextStates = touchActiveAgentEvent(prev.states, d.agentId, d.timestamp, d.messageId);
            return nextStates === prev.states ? prev : { ...prev, states: nextStates };
          });
        },
        onMessageWorksUpdated: ({ messageId, workRefs }) => {
          dispatchStreamEvent({
            type: "message_works_updated",
            data: { messageId, workRefs },
          });
        },
        onMessageUsageUpdated: ({ messageId, usage }) => {
          dispatchStreamEvent({
            type: "message_usage_updated",
            data: { messageId, usage },
          });
        },
        onMessageDone: (done) => {
          dispatchStreamEvent({ type: "message_done", message: done });
          scheduleWorktreeRefresh(topicId);
          if (
            !creatingNewTopicRef.current &&
            done.senderType === "agent" &&
            done.channel !== "dm" &&
            done.status === "complete"
          ) {
            markReadIfVisible(topicId, done.seq);
          }
        },
        onMessageDeleted: ({ messageId }) => {
          dispatchStreamEvent({ type: "message_deleted", messageId });
        },
        onTopicUpdated: (updated) => {
          if (updated.archived) {
            setTopics((prev) => prev.filter((t) => t.id !== updated.id));
            setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
          } else {
            setTopics((prev) => upsertActiveTopic(prev, updated));
            setExternalTopic((prev) => (prev?.id === updated.id ? null : prev));
          }
        },
        onTopicDeleted: ({ topicId: deletedId }) => {
          deleteCached(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${deletedId}`);
          deleteCached(`${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${deletedId}`);
          deleteTopicScrollSnapshot(deletedId);
          deleteTopicDraft(deletedId);
          setTopics((prev) => {
            const next = prev.filter((t) => t.id !== deletedId);
            setActiveTopicId((curr) => (curr === deletedId ? next[0]?.id ?? null : curr));
            return next;
          });
          setExternalTopic((prev) => (prev?.id === deletedId ? null : prev));
        },
        onAgentStatus: (st) => {
          setTopicActive((prev) => {
            const baseAgents = prev.topicId === topicId ? prev.agents : [];
            const baseStates = prev.topicId === topicId ? prev.states : {};
            const set = new Set(baseAgents);
            if (st.status === "working") set.add(st.agentId);
            else set.delete(st.agentId);
            const nextAgents = Array.from(set);

            let nextStates = baseStates;
            if (st.status !== "working") {
              if (st.agentId in baseStates) {
                nextStates = { ...baseStates };
                delete nextStates[st.agentId];
              }
            } else {
              const cur = baseStates[st.agentId];
              nextStates = {
                ...baseStates,
                [st.agentId]: {
                  agentId: st.agentId,
                  messageId: st.messageId ?? cur?.messageId,
                  activity: cur?.activity,
                  startedAt: st.startedAt ?? cur?.startedAt,
                  lastEventAt: st.lastEventAt ?? cur?.lastEventAt,
                },
              };
            }

            const prevCached = getCached<{
              items: Message[];
              activeAgents: string[];
              activeAgentStates?: Record<string, ActiveAgentState>;
            }>(topicCacheKey);
            if (prevCached) {
              setCached(
                topicCacheKey,
                {
                  items: prevCached.items,
                  activeAgents: nextAgents,
                  activeAgentStates: nextStates,
                },
                { bucketPrefix: VIEW_CACHE_KEYS.topicMessagesPrefix, maxBucketEntries: 12 },
              );
            }
            return { topicId, agents: nextAgents, states: nextStates };
          });
          scheduleWorktreeRefresh(topicId);
        },
        onQueueUpdated: (q) => {
          if (!cancelled && q.topicId === topicId) {
            setTopicQueue(q);
          }
        },
        onAuthRequired: (ev) => {
          if (cancelled || creatingNewTopicRef.current) return;
          if (!ev.adapter || ev.topicId !== topicId) return;
          if (ev.messageId && promptedAuthMsgIdsRef.current.has(ev.messageId)) return;
          if (ev.messageId) promptedAuthMsgIdsRef.current.add(ev.messageId);
          setLoginRequest((prev) =>
            prev
              ? prev
              : {
                  adapter: ev.adapter,
                  topicId: ev.topicId,
                  agentId: ev.agentId,
                  agentName: ev.agentName,
                  reason: tr(
                    `${ev.agentName || ev.adapter} 未登录或登录已过期`,
                    `${ev.agentName || ev.adapter} is not signed in or the session expired`,
                  ),
                },
          );
        },
        onFSTreeUpdated: (listing) => {
          fsTreeListenerRef.current?.(listing);
        },
      },
      watchClientId,
    );
    return () => {
      cancelled = true;
      window.clearTimeout(fallbackTimer);
      unsub();
    };
  }, [activeTopicId, watchClientId, markReadIfVisible, refreshTopics, scheduleWorktreeRefresh]);

  const activeViewedTopicUnread = useMemo(() => {
    if (!activeViewedTopicId) return 0;
    const activeTp = topics.find((t) => t.id === activeViewedTopicId);
    return activeTp?.unreadCount ?? 0;
  }, [activeViewedTopicId, topics]);

  // Clear unread when focusing the window or returning to an unread active topic.
  useEffect(() => {
    if (!activeViewedTopicId || activeViewedTopicUnread <= 0) return;
    markReadIfVisible(activeViewedTopicId);
  }, [activeViewedTopicId, activeViewedTopicUnread, markReadIfVisible]);

  const activeTopic =
    topics.find((t) => t.id === activeTopicId) ??
    (externalTopic?.id === activeTopicId ? externalTopic : null);
  const activeTopicCache = activeTopic
    ? getCached<{
        items: Message[];
        activeAgents: string[];
        activeAgentStates?: Record<string, ActiveAgentState>;
      }>(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${activeTopic.id}`)
    : undefined;
  const resolvedTopicMessages = !activeTopic
    ? EMPTY_MESSAGES
    : topicMessages.topicId === activeTopic.id
      ? topicMessages.items
      : (activeTopicCache?.items ?? EMPTY_MESSAGES);
  const resolvedTopicMessagesLoaded = !activeTopic
    ? false
    : topicMessages.topicId === activeTopic.id
      ? topicMessages.loaded
      : Boolean(activeTopicCache);
  const resolvedActiveAgents = !activeTopic
    ? EMPTY_STRING_LIST
    : topicActive.topicId === activeTopic.id
      ? topicActive.agents
      : activeTopic.activeAgentIds !== undefined
        ? activeTopic.activeAgentIds
        : activeTopic.status === "working"
          ? (activeTopicCache?.activeAgents ?? EMPTY_STRING_LIST)
          : EMPTY_STRING_LIST;
  const resolvedActiveAgentStates = !activeTopic
    ? EMPTY_ACTIVE_AGENT_STATES
    : topicActive.topicId === activeTopic.id
      ? topicActive.states
      : resolvedActiveAgents.length > 0
        ? (activeTopicCache?.activeAgentStates ?? EMPTY_ACTIVE_AGENT_STATES)
        : EMPTY_ACTIVE_AGENT_STATES;
  const activeWorkbench =
    (activeTopic ? workbenchByTopic[activeTopic.id] : undefined) ??
    (activeTopicId ? workbenchByTopic[activeTopicId] : undefined) ??
    EMPTY_TOPIC_WORKBENCH;
  const sceneOpen = activeWorkbench.sceneOpen;
  const workbenchTabs = activeWorkbench.tabs;
  const activeWorkbenchTab = useMemo(
    () =>
      activeWorkbench.activeTabId
        ? workbenchTabs.find((t) => t.id === activeWorkbench.activeTabId) ?? null
        : null,
    [workbenchTabs, activeWorkbench.activeTabId],
  );
  const [sceneExpanded, setSceneExpanded] = useState(false);
  const [focusComposerTick, setFocusComposerTick] = useState(0);

  useEffect(() => {
    setSceneExpanded(false);
  }, [activeTopicId]);

  useEffect(() => {
    if (!sceneOpen || !activeWorkbenchTab) {
      setSceneExpanded(false);
    }
  }, [sceneOpen, activeWorkbenchTab]);

  useEffect(() => {
    if (!sceneExpanded) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector(".modal-backdrop, .md-lightbox-backdrop")) return;
      setSceneExpanded(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sceneExpanded]);

  const comfortableReaderWidth = Math.min(sceneMaxWidth, Math.max(480, Math.round(viewportWidth * 0.44)));

  const openWorkbenchTab = useCallback(
    (topicId: string, tab: WorkbenchTab) => {
      setRefPickerOpen(false);
      applyTopicWorkbench(topicId, (curr) => {
        const next = upsertTab(curr, tab);
        const vp = Math.max(1, viewportWidth);
        const comfortable = Math.min(sceneMaxWidth, Math.max(480, vp * 0.44));
        const currReaderPx = curr.sceneWidthRatio !== undefined ? curr.sceneWidthRatio * vp : 0;
        const shouldEnsureComfortable = !curr.activeTabId && currReaderPx < 400;
        const ratio =
          curr.sceneWidthRatio === undefined || shouldEnsureComfortable
            ? Math.max(curr.sceneWidthRatio ?? 0, comfortable / vp)
            : curr.sceneWidthRatio;
        return setSceneWidthRatio(next, ratio);
      });
    },
    [applyTopicWorkbench, sceneMaxWidth, viewportWidth],
  );

  const openVisualTab = useCallback(
    (tab: Extract<PreviewTab, { kind: "visual" }>) => {
      if (!activeTopicId) return;
      openWorkbenchTab(activeTopicId, tab);
    },
    [activeTopicId, openWorkbenchTab],
  );

  const openWorkView: OpenWork = (workId, version, ref, approvalId) => {
    if (!activeTopicId) return;
    const work =
      works.find((w) => w.id === workId || w.slug === workId) ??
      (ref && { ...ref, id: workId, latestVersion: ref.version });
    // A plugin can publish before the works list refreshes. The surface owns loading and retries.
    openWorkbenchTab(activeTopicId, makeWorkCenterTab(work ?? workId, version,
      approvalId && ref ? { approvalId, ref } : undefined));
  };

  const approvalPin = activeWorkbenchTab?.kind === "work" ? activeWorkbenchTab.approvalPin : undefined;
  const sourceApproval = approvalPin && approvalsById.get(approvalPin.approvalId);
  const focusApproval = (withNote: boolean) => {
    if (!sourceApproval || !approvalPin) return;
    if (withNote) {
      setFeedback({ approvalId: sourceApproval.id, item: approvalPin.ref, consume: () => setFeedback(null) });
    }
    setSceneExpanded(false);
    applyTopicWorkbench(sourceApproval.topicId, curr =>
      returnToApproval(curr, viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX, withNote ? undefined : activeWorkbenchTab?.id));
    setFocusMessageId(sourceApproval.cardMessageId || sourceApproval.sourceMessageId || null);
  };

  const finishQuoteToChat = (topicId: string) => {
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(topicId, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    setFocusComposerTick((t) => t + 1);
  };

  const quoteInlineInChat = (token: string) => {
    if (!activeTopic || !token.trim()) return;
    const handledLive = insertDraftInlineTokens(activeTopic.id, [token]);
    setSceneExpanded(false);
    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
      applyTopicWorkbench(activeTopic.id, (curr) => setWorkbenchSceneOpen(curr, false));
    }
    if (!handledLive) {
      setFocusComposerTick((t) => t + 1);
    }
  };

  const quoteInlineInChatRef = useRef(quoteInlineInChat);
  quoteInlineInChatRef.current = quoteInlineInChat;
  useEffect(() => {
    return subscribeDesktopQuickBrowserQuote((ev) => {
      const token = formatQuickBrowserQuote(ev.url, ev.title);
      if (token) {
        quoteInlineInChatRef.current(token);
      }
    });
  }, []);

  const openBrowserTab = useCallback((url: string) => {
    if (!activeTopic) return false;
    const existing = url && workbenchByTopicRef.current[activeTopic.id]?.tabs.find(
      t => t.kind === "browser" && t.url === url,
    );
    openWorkbenchTab(activeTopic.id, existing || {
      id: "browser:" + crypto.randomUUID(), kind: "browser", url, title: url || tr("新标签页", "New tab"),
    });
    return true;
  }, [activeTopic, openWorkbenchTab]);

  useEffect(() => registerEmbeddedBrowser(openBrowserTab), [openBrowserTab]);
  useEffect(() => {
    if (!supportsEmbeddedBrowser()) return;
    return subscribeBrowser({
      browser_state: ({ tabId, title, url }) => {
        for (const [id, state] of Object.entries(workbenchByTopicRef.current)) {
          const tab = state.tabs.find(t => t.id === tabId);
          if (tab?.kind !== "browser" || !url || (tab.url === url && tab.title === (title || url))) continue;
          applyTopicWorkbench(id, curr => ({ ...curr, tabs: curr.tabs.map(t =>
            t.id === tabId ? { ...tab, url, title: title || url } : t) }), false);
        }
      },
      browser_open: ({ tabId, url }) => {
        if (tabId === activeWorkbenchTab?.id) openBrowserTab(url);
      },
      browser_key: ({ tabId, key }) => {
        if (!activeTopic || tabId !== activeWorkbenchTab?.id) return;
        if (key === "W") closeWorkbenchTab(activeTopic.id, tabId);
        if (key === "K") { setSearchInitialQuery(""); setSearchOpen(true); }
      },
    });
  }, [activeTopic, activeWorkbenchTab?.id, openBrowserTab, closeWorkbenchTab, applyTopicWorkbench]);

  const quoteInChat = (text: string) => {
    if (!activeTopic) return;
    updateTopicDraft(activeTopic.id, (prev) => ({
      ...prev,
      text: prev.text ? `${prev.text}\n${text}` : text,
    }));
    finishQuoteToChat(activeTopic.id);
  };

  const showCompanion = companion && companion.config.topicId === activeTopic?.id &&
    !(sceneOpen && workbenchTabs.length > 0);
  const isViewingWorkbenchTab = !showCompanion && Boolean(activeWorkbenchTab);
  const effectiveSceneWidth = isViewingWorkbenchTab
    ? activeWorkbench.sceneWidthRatio !== undefined
      ? sceneWidthFromRatio(activeWorkbench.sceneWidthRatio, viewportWidth, sceneMaxWidth)
      : clampPaneWidth(comfortableReaderWidth, SCENE_WIDTH_SPEC, sceneMaxWidth)
    : activeWorkbench.browseWidthRatio !== undefined
      ? sceneWidthFromRatio(activeWorkbench.browseWidthRatio, viewportWidth, sceneMaxWidth)
      : clampPaneWidth(defaultSceneWidthPref, SCENE_WIDTH_SPEC, sceneMaxWidth);
  const resolvingTopic =
    !creatingNewTopic && !activeTopic && (!topicsLoaded || Boolean(activeTopicId));
  const showDraftCanvas =
    !worksOpen &&
    !libraryOpen &&
    !usageOpen &&
    !dataOpen &&
    !schedulesOpen &&
    !friendsOpen &&
    !activeSidebarSlot &&
    !resolvingTopic &&
    (creatingNewTopic || !activeTopic);
  const schedulesActiveCount = useMemo(
    () => schedules.filter((s) => s.enabled).length,
    [schedules],
  );
  const schedulesRunning = useMemo(
    () => schedules.some((s) => s.lastStatus === "running"),
    [schedules],
  );
  const activeScheduleTopicIds = useMemo(
    () => collectActiveScheduleTopicIds(schedules),
    [schedules],
  );
  const activeTopicWorks = useMemo(
    () => (activeTopic ? works.filter((w) => w.topicId === activeTopic.id) : []),
    [works, activeTopic],
  );
  const activeProjectPathsKey = useMemo(
    () => (activeTopic ? activeTopic.projects.map((p) => p.path).join("\0") : ""),
    [activeTopic],
  );

  // Reset browsed worktree when switching topics.
  useEffect(() => {
    setBrowseWorktree(null);
  }, [activeTopicId]);

  // Refresh worktree list whenever topic, attached projects, or reconnect changes.
  useEffect(() => {
    if (!activeTopic || creatingNewTopic || activeTopic.projects.length === 0) {
      worktreeTopicRef.current = null;
      setWorktreeRepos([]);
      return;
    }
    void loadWorktrees(activeTopic.id, false);
  }, [activeTopic?.id, activeProjectPathsKey, creatingNewTopic, fsReconnectTick, loadWorktrees]);

  const handleRemoveWorktrees = useCallback(
    async (projectId: string, paths: string[]): Promise<string | null> => {
      if (!activeTopic) return null;
      try {
        const res = await api.removeTopicWorktrees(activeTopic.id, { projectId, paths });
        setWorktreeRepos(res.repos);
        if (browseWorktree && res.removed.includes(browseWorktree.path)) {
          setBrowseWorktree(null);
        }
        if (res.failed && res.failed.length > 0) {
          return res.failed.map((f) => f.error).join("；");
        }
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : tr("移除 worktree 失败", "Failed to remove worktree");
      }
    },
    [activeTopic, browseWorktree],
  );

  const updateKnownTopic = useCallback((updated: Topic) => {
    knownTopicsRef.current.set(updated.id, updated);
    if (!(updated.needsReplyNote ?? "").trim()) {
      lastPingNoteByTopicRef.current.delete(updated.id);
    }
    if (updated.archived) {
      setTopics((prev) => prev.filter((t) => t.id !== updated.id));
      setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
    } else {
      setTopics((prev) => upsertActiveTopic(prev, updated));
      setExternalTopic((prev) => (prev?.id === updated.id ? null : prev));
    }
  }, []);

  const handleFeedbackOpenTopic = useCallback(
    (topicId: string) => {
      openTopicById(topicId);
      setInboxOpen(false);
      setSettingsOpen(false);
    },
    [openTopicById],
  );

  const handleFeedbackCreateAnalysisTopic = useCallback(
    async ({
      agentId,
      title,
      prompt,
    }: {
      agentId: string;
      title: string;
      prompt: string;
    }) => {
      const created = await api.createTopic({
        title,
        leadAgentId: agentId,
        preferredAgentIds: [agentId],
      });
      try {
        await api.postMessage(created.id, prompt);
      } catch (e) {
        try {
          await api.deleteTopic(created.id);
        } catch {
          // Best-effort cleanup; surface the original send error.
        }
        throw e;
      }
      updateKnownTopic(created);
      await refreshTopics();
      return { id: created.id, title: created.title };
    },
    [refreshTopics, updateKnownTopic],
  );

  const handleReorderTopics = useCallback(
    async (reorderedMainIds: string[]) => {
      const seq = ++reorderSeqRef.current;
      const fullOrder = applyManualTopicOrder(topicsRef.current, reorderedMainIds);
      const rankMap = new Map(fullOrder.map((id, idx) => [id, idx + 1]));
      setTopics((prev) =>
        [...prev]
          .map((t) => (rankMap.has(t.id) ? { ...t, sortOrder: rankMap.get(t.id)! } : t))
          .sort(compareTopics),
      );
      try {
        const saved = await api.reorderTopics(fullOrder);
        if (reorderSeqRef.current !== seq) return;
        for (const t of saved) {
          knownTopicsRef.current.set(t.id, t);
        }
        setTopics(saved);
      } catch {
        if (reorderSeqRef.current === seq) {
          void refreshTopics();
        }
      }
    },
    [refreshTopics],
  );

  const handleRegisterProjectPath = async (dirPath: string): Promise<Project> => {
    const p = await api.createProject({ path: dirPath });
    await refreshProjects();
    return p;
  };

  const handleAttachRefProject = async (projectId: string) => {
    if (!activeTopic) return;
    if (activeTopic.projects.some((p) => p.id === projectId)) return;
    const nextIds = [...activeTopic.projects.map((p) => p.id), projectId];
    const updated = await api.setTopicProjects(activeTopic.id, { projectIds: nextIds });
    updateKnownTopic(updated);
  };

  const handleAttachRefPath = async (dirPath: string) => {
    if (!activeTopic) return;
    const p = await handleRegisterProjectPath(dirPath);
    if (activeTopic.projects.some((x) => x.id === p.id)) return;
    const nextIds = [...activeTopic.projects.map((x) => x.id), p.id];
    const updated = await api.setTopicProjects(activeTopic.id, { projectIds: nextIds });
    updateKnownTopic(updated);
  };

  const handleRemoveProject = async (projectId: string) => {
    if (!activeTopic) return;
    const nextIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    const updated = await api.setTopicProjects(activeTopic.id, { projectIds: nextIds });
    updateKnownTopic(updated);
  };

  const handleSetPrimaryProject = async (projectId: string) => {
    if (!activeTopic) return;
    if (activeTopic.projects[0]?.id === projectId) return;
    const restIds = activeTopic.projects.filter((p) => p.id !== projectId).map((p) => p.id);
    const updated = await api.setTopicProjects(activeTopic.id, {
      projectIds: [projectId, ...restIds],
    });
    updateKnownTopic(updated);
  };

  const handleArchiveTopic = async (topic: Topic) => {
    const res = await api.archiveTopicSubtree(topic.id);
    const archivedSet = new Set(res.archivedIds.length > 0 ? res.archivedIds : [topic.id]);
    const remaining = topics.filter((t) => !archivedSet.has(t.id));
    if (activeTopicId && archivedSet.has(activeTopicId)) {
      setExternalTopic(null);
      setActiveTopicId(remaining[0]?.id ?? null);
    }
    const extraCount = Math.max(0, archivedSet.size - 1);
    const skippedCount = res.skippedIds?.length ?? 0;
    let label = tr(`已归档「${topic.title}」`, `Archived "${topic.title}"`);
    if (extraCount > 0) {
      label = tr(
        `已归档「${topic.title}」及 ${extraCount} 个子话题`,
        `Archived "${topic.title}" and ${extraCount} ${extraCount === 1 ? "subtopic" : "subtopics"}`,
      );
    }
    if (skippedCount > 0) {
      label += tr(
        `（保留 ${skippedCount} 个跨线话题）`,
        ` (kept ${skippedCount} ${skippedCount === 1 ? "cross-tagged topic" : "cross-tagged topics"})`,
      );
    }
    showArchiveToast(Array.from(archivedSet), label);
    await refreshTopics();
  };

  const handleArchiveTagBranch = async (tagPath: string) => {
    const res = await api.archiveTagBranch(tagPath);
    if (res.archivedIds.length === 0) {
      showArchiveToast(
        [],
        tr(
          `「${tagPath}」下均为跨线话题，未归档`,
          `All topics under "${tagPath}" are cross-tagged; nothing archived`,
        ),
      );
      return;
    }
    const archivedSet = new Set(res.archivedIds);
    const remaining = topics.filter((t) => !archivedSet.has(t.id));
    if (activeTopicId && archivedSet.has(activeTopicId)) {
      setExternalTopic(null);
      setActiveTopicId(remaining[0]?.id ?? null);
    }
    const skippedCount = res.skippedIds?.length ?? 0;
    let label = tr(
      `已归档「${tagPath}」下 ${res.archivedIds.length} 个话题`,
      `Archived ${res.archivedIds.length} ${res.archivedIds.length === 1 ? "topic" : "topics"} under "${tagPath}"`,
    );
    if (skippedCount > 0) {
      label += tr(
        `（保留 ${skippedCount} 个跨线话题）`,
        ` (kept ${skippedCount} ${skippedCount === 1 ? "cross-tagged topic" : "cross-tagged topics"})`,
      );
    }
    showArchiveToast(res.archivedIds, label);
    await refreshTopics();
  };

  const handleUnarchiveTopic = async (topicId: string, selectAfter = false) => {
    const restored = await api.updateTopic(topicId, { archived: false });
    updateKnownTopic(restored);
    setArchiveToast((prev) => (prev?.topicIds.includes(topicId) ? null : prev));
    if (selectAfter) {
      openTopicById(restored.id);
    }
    await refreshTopics();
  };

  const handleUnarchiveTopicsBatch = async (topicIds: string[], selectFirst = false) => {
    if (topicIds.length === 0) {
      setArchiveToast(null);
      return;
    }
    const restored = await api.unarchiveTopicsBatch(topicIds);
    for (const tp of restored) {
      updateKnownTopic(tp);
    }
    setArchiveToast(null);
    if (selectFirst && restored.length > 0) {
      openTopicById(restored[0].id);
    }
    await refreshTopics();
  };

  const handleSpawnSubtopic = async (
    sourceTopic: Topic,
    opts?: { title?: string; sourceMessageId?: string; tagPath?: string },
  ) => {
    const title =
      opts?.title?.trim() ||
      tr(`${sourceTopic.title.slice(0, 12)} · 子话题`, `${sourceTopic.title.slice(0, 12)} · Subtopic`);
    const tags = opts?.tagPath ? [`${opts.tagPath}/${title.slice(0, 18)}`] : undefined;
    const res = await api.spawnSubtopic(sourceTopic.id, {
      title,
      sourceMessageId: opts?.sourceMessageId,
      tags,
    });
    if (res.sourceTopic) {
      updateKnownTopic(res.sourceTopic);
    }
    updateKnownTopic(res.topic);
    await refreshTopics();
    openTopicById(res.topic.id);
  };

  const handleNewTopicWithTag = async (tagPath: string) => {
    const seg = tagPath.split("/").pop() || tagPath;
    const created = await api.createTopic({
      title: tr(`${seg} · 新话题`, `${seg} · New Topic`),
      tags: [tagPath],
    });
    updateKnownTopic(created);
    await refreshTopics();
    openTopicById(created.id);
  };

  const handleDeleteTopicPermanently = async (topicId: string) => {
    await api.deleteTopic(topicId);
    deleteCached(`${VIEW_CACHE_KEYS.topicMessagesPrefix}${topicId}`);
    deleteCached(`${VIEW_CACHE_KEYS.topicRoutingPreviewPrefix}${topicId}`);
    deleteTopicScrollSnapshot(topicId);
    deleteTopicDraft(topicId);
    removeTopicWorkbenchState(topicId);
    setExternalTopic((prev) => (prev?.id === topicId ? null : prev));
    setActiveTopicId((curr) => (curr === topicId ? topics.find((t) => t.id !== topicId)?.id ?? null : curr));
    await refreshTopics();
  };

  const customDesktopTitlebar = hasCustomDesktopTitlebar();
  const desktopPlatform = getDesktopPlatform();

  const handleChangeNewTopicButtonPosition = useCallback((next: NewTopicButtonPosition) => {
    setNewTopicButtonPosition(next);
    writeNewTopicButtonPosition(next);
  }, []);

  const handleChangeReplyFoldMode = useCallback(
    (next: ReplyFoldMode) => {
      if (next === replyFoldMode) return;
      clearSessionFoldOverrides();
      setReplyFoldMode(next);
      writeReplyFoldMode(next);
    },
    [replyFoldMode],
  );

  const chatViewActive =
    !worksOpen &&
    !libraryOpen &&
    !usageOpen &&
    !dataOpen &&
    !schedulesOpen &&
    !friendsOpen &&
    !activeSidebarSlot;

  const returnToChatView = useCallback(() => {
    setInboxOpen(false);
    setWorksOpen(false);
    setLibraryOpen(false);
    setUsageOpen(false);
    setDataOpen(false);
    setSchedulesOpen(false);
    setFriendsOpen(false);
    setPluginNavKey(null);
  }, []);

  const friendsOnlineCount = useMemo(
    () => (friendsSnapshot?.friends ?? []).filter((f) => f.status !== "offline").length,
    [friendsSnapshot],
  );

  useEffect(() => {
    void refreshFriends();
  }, [refreshFriends]);

  const shellContent = (
    <div className="app-shell">
      <NavRail
        chatActive={chatViewActive}
        chatUnreadCount={unreadBadgeCount}
        worksActive={worksOpen}
        worksCount={works.length}
        libraryActive={libraryOpen}
        libraryCount={libraryCount}
        usageActive={usageOpen}
        dataActive={dataOpen}
        dataCount={commonsTableCount}
        dataLivePulse={commonsJustUpdated}
        schedulesActive={schedulesOpen}
        schedulesCount={schedulesActiveCount}
        schedulesRunning={schedulesRunning}
        friendsActive={friendsOpen}
        friendsCount={friendsSnapshot?.friends.length ?? 0}
        friendsOnlineCount={friendsOnlineCount}
        activePluginKey={activeSidebarSlot?.key ?? null}
        settingsOpen={settingsOpen}
        cliUpdatableCount={cliUpdatableCount}
        onOpenChat={returnToChatView}
        onOpenWorks={() => openWorkLibrary(null, null)}
        onOpenLibrary={openLibraryView}
        onOpenUsage={openUsageView}
        onOpenData={openDataView}
        onOpenSchedules={openSchedulesView}
        onOpenFriends={openFriendsView}
        onOpenPluginSlot={(slot) => {
          setInboxOpen(false);
          setCreatingNewTopic(false);
          setRefPickerOpen(false);
          setWorksOpen(false);
          setLibraryOpen(false);
          setUsageOpen(false);
          setDataOpen(false);
          setSchedulesOpen(false);
          setFriendsOpen(false);
          setPluginNavKey(slot.key);
        }}
        onOpenSettings={() => {
          setSettingsFocusMemberAdd(false);
          setSettingsInitialTab("general");
          setSettingsOpen(true);
        }}
      />

      <Sidebar
        onOpenMemberSettings={openMemberSettings}
        onGroupsChanged={applyGroups}
        projects={projects}
        width={effectiveSidebarWidth}
        topics={topics}
        archivedTopics={archivedTopics}
        agents={agents}
        activeTopicId={activeTopicId}
        chatViewActive={chatViewActive}
        newTopicActive={showDraftCanvas}
        inboxActive={inboxOpen}
        inboxPendingCount={inboxPendingCount}
        inboxButtonRef={inboxButtonRef}
        companion={companion}
        companionTopic={
          companion?.config.topicId
            ? topics.find((t) => t.id === companion.config.topicId) ?? null
            : null
        }
        onOpenCompanion={() => {
          void (async () => {
            let snap = companion;
            if (!snap || !snap.config.topicId) {
              try {
                snap = await api.getCompanion();
                setCompanion(snap);
              } catch {
                return;
              }
            }
            const tid = snap.config.topicId;
            if (!tid) return;
            if (!topics.some((t) => t.id === tid)) {
              await refreshTopics();
            }
            openTopicById(tid);
          })();
        }}
        topicPendingCounts={topicPendingCounts}
        activeScheduleTopicIds={activeScheduleTopicIds}
        notificationsMuted={notificationPrefs.muted}
        onToggleMute={() =>
          setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))
        }
        hideTopSearchBar={customDesktopTitlebar}
        newTopicButtonPosition={newTopicButtonPosition}
        onSelectTopic={openTopicById}
        onToggleInbox={toggleInboxDrawer}
        onNewTopic={() => {
          setInboxOpen(false);
          setWorksOpen(false);
          setLibraryOpen(false);
          setUsageOpen(false);
          setDataOpen(false);
          setSchedulesOpen(false);
          setFriendsOpen(false);
          setCreatingNewTopic(true);
          setNewTopicFocusTick((t) => t + 1);
          setRefPickerOpen(false);
        }}
        onTogglePin={async (t) => {
          const updated = await api.updateTopic(t.id, { pinned: !t.pinned });
          updateKnownTopic(updated);
          await refreshTopics();
        }}
        onRenameTopic={async (t, nextTitle) => {
          const updated = await api.updateTopic(t.id, { title: nextTitle });
          if (updated.archived) {
            setArchivedTopics((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
            setExternalTopic((prev) => (prev?.id === updated.id ? updated : prev));
          } else {
            setTopics((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
          }
        }}
        onInsertTopicRef={(t) => {
          const targetDraftKey = showDraftCanvas ? NEW_TOPIC_DRAFT_KEY : activeTopicId;
          if (!targetDraftKey) return;
          insertDraftInlineTokens(targetDraftKey, [buildTopicDeepLink(t.id)]);
        }}
        onMarkTopicUnread={(t) => {
          void handleMarkTopicUnread(t);
        }}
        onMarkTopicRead={(t) => {
          void handleMarkTopicRead(t);
        }}
        manuallyUnreadTopicId={manuallyUnreadTopicId}
        onReorderTopics={(ids) => {
          void handleReorderTopics(ids);
        }}
        onArchiveTopic={(t) => {
          void handleArchiveTopic(t);
        }}
        onArchiveTagBranch={(tagPath) => {
          void handleArchiveTagBranch(tagPath);
        }}
        onUnarchiveTopic={(t) => {
          void handleUnarchiveTopic(t.id);
        }}
        onDeleteTopic={(t) => {
          void handleDeleteTopicPermanently(t.id);
        }}
        onSpawnSubtopic={(src, tagPath) => {
          void handleSpawnSubtopic(src, tagPath ? { tagPath } : undefined);
        }}
        onNewTopicWithTag={(tagPath) => {
          void handleNewTopicWithTag(tagPath);
        }}
        onNewTopicWithProject={(projectId) => {
          setInboxOpen(false);
          setWorksOpen(false);
          setLibraryOpen(false);
          setUsageOpen(false);
          setDataOpen(false);
          setSchedulesOpen(false);
          setFriendsOpen(false);
          setCreatingNewTopic(true);
          setNewTopicPresetProject((prev) => ({
            projectId,
            tick: (prev?.tick ?? 0) + 1,
          }));
          setNewTopicFocusTick((t) => t + 1);
          setRefPickerOpen(false);
        }}
        onOpenSearch={(q = "") => {
          setSearchInitialQuery(q);
          setSearchOpen(true);
        }}
        archiveToast={archiveToast}
        onUndoArchive={(topicIds) => void handleUnarchiveTopicsBatch(topicIds, true)}
      />

      <PaneResizer
        side="left"
        variant="gutter"
        width={effectiveSidebarWidth}
        defaultWidth={SIDEBAR_WIDTH_SPEC.defaultWidth}
        minWidth={SIDEBAR_WIDTH_SPEC.minWidth}
        maxWidth={sidebarMaxWidth}
        label={i18nCtxValue.L("调整侧边栏宽度", "Resize sidebar")}
        onChange={(next) => {
          setInboxOpen(false);
          setSidebarWidthPref(next);
        }}
        onCommit={(finalWidth) => {
          const saved = writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, finalWidth);
          setSidebarWidthPref(saved);
        }}
        onReset={() => {
          const saved = writeSavedPaneWidth(SIDEBAR_WIDTH_SPEC, SIDEBAR_WIDTH_SPEC.defaultWidth);
          setSidebarWidthPref(saved);
        }}
      />

      <main className="main-island" style={{ "--reading-pref": readingWidth + "px" } as React.CSSProperties}>
        {activeSidebarSlot ? (
          <PluginViewFrame mode="sidebar_nav" pluginId={activeSidebarSlot.pluginId} entry={activeSidebarSlot.entry} title={activeSidebarSlot.title} onClose={() => setPluginNavKey(null)} />
        ) : friendsOpen ? (
          <FriendsView
            agents={agents}
            snapshot={friendsSnapshot}
            onSnapshotChange={setFriendsSnapshot}
            onOpenFriendTopic={async (deviceId) => {
              const tp = await api.ensureFriendTopic(deviceId);
              await refreshTopics();
              openTopicById(tp.id);
            }}
          />
        ) : schedulesOpen ? (
          <SchedulesView
            agents={agents}
            projects={projects}
            topics={topics}
            schedules={schedules}
            paseoAvailable={paseoAvailable}
            refreshRevision={schedulesRevision}
            onRefresh={refreshSchedules}
            onJumpToTopic={(topicId, msgId) => {
              openTopicById(topicId);
              setSceneExpanded(false);
              if (msgId) setFocusMessageId(msgId);
            }}
          />
        ) : dataOpen ? (
          <DataView
            onOpenStorage={() => { setSettingsInitialTab("storage"); setSettingsOpen(true); }}
            refreshRevision={commonsRevision}
            justUpdated={commonsJustUpdated}
            onTableCountChange={setCommonsTableCount}
            agents={agents}
            projects={projects}
            memorySettingsTick={memorySettingsTick}
            onMemorySettingsConsumed={() => setMemorySettingsTick(0)}
            memoryFocusTick={memoryFocusTick}
            onMemoryFocusConsumed={consumeMemoryFocus}
            onOpenMemberSettings={() => openMemberSettings()}
          />
        ) : usageOpen ? (
          <UsagePage
            quotaTarget={quotaTarget}
            onQuotaLocated={() => setQuotaTarget(undefined)}
            onOpenAccountSettings={(target) => {
              setSettingsProvider(target);
              setSettingsInitialTab("accounts");
              setSettingsOpen(true);
            }}
            agents={agents}
            onJumpToTopic={(topicId, msgId) => {
              openTopicById(topicId);
              setSceneExpanded(false);
              if (msgId) setFocusMessageId(msgId);
            }}
          />
        ) : libraryOpen ? (
          <LibraryView
            workspaceProjects={projects}
            onSummaryChange={setLibraryCount}
            agents={agents}
            onOpenMemorySettings={() => { setMemorySettingsTick((n) => n + 1); openLibraryMemory(); }}
            onOpenMemory={openLibraryMemory}
            onOpenWorks={() => openWorkLibrary()}
            onOpenCLITools={() => {
              setSettingsFocusMemberAdd(false);
              setSettingsInitialTab("cli");
              setSettingsOpen(true);
            }}
          />
        ) : worksOpen ? (
          <WorksLibrary
            works={works}
            agents={agents}
            activeWorkId={activeWorkId}
            activeWorkVersion={activeWorkVersion}
            onSelectWork={(workId, version) => {
              setActiveWorkId(workId);
              setActiveWorkVersion(version ?? null);
            }}
            onJumpToTopic={(topicId, msgId) => {
              openTopicById(topicId);
              setSceneExpanded(false);
              if (msgId) setFocusMessageId(msgId);
            }}
            onOpenPreviewPlugins={openPreviewPlugins}
            onQuoteWork={handleQuoteWork}
            onWorkUpdated={upsertWork}
            onWorkDeleted={removeWork}
          />
        ) : resolvingTopic ? null : !showDraftCanvas && activeTopic ? (
          <SaveWorkProvider topicId={activeTopic.id} open={openWorkLibrary}>
          <FileActionProvider
            topicId={activeTopic.id}
            projects={activeTopic.projects}
            hostOS={hostOS}
            onOpenFileTab={(fileRef) =>
              openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
            }
            onQuoteFile={quoteInlineInChat}
            onRevealInFileTree={(absPath) => {
              setSceneExpanded(false);
              applyTopicWorkbench(activeTopic.id, (curr) =>
                setWorkbenchSceneOpen(selectTab(curr), true),
              );
              setRevealTreeTarget((prev) => ({ path: absPath, seq: (prev?.seq ?? 0) + 1 }));
            }}
          >
            <OpenVisualContext.Provider value={openVisualTab}>
            <InboxFeedback.Provider value={feedback}>
            <ChatPane
              readingWidth={readingWidth}
              onReadingWidth={setReadingWidth}
              replyFoldMode={replyFoldMode}
              focusComposerTick={focusComposerTick}
              topic={activeTopic}
              projects={projects}
              messages={resolvedTopicMessages}
              messagesLoaded={resolvedTopicMessagesLoaded}
              agents={agents}
              harnesses={harnesses}
              activeAgents={resolvedActiveAgents}
              activeAgentStates={resolvedActiveAgentStates}
              queue={topicQueue}
              onQueueChange={(next) => setTopicQueue(next)}
              sceneOpen={
                showCompanion
                  ? companionPanelOpen
                  : sceneOpen
              }
              openWorkbenchTabCount={showCompanion ? 0 : workbenchTabs.length}
              onOpenFileTab={(fileRef) =>
                openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
              }
              onToggleScene={() => {
                if (showCompanion) {
                  setCompanionPanelOpen((v) => !v);
                  return;
                }
                setSceneExpanded(false);
                applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(curr, !curr.sceneOpen),
                );
              }}
              onOpenFilesPanel={(openAttachPicker = false) => {
                setSceneExpanded(false);
                applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(selectTab(curr), true),
                );
                if (openAttachPicker) setRefPickerOpen(true);
              }}
              onAttachRefProject={handleAttachRefProject}
              onAttachRefPath={handleAttachRefPath}
              onRemoveProject={handleRemoveProject}
              onSetPrimaryProject={handleSetPrimaryProject}
              onRenameTopic={async (title) => {
                const updated = await api.updateTopic(activeTopic.id, { title });
                updateKnownTopic(updated);
                await refreshTopics();
              }}
              onTogglePin={async () => {
                const updated = await api.updateTopic(activeTopic.id, {
                  pinned: !activeTopic.pinned,
                });
                updateKnownTopic(updated);
                await refreshTopics();
              }}
              onSetLeadAgent={async (leadAgentId) => {
                writeLastNewTopicLeadAgentId(leadAgentId);
                const updated = await api.updateTopic(activeTopic.id, { leadAgentId });
                updateKnownTopic(updated);
              }}
              onToggleEndless={async (endlessMode) => {
                const updated = await api.updateTopic(activeTopic.id, { endlessMode });
                updateKnownTopic(updated);
              }}
              onSaveEndlessGoal={async (endlessGoal) => {
                const updated = await api.updateTopic(activeTopic.id, { endlessGoal });
                updateKnownTopic(updated);
              }}
              onSetAgentEfforts={async (agentEfforts) => {
                const updated = await api.updateTopic(activeTopic.id, { agentEfforts });
                updateKnownTopic(updated);
              }}
              onSend={async (content, attachmentIds, delivery?: DeliveryMode) => {
                const res = await api.postMessage(activeTopic.id, content, {
                  attachmentIds,
                  delivery,
                });
                if (res.queue) {
                  setTopicQueue(res.queue);
                }
              }}
              onResolveDecision={async (msgId, option) => {
                await api.resolveDecision(activeTopic.id, msgId, option);
              }}
              approvalsById={approvalsById}
              onResolveApproval={async (approvalId, body) => {
                const settled = await api.resolveApproval(approvalId, body);
                upsertApproval(settled);
              }}
              onCancel={async (keepQueue = false, agentId?: string) => {
                const targetAgentId = (agentId ?? "").trim();
                const remaining = targetAgentId
                  ? resolvedActiveAgents.filter((id) => id !== targetAgentId)
                  : [];
                if (!targetAgentId || remaining.length === 0) {
                  suppressedStopUntilRef.current.set(activeTopic.id, Date.now() + 8000);
                }
                const res = await api.cancelTopic(activeTopic.id, {
                  keepQueue,
                  agentId: targetAgentId || undefined,
                });
                if (res.queue) {
                  setTopicQueue(res.queue);
                }
              }}
              onDismissStatus={async () => {
                const updated = await api.dismissNeedsReply(activeTopic.id);
                updateKnownTopic(updated);
              }}
              onMigrationStarted={handleMigrationStarted}
              onOpenMemberSettings={(tab = "members") => {
                setSettingsInitialTab(tab);
                setSettingsOpen(true);
              }}
              onUnarchiveTopic={async () => {
                await handleUnarchiveTopic(activeTopic.id);
              }}
              onDeleteTopicPermanently={async () => {
                await handleDeleteTopicPermanently(activeTopic.id);
              }}
              focusMessageId={focusMessageId}
              searchTarget={searchTarget}
              onFocusMessageHandled={() => {
                setSearchTarget(null);
                setFocusMessageId(null);
              }}
              onSelectTopic={openTopicById}
              works={works}
              onOpenWork={openWorkView}
              worktreeRepos={worktreeRepos}
              worktreesLoading={worktreesLoading}
              onRefreshWorktrees={() => loadWorktrees(activeTopic.id, false)}
              onBrowseWorktree={(wt) => {
                const isMain = worktreeRepos.some((r) =>
                  r.worktrees.some((w) => w.isMain && w.path === wt.path),
                );
                setBrowseWorktree(isMain ? null : wt);
                setSceneExpanded(false);
                applyTopicWorkbench(activeTopic.id, (curr) =>
                  setWorkbenchSceneOpen(selectTab(curr), true),
                );
              }}
              onRemoveWorktrees={handleRemoveWorktrees}
              onRequestHarnessLogin={(req) => setLoginRequest(req)}
              allTopics={topics}
              onSetTopicTags={async (tags) => {
                const updated = await api.setTopicTags(activeTopic.id, tags);
                updateKnownTopic(updated);
                await refreshTopics();
              }}
              onSpawnSubtopic={async (opts) => {
                await handleSpawnSubtopic(activeTopic, opts);
              }}
              companionSnapshot={
                companion && companion.config.topicId === activeTopic.id ? companion : null
              }
              onSwitchCompanionMainCat={async (agentId) => {
                const updated = await api.updateCompanionConfig({ mainAgentId: agentId });
                setCompanion(updated);
                await refreshTopics();
              }}
            />
            </InboxFeedback.Provider>
            </OpenVisualContext.Provider>
            {showCompanion && companion ? (
              companionPanelOpen && (
                <CompanionPanel
                  snapshot={companion}
                  agents={agents}
                  width={effectiveSceneWidth}
                  resizer={
                    <PaneResizer
                      side="right"
                      variant="edge"
                      width={effectiveSceneWidth}
                      defaultWidth={SCENE_WIDTH_SPEC.defaultWidth}
                      minWidth={SCENE_WIDTH_SPEC.minWidth}
                      maxWidth={sceneMaxWidth}
                      label={i18nCtxValue.L("调整右侧记忆与挂念面板宽度", "Resize memory & follow-ups panel")}
                      onChange={(next) => {
                        const ratio = sceneWidthRatioFromWidth(next, viewportWidth);
                        applyTopicWorkbench(
                          activeTopic.id,
                          (curr) => setBrowseWidthRatio(curr, ratio),
                          false,
                        );
                      }}
                      onCommit={(finalWidth) => {
                        const ratio = sceneWidthRatioFromWidth(finalWidth, viewportWidth);
                        applyTopicWorkbench(activeTopic.id, (curr) =>
                          setBrowseWidthRatio(curr, ratio),
                        );
                      }}
                      onReset={() => {
                        const ratio = sceneWidthRatioFromWidth(
                          SCENE_WIDTH_SPEC.defaultWidth,
                          viewportWidth,
                        );
                        applyTopicWorkbench(activeTopic.id, (curr) =>
                          setBrowseWidthRatio(curr, ratio),
                        );
                      }}
                    />
                  }
                  focusLoopId={focusCompanionLoopId}
                  onFocusLoopHandled={() => setFocusCompanionLoopId(null)}
                  focusRhythm={focusCompanionRhythm}
                  onFocusRhythmHandled={() => setFocusCompanionRhythm(false)}
                  onOpenMemberSettings={openMemberSettings}
                  onOrganizeNow={handleOrganizeCompanion}
                  onSnapshotChange={(next) => setCompanion(next)}
                  onQuoteLoop={(lp) => {
                    quoteInlineInChat(buildLoopMarkdownLink(lp.id, lp.title));
                    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
                      setCompanionPanelOpen(false);
                    }
                  }}
                  onOpenTopic={(topicId) => {
                    openTopicById(topicId);
                    if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
                      setCompanionPanelOpen(false);
                    }
                  }}
                />
              )
            ) : (
              sceneOpen && (
                <ScenePanel
                onNewBrowser={supportsEmbeddedBrowser() ? () => openBrowserTab("") : undefined}
                workbenchTabs={workbenchTabs}
                activeWorkbenchTabId={activeWorkbenchTab?.id}
                onSelectWorkbenchTab={(id) => {
                  if (!id) setSceneExpanded(false);
                  selectWorkbenchTab(activeTopic.id, id);
                }}
                onPinWorkbenchTab={(id) => toggleWorkbenchTabPin(activeTopic.id, id)}
                onCloseWorkbenchTab={(id) => closeWorkbenchTab(activeTopic.id, id)}
                expanded={sceneExpanded}
                onToggleExpanded={() => setSceneExpanded((v) => !v)}
                activeTabContent={
                  activeWorkbenchTab?.kind === "browser" ? (
                    <BrowserTabView key={activeWorkbenchTab.id} tab={activeWorkbenchTab} windowFixed={windowFixed}
                      onReleased={id => {
                        for (const [topic, state] of Object.entries(workbenchByTopicRef.current)) {
                          const tab = state.tabs.find(t => t.id === id);
                          if (tab?.kind === "browser") {
                            applyTopicWorkbench(topic, curr => closeTab(tab.pinned ? toggleTabPinned(curr, id) : curr, id));
                            break;
                          }
                        }
                      }}
                      onQuote={(url, title) => quoteInlineInChatRef.current(formatQuickBrowserQuote(url, title))} />
                  ) : activeWorkbenchTab?.kind === "work" ? (
                    <WorkPreviewSurface
                      embedded
                      key={activeWorkbenchTab.id}
                      workId={activeWorkbenchTab.workId}
                      initialVersion={activeWorkbenchTab.version}
                      initialWork={approvalPin ? undefined : works.find((w) => w.id === activeWorkbenchTab.workId)}
                      fallbackRef={approvalPin?.ref}
                      onReturn={sourceApproval ? () => focusApproval(false) : undefined}
                      onFeedback={sourceApproval?.status === "pending" && sourceApproval.allowNote
                        ? () => focusApproval(true) : undefined}
                      agents={agents}
                      onVersionChange={(version) =>
                        applyTopicWorkbench(activeTopic.id, (curr) =>
                          upsertTab(curr, { ...activeWorkbenchTab, version }),
                        )
                      }
                      onOpenPreviewPlugins={openPreviewPlugins}
                      onWorkResolved={
                        activeWorkbenchTab.slug !== undefined
                          ? undefined
                          : (work, version) =>
                              applyTopicWorkbench(activeTopic.id, (curr) =>
                                curr.activeTabId === activeWorkbenchTab.id
                                  ? upsertTab(curr, makeWorkCenterTab(work, version, activeWorkbenchTab.approvalPin))
                                  : curr,
                              )
                      }
                      onOpenLibrary={openWorkLibrary}
                      onOpenWork={openWorkView}
                      onQuoteWork={(work, ver) => quoteInlineInChat(workQuote(work, ver.version))}
                    />
                  ) : activeWorkbenchTab?.kind === "visual" ? (
                    <HtmlVisualFrame
                      embedded
                      key={activeWorkbenchTab.id}
                      topicId={activeTopic.id}
                      title={activeWorkbenchTab.title}
                      html={activeWorkbenchTab.html}
                      file={activeWorkbenchTab.file}
                      onFillComposer={quoteInChat}
                    />
                  ) : activeWorkbenchTab ? (
                    <CenterTabViewer
                      key={activeWorkbenchTab.id}
                      topicId={activeTopic.id}
                      tab={activeWorkbenchTab}
                      agents={agents}
                      onOpenFile={(fileRef) =>
                        openWorkbenchTab(
                          activeTopic.id,
                          makeFileCenterTab(fileRef, activeTopic.projects),
                        )
                      }
                      onQuoteFile={quoteInlineInChat}
                      onOpenWork={openWorkView}
                    />
                  ) : null
                }
                width={effectiveSceneWidth}
                resizer={
                  <PaneResizer
                    side="right"
                    variant="edge"
                    width={effectiveSceneWidth}
                    defaultWidth={
                      isViewingWorkbenchTab ? comfortableReaderWidth : SCENE_WIDTH_SPEC.defaultWidth
                    }
                    minWidth={SCENE_WIDTH_SPEC.minWidth}
                    maxWidth={sceneMaxWidth}
                    label={i18nCtxValue.L("调整右侧工作台宽度", "Resize workbench panel")}
                    onChange={(next) => {
                      const ratio = sceneWidthRatioFromWidth(next, viewportWidth);
                      applyTopicWorkbench(
                        activeTopic.id,
                        (curr) =>
                          isViewingWorkbenchTab
                            ? setSceneWidthRatio(curr, ratio)
                            : setBrowseWidthRatio(curr, ratio),
                        false,
                      );
                    }}
                    onCommit={(finalWidth) => {
                      const ratio = sceneWidthRatioFromWidth(finalWidth, viewportWidth);
                      applyTopicWorkbench(activeTopic.id, (curr) =>
                        isViewingWorkbenchTab
                          ? setSceneWidthRatio(curr, ratio)
                          : setBrowseWidthRatio(curr, ratio),
                      );
                    }}
                    onReset={() => {
                      const resetWidth = isViewingWorkbenchTab
                        ? comfortableReaderWidth
                        : SCENE_WIDTH_SPEC.defaultWidth;
                      const ratio = sceneWidthRatioFromWidth(resetWidth, viewportWidth);
                      applyTopicWorkbench(activeTopic.id, (curr) =>
                        isViewingWorkbenchTab
                          ? setSceneWidthRatio(curr, ratio)
                          : setBrowseWidthRatio(curr, ratio),
                      );
                    }}
                  />
                }
                topic={activeTopic}
                projects={projects}
                topicWorks={activeTopicWorks}
                watchClientId={watchClientId}
                fsReconnectTick={fsReconnectTick}
                subscribeFSTree={subscribeFSTree}
                refPickerOpen={refPickerOpen}
                onRefPickerOpenChange={setRefPickerOpen}
                onAttachRefProject={handleAttachRefProject}
                onAttachRefPath={handleAttachRefPath}
                onRemoveProject={handleRemoveProject}
                onSetPrimaryProject={handleSetPrimaryProject}
                onClose={() => {
                  setSceneExpanded(false);
                  if (companion && companion.config.topicId === activeTopic.id) {
                    setCompanionPanelOpen(false);
                  }
                  applyTopicWorkbench(activeTopic.id, (curr) =>
                    setWorkbenchSceneOpen(curr, false),
                  );
                  setRefPickerOpen(false);
                }}
                revealTarget={revealTreeTarget}
                browseWorktree={browseWorktree}
                onResetBrowseWorktree={() => setBrowseWorktree(null)}
                onOpenFile={(fileRef) =>
                  openWorkbenchTab(activeTopic.id, makeFileCenterTab(fileRef, activeTopic.projects))
                }
                onOpenDiff={(tab) => openWorkbenchTab(activeTopic.id, tab)}
                onQuoteFile={quoteInlineInChat}
                onOpenWork={openWorkView}
              />
              )
            )}
          </FileActionProvider>
          </SaveWorkProvider>
        ) : (
          <NewTopicDraft
            onMigrationStarted={handleMigrationStarted}
            projects={projects}
            agents={agents}
            harnesses={harnesses}
            topics={topics}
            works={works}
            focusTick={newTopicFocusTick}
            presetProject={newTopicPresetProject}
            onRegisterProjectPath={handleRegisterProjectPath}
            onAgentsChanged={refreshAgents}
            onOpenMemberSettings={() => {
              setSettingsFocusMemberAdd(false);
              setSettingsInitialTab("members");
              setSettingsOpen(true);
            }}
            onOpenWork={(workId, version) => openWorkLibrary(workId, version)}
            onOpenWorks={() => openWorkLibrary(null, null)}
            onCreateAndSend={async ({ title, projectId, leadAgentId, endlessMode, agentEfforts, firstMessage, attachmentIds }) => {
              const created = await api.createTopic({
                title: title || "",
                leadAgentId,
                endlessMode,
                projectIds: projectId ? [projectId] : [],
                agentEfforts,
              });
              await api.postMessage(created.id, firstMessage, { attachmentIds });
              updateKnownTopic(created);
              setCreatingNewTopic(false);
              setActiveTopicId(created.id);
              await refreshTopics();
            }}
          />
        )}
      </main>

      {inboxOpen && (
        <InboxDrawer
          pendingApprovals={pendingApprovals}
          handledApprovals={handledApprovals}
          topics={topics}
          agents={agents}
          activeTopicId={activeTopicId}
          activeApprovalKey={activeInboxKey}
          anchorRef={inboxButtonRef}
          onSelectEntry={(entry) => {
            setActiveInboxKey(entry.key);
            openTopicById(entry.topicId);
            if (viewportWidth <= SCENE_OVERLAY_BREAKPOINT_PX) {
              applyTopicWorkbench(entry.topicId, curr => returnToApproval(curr, true));
            }
            setSceneExpanded(false);
            if (entry.focusMessageId) {
              setFocusMessageId(entry.focusMessageId);
            }
          }}
          onDismissTopicAttention={async (topicId) => {
            const updated = await api.dismissNeedsReply(topicId);
            updateKnownTopic(updated);
          }}
          onClose={() => setInboxOpen(false)}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          onRegisterProject={handleRegisterProjectPath}
          onOpenTrend={(id) => { setSettingsOpen(false); setSettingsProvider(undefined); setQuotaTarget(id); openUsageView(); }}
          onOpenWorks={() => { setSettingsOpen(false); openWorkLibrary(); }}
          onMigrationStarted={handleMigrationStarted}
          agents={agents}
          projects={projects}
          companion={companion}
          themePref={themePref}
          uiStyle={uiStyle}
          localePref={localePref}
          resolvedLocale={resolvedLocale}
          newTopicButtonPosition={newTopicButtonPosition}
          replyFoldMode={replyFoldMode}
          onRetryBadge={badgeFailed ? () => setBadgeRetry((value) => value + 1) : undefined}
          notificationPrefs={notificationPrefs}
          initialTab={settingsInitialTab}
          initialProvider={settingsInitialTab === "accounts" ? settingsProvider : undefined}
          initialPluginId={settingsInitialTab === "plugins" ? settingsPluginId : undefined}
          initialMemberId={settingsMemberId}
          initialFocusMemberAdd={settingsFocusMemberAdd}
          harnessesRefreshTick={harnessesRefreshTick}
          onChangeTheme={setThemePref}
          onChangeUIStyle={handleChangeUIStyle}
          onChangeLocale={handleChangeLocale}
          onChangeNewTopicButtonPosition={handleChangeNewTopicButtonPosition}
          onChangeReplyFoldMode={handleChangeReplyFoldMode}
          onChangeNotificationPrefs={setNotificationPrefs}
          onAgentsChanged={refreshAgents}
          onHarnessesLoaded={setHarnesses}
          onRequestHarnessLogin={(req) => setLoginRequest(req)}
          onOrganizeCompanion={handleOrganizeCompanion}
          onEnableCompanionAutoOrganize={handleEnableCompanionAutoOrganize}
          onOpenCompanionSettings={handleOpenCompanionSettings}
          onFeedbackOpenTopic={handleFeedbackOpenTopic}
          onFeedbackCreateAnalysisTopic={handleFeedbackCreateAnalysisTopic}
          onClose={() => { setSettingsOpen(false); setSettingsProvider(undefined); setSettingsMemberId(undefined); setSettingsFocusMemberAdd(false); }}
        />
      )}

      {loginRequest && (
        <HarnessLoginModal
          request={loginRequest}
          onClose={() => setLoginRequest(null)}
          onLoginSucceeded={() => setHarnessesRefreshTick((n) => n + 1)}
          onRetryAgent={async (topicId, agentId) => {
            await api.retryTopicAgent(topicId, agentId);
          }}
        />
      )}

      {searchOpen && (
        <SearchModal
          initialQuery={searchInitialQuery}
          projects={projects}
          agents={agents}
          onJump={(topicId, msgId) => {
            openTopicById(topicId);
            setSceneExpanded(false);
            setSearchTarget(msgId ?? null);
            setFocusMessageId(msgId ?? null);
          }}
          onClose={() => setSearchOpen(false)}
        />
      )}

      <UpdateNotice
        hideAppCornerPill={customDesktopTitlebar}
        onOpenCLISettings={() => {
          setSettingsFocusMemberAdd(false);
          setSettingsInitialTab("cli");
          setSettingsOpen(true);
        }}
      />
    </div>
  );

  return (
    <I18nContext.Provider value={i18nCtxValue}>
      <UIStyleContext.Provider value={uiStyleCtxValue}>
        <TopicLinkProvider value={topicLinkCtxValue}>
          {customDesktopTitlebar ? (
            <div className="desktop-frame">
              <DesktopTitlebar
                platform={desktopPlatform}
                notificationsMuted={notificationPrefs.muted}
                onToggleMute={() =>
                  setNotificationPrefs((prev) => ({ ...prev, muted: !prev.muted }))
                }
                onOpenSearch={() => {
                  setSearchInitialQuery("");
                  setSearchOpen(true);
                }}
                onOpenQuickBrowser={
                  supportsDesktopQuickBrowser() && (!supportsEmbeddedBrowser() || activeTopic) ? () => void openQuickBrowserLink() : undefined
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
