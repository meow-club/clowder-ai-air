import {
  Archive,
  ArrowDown,
  Check,
  ChevronDown,
  Compass,
  Copy,
  FileCode2,
  Folder,
  Inbox,
  Infinity as InfinityIcon,
  Laptop,
  List,
  Lock,
  Monitor,
  Pin,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Server,
  Trash2,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { classifyApprovalState } from "../lib/approvalCard";
import {
  api,
  isAgentReady,
  reconnectGlobalEvents,
  subscribeGlobalEvents,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Agent,
  type Approval,
  type CatCafePreset,
  type DeliveryMode,
  type DetectedHarness,
  type InboxSnapshot,
  type Locale,
  type LocalePref,
  type Message,
  type Project,
  type Topic,
  type TopicFilePreview,
  type TopicQueueSnapshot,
  type UIStyle,
  type UIStyleSnapshot,
  type Work,
} from "../lib/api";
import { touchActiveAgentEvent } from "../lib/agentSilence";
import { buildInboxPendingEntries, type InboxPendingEntry } from "../lib/inbox";
import { writeTextToClipboard } from "../lib/messageCopy";
import { parseFileRefRange } from "../lib/mobileSheet";
import { relayClient, type RelayHostState } from "../lib/relayClient";
import { resolveAgentRuntimeDisplay } from "../lib/topicEffort";
import { compareTopics } from "../lib/topicFilter";
import { applyTopicStreamEvent } from "../lib/topicStream";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  UIStyleContext,
  localizeCatCafePresets,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "../lib/uiStyle";
import {
  I18nContext,
  createI18nContextValue,
  detectBrowserLocale,
  normalizeLocalePref,
  normalizeResolvedLocale,
  readCachedLocale,
  syncDocumentLang,
  tr,
  writeCachedLocale,
} from "../lib/i18n";
import {
  AVATAR_SIZE,
  AgentAvatar,
  resolveFormattedAgentRuntime,
  syncDetectedHarnesses,
} from "./AgentAvatar";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { MobileComposer } from "./MobileComposer";
import {
  MobileDmGroupRow,
  MobileMessageItem,
  groupMobileTimelineItems,
  type AgentRuntimeBadgeMeta,
} from "./MobileMessageItem";
import { RelayImage } from "./RelayImage";
import { WorkingIndicator } from "./WorkingIndicator";
import { ImageLightbox } from "./markdown/FilePreviewModal";
import { collectTopicImages, resolveLightboxGallery, type LightboxOpenRequest } from "../lib/topicImages";
import "./MobileRelayApp.css";

interface MobileRelayAppProps {
  initialPairError?: string;
}

type MobileSheet =
  | "none"
  | "topics"
  | "inbox"
  | "devices"
  | "topicSettings"
  | "newTopic"
  | "filePreview";
type ThemeChoice = "system" | "light" | "dark";
type TopicQuickFilter = "all" | "active" | "unread" | "needs_reply" | "pinned";

interface MultiHostInboxEntry extends InboxPendingEntry {
  hostId: string;
  hostName: string;
}

interface CachedTopicView {
  messages: Message[];
  approvals: Record<string, Approval>;
  activeAgents: string[];
  queue: TopicQueueSnapshot | null;
  works: Work[];
  hasMore: boolean;
  oldestSeq: number;
}

const MOBILE_PAGE_LIMIT = 15;
const TOPIC_CACHE_MAX = 15;
const BOTTOM_PIN_THRESHOLD = 56;
const JUMP_BTN_THRESHOLD = 140;
const THEME_KEY = "clowder.mobile.theme";

function readThemeChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(THEME_KEY);
    if (v === "light" || v === "dark" || v === "system") return v;
  } catch {
    // ignore
  }
  return "system";
}

function resolveDocumentTheme(choice: ThemeChoice): "light" | "dark" {
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  return choice === "system" ? (prefersDark ? "dark" : "light") : choice;
}

function syncThemeColorMeta(resolved: "light" | "dark", uiStyle: UIStyle): void {
  if (typeof document === "undefined") return;
  const color = resolved === "dark" ? "#1c1c1b" : uiStyle === "catcafe" ? "#fffefb" : "#ffffff";
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.appendChild(meta);
  }
  meta.content = color;
}

function pickHostIcon(name: string) {
  const low = name.toLowerCase();
  if (low.includes("win") || low.includes("server") || low.includes("linux") || low.includes("nas")) {
    return <Server size={15} />;
  }
  if (low.includes("air") || low.includes("book") || low.includes("laptop")) {
    return <Laptop size={15} />;
  }
  return <Monitor size={15} />;
}

function topicStatusClass(status: Topic["status"]): string {
  if (status === "working") return "is-working";
  if (status === "needs_reply") return "is-needs-reply";
  if (status === "error") return "is-error";
  return "is-idle";
}

function topicStatusLabel(
  status: Topic["status"] | undefined,
  online: boolean,
  statusKnown: boolean,
  locale: Locale,
): string {
  if (!statusKnown) return tr("连接中…", "Connecting…", locale);
  if (!online) return tr("离线", "Offline", locale);
  if (status === "working") return tr("干活中", "Working", locale);
  if (status === "needs_reply") return tr("等你回复", "Needs reply", locale);
  if (status === "error") return tr("出错了", "Error", locale);
  return tr("在线", "Online", locale);
}

export function MobileRelayApp({ initialPairError }: MobileRelayAppProps) {
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  const [uiStyle, setUiStyle] = useState<UIStyle>(() => readCachedUIStyle());
  const [localePref, setLocalePref] = useState<LocalePref>("auto");
  const [resolvedLocale, setResolvedLocale] = useState<Locale>(() => detectBrowserLocale());
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(() =>
    localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, detectBrowserLocale()),
  );
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());

  const [sheet, setSheet] = useState<MobileSheet>(() =>
    snap.hosts.length === 0 ? "devices" : "none",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [topicFilter, setTopicFilter] = useState<TopicQuickFilter>("all");
  const [inboxTab, setInboxTab] = useState<"pending" | "history">("pending");
  const [inboxScope, setInboxScope] = useState<"all" | "current">("all");
  const [resolvingAprId, setResolvingAprId] = useState("");

  // Active host state
  const [agents, setAgents] = useState<Agent[]>([]);
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [activeTopicId, setActiveTopicId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesTopicId, setMessagesTopicId] = useState("");
  const [activeAgents, setActiveAgents] = useState<string[]>([]);
  const [activeAgentStates, setActiveAgentStates] = useState<Record<string, ActiveAgentState>>({});
  const [topicQueue, setTopicQueue] = useState<TopicQueueSnapshot | null>(null);
  const [topicWorks, setTopicWorks] = useState<Work[]>([]);
  const [topicApprovals, setTopicApprovals] = useState<Record<string, Approval>>({});
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [oldestSeq, setOldestSeq] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [hostLoadError, setHostLoadError] = useState("");
  const [pendingByHost, setPendingByHost] = useState<Record<string, MultiHostInboxEntry[]>>({});
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);

  // Scroll & timeline state
  const topicCacheRef = useRef<Map<string, CachedTopicView>>(new Map());
  const timelineRef = useRef<HTMLElement | null>(null);
  const timelineInnerRef = useRef<HTMLDivElement | null>(null);
  const topSentinelRef = useRef<HTMLDivElement | null>(null);
  const scrolledTopicRef = useRef("");
  const lastTailIdRef = useRef("");
  const isPinnedBottomRef = useRef(true);
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  // Composer & visual viewport state
  const [composerFocused, setComposerFocused] = useState(false);
  const [externalFillRequest, setExternalFillRequest] = useState<{ id: number; text: string } | null>(null);
  const [viewportStyle, setViewportStyle] = useState<CSSProperties | undefined>(undefined);

  // Topic settings & new topic state
  const [titleDraft, setTitleDraft] = useState("");
  const [endlessGoalDraft, setEndlessGoalDraft] = useState("");
  const [topicSettingsBusy, setTopicSettingsBusy] = useState(false);
  const [newTopicTitle, setNewTopicTitle] = useState("");
  const [newTopicProjectId, setNewTopicProjectId] = useState("");
  const [creatingTopic, setCreatingTopic] = useState(false);

  // File preview & lightbox state
  const [filePreviewRef, setFilePreviewRef] = useState("");
  const [filePreviewData, setFilePreviewData] = useState<TopicFilePreview | null>(null);
  const [filePreviewLoading, setFilePreviewLoading] = useState(false);
  const [filePreviewError, setFilePreviewError] = useState("");
  const [lightboxImg, setLightboxImg] = useState<LightboxOpenRequest | null>(null);
  const topicImages = useMemo(
    () => collectTopicImages(messages, activeTopicId || undefined),
    [messages, activeTopicId],
  );
  const resolvedLightbox = useMemo(
    () => (lightboxImg ? resolveLightboxGallery(lightboxImg, topicImages) : null),
    [lightboxImg, topicImages],
  );

  // Pairing & device management state
  const [pairInput, setPairInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState(initialPairError ?? "");
  const [confirmRemoveHostId, setConfirmRemoveHostId] = useState("");
  const [toastMsg, setToastMsg] = useState("");
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scanStopRef = useRef<(() => void) | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
    window.setTimeout(() => {
      setToastMsg((cur) => (cur === msg ? "" : cur));
    }, 2400);
  }, []);

  // Theme & UI style sync (including dynamic status bar theme-color)
  useEffect(() => {
    document.documentElement.dataset.uiStyle = uiStyle;
    writeCachedUIStyle(uiStyle);
    syncThemeColorMeta(resolveDocumentTheme(themeChoice), uiStyle);
  }, [uiStyle, themeChoice]);

  useEffect(() => {
    const apply = () => {
      const resolved = resolveDocumentTheme(themeChoice);
      document.documentElement.dataset.theme = resolved;
      syncThemeColorMeta(resolved, uiStyle);
    };
    apply();
    try {
      localStorage.setItem(THEME_KEY, themeChoice);
    } catch {
      // ignore
    }
    if (themeChoice !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [themeChoice, uiStyle]);

  // Adapt cleanly to iOS Safari / Android Chrome soft keyboard via visualViewport
  useEffect(() => {
    const vv = typeof window !== "undefined" ? window.visualViewport : null;
    if (!vv) return;
    const syncViewport = () => {
      const height = Math.round(vv.height);
      const top = Math.max(0, Math.round(vv.offsetTop));
      if (height > 0 && (Math.abs(height - window.innerHeight) > 4 || top > 0)) {
        setViewportStyle({ height: `${height}px`, top: `${top}px`, bottom: "auto" });
      } else {
        setViewportStyle(undefined);
      }
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    return () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
    };
  }, []);

  const activeHost: RelayHostState | undefined = useMemo(
    () => snap.hosts.find((h) => h.deviceId === snap.activeHostId) ?? snap.hosts[0],
    [snap.hosts, snap.activeHostId],
  );

  const activeTopic: Topic | undefined = useMemo(
    () => topics.find((t) => t.id === activeTopicId) ?? topics[0],
    [topics, activeTopicId],
  );

  const readyAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  // Refresh cross-host inbox counts across all online hosts
  const refreshAllHostsInbox = useCallback(async () => {
    const onlineHosts = relayClient.getSnapshot().hosts.filter((h) => h.online);
    const nextMap: Record<string, MultiHostInboxEntry[]> = {};
    await Promise.all(
      onlineHosts.map(async (host) => {
        try {
          const res = await relayClient.request("/api/v1/inbox", { method: "GET" }, host.deviceId);
          if (!res.ok) return;
          const inbox = res.json<InboxSnapshot>();
          const topicsRes = await relayClient.request("/api/v1/topics", { method: "GET" }, host.deviceId);
          const hostTopics = topicsRes.ok ? (topicsRes.json<{ topics: Topic[] }>().topics ?? []) : [];
          const entries = buildInboxPendingEntries(inbox.pendingApprovals ?? [], hostTopics);
          nextMap[host.deviceId] = entries.map((e) => ({
            ...e,
            hostId: host.deviceId,
            hostName: host.deviceName,
          }));
          if (host.deviceId === relayClient.getActiveHostId()) {
            setHandledApprovals(inbox.handledApprovals ?? []);
          }
        } catch {
          // ignore offline/transient host errors
        }
      }),
    );
    setPendingByHost(nextMap);
  }, []);

  const activeHostId = activeHost?.deviceId ?? "";
  const activeHostName = activeHost?.deviceName ?? "";
  const activeHostOnline = Boolean(activeHost?.online);
  const activeHostStatusKnown = Boolean(activeHost?.statusKnown);
  const activeHostSessionReady = Boolean(activeHost?.sessionReady);

  // Load active host data (agents, harnesses for model/effort badges, projects, topics, inbox)
  const applyHostStyleSnapshot = useCallback(
    (styleSnap: UIStyleSnapshot, hostId: string) => {
      if (styleSnap.style) setUiStyle(styleSnap.style);
      const nextPref = normalizeLocalePref(styleSnap.locale);
      const nextResolved = normalizeResolvedLocale(styleSnap.resolvedLocale, detectBrowserLocale());
      setLocalePref(nextPref);
      setResolvedLocale(nextResolved);
      if (hostId) {
        writeCachedLocale(nextPref, nextResolved, hostId);
      }
      if (styleSnap.presets?.length) {
        setCatPresets(styleSnap.presets);
      }
      if (styleSnap.agents) {
        setAgents(styleSnap.agents);
      }
    },
    [],
  );

  useEffect(() => {
    syncDocumentLang(resolvedLocale);
  }, [resolvedLocale]);

  const activeHostIdRef = useRef(activeHostId);
  activeHostIdRef.current = activeHostId;
  const hostLoadSeqRef = useRef(0);

  useEffect(() => {
    hostLoadSeqRef.current += 1;
    if (!activeHostId) {
      const browserLoc = detectBrowserLocale();
      setLocalePref("auto");
      setResolvedLocale(browserLoc);
      setCatPresets(localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, browserLoc));
      return;
    }
    const cached = readCachedLocale(activeHostId);
    setLocalePref(cached.locale);
    setResolvedLocale(cached.resolvedLocale);
    setCatPresets(localizeCatCafePresets(DEFAULT_CAT_CAFE_PRESETS, cached.resolvedLocale));
  }, [activeHostId]);

  const i18nCtxValue = useMemo(
    () => createI18nContextValue(localePref, resolvedLocale),
    [localePref, resolvedLocale],
  );
  const L = i18nCtxValue.L;

  const loadActiveHostData = useCallback(async () => {
    const reqHostId = activeHostId;
    const reqSeq = ++hostLoadSeqRef.current;
    const isStale = () =>
      reqSeq !== hostLoadSeqRef.current || activeHostIdRef.current !== reqHostId;

    if (!reqHostId) {
      setAgents([]);
      setHarnesses([]);
      setProjects([]);
      setTopics([]);
      setMessages([]);
      setActiveTopicId("");
      return;
    }
    if (activeHostStatusKnown && !activeHostOnline) {
      return;
    }
    setHostLoadError("");
    try {
      await relayClient.ensureSession(reqHostId);
      if (isStale()) return;
      const [styleSnap, agList, harnessRes, projList, tpList, inboxSnap] = await Promise.all([
        api.getUIStyle().catch(() => null),
        api.listAgents(),
        api.listHarnesses(false).catch(() => null),
        api.listProjects().catch(() => [] as Project[]),
        api.listTopics(),
        api.getInbox().catch(() => null),
      ]);
      if (isStale()) return;
      if (styleSnap) {
        applyHostStyleSnapshot(styleSnap, reqHostId);
      }
      if (!styleSnap?.agents) {
        setAgents(agList);
      }
      if (harnessRes && harnessRes.length > 0) {
        syncDetectedHarnesses(harnessRes);
        setHarnesses(harnessRes);
      }
      setProjects(projList);
      setTopics(tpList);
      if (inboxSnap) {
        setHandledApprovals(inboxSnap.handledApprovals ?? []);
        const entries = buildInboxPendingEntries(inboxSnap.pendingApprovals ?? [], tpList);
        const displayName =
          relayClient.getSnapshot().hosts.find((h) => h.deviceId === reqHostId)?.deviceName ??
          activeHostName;
        setPendingByHost((prev) => ({
          ...prev,
          [reqHostId]: entries.map((e) => ({
            ...e,
            hostId: reqHostId,
            hostName: displayName,
          })),
        }));
      }
      setActiveTopicId((prev) => {
        if (prev && tpList.some((t) => t.id === prev)) return prev;
        return tpList[0]?.id ?? "";
      });
      reconnectGlobalEvents();
    } catch (e) {
      if (isStale()) return;
      setHostLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown, applyHostStyleSnapshot]);

  useEffect(() => {
    if (!activeHostId) return;
    if (activeHostStatusKnown && !activeHostOnline) return;
    void loadActiveHostData();
  }, [activeHostId, activeHostOnline, activeHostStatusKnown, activeHostSessionReady, loadActiveHostData]);

  // Global SSE subscription on active host
  useEffect(() => {
    const subscribedHostId = activeHost?.deviceId ?? "";
    if (!subscribedHostId || !activeHost?.sessionReady) return;
    const isCurrentHost = () => activeHostIdRef.current === subscribedHostId;
    return subscribeGlobalEvents({
      onTopicUpdated: (updated) => {
        if (!isCurrentHost()) return;
        setTopics((prev) => {
          const idx = prev.findIndex((t) => t.id === updated.id);
          if (idx < 0) return [updated, ...prev];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
      },
      onTopicDeleted: ({ topicId }) => {
        if (!isCurrentHost()) return;
        setTopics((prev) => prev.filter((t) => t.id !== topicId));
      },
      onApprovalUpdated: () => {
        if (!isCurrentHost()) return;
        void refreshAllHostsInbox();
      },
      onAgentsChanged: ({ agents: next }) => {
        if (!isCurrentHost()) return;
        if (next) setAgents(next);
        void api
          .listHarnesses(false)
          .then((res) => {
            if (!isCurrentHost()) return;
            if (res && res.length > 0) {
              syncDetectedHarnesses(res);
              setHarnesses(res);
            }
          })
          .catch(() => {});
      },
      onUIStyleChanged: (styleSnap) => {
        if (!isCurrentHost()) return;
        applyHostStyleSnapshot(styleSnap, subscribedHostId);
      },
      onPluginsUpdated: ({ presets }) => {
        if (!isCurrentHost()) return;
        if (presets && presets.length > 0) {
          setCatPresets(presets);
        }
      },
    });
  }, [activeHost?.deviceId, activeHost?.sessionReady, applyHostStyleSnapshot, refreshAllHostsInbox]);

  const saveTopicCache = useCallback(
    (cacheKey: string, view: CachedTopicView) => {
      const m = topicCacheRef.current;
      m.delete(cacheKey);
      m.set(cacheKey, view);
      if (m.size > TOPIC_CACHE_MAX) {
        const oldestKey = m.keys().next().value;
        if (oldestKey) m.delete(oldestKey);
      }
    },
    [],
  );

  // Load messages, activeAgents, queue, works & subscribe to active topic SSE
  useEffect(() => {
    const tid = activeTopic?.id;
    if (!tid || !activeHostId) {
      setMessages([]);
      setMessagesTopicId("");
      setActiveAgents([]);
      setActiveAgentStates({});
      setTopicQueue(null);
      setTopicWorks([]);
      setHasMoreMessages(false);
      setOldestSeq(0);
      return;
    }
    const cacheKey = `${activeHostId}:${tid}`;
    const cached = topicCacheRef.current.get(cacheKey);
    if (cached) {
      setMessages(cached.messages);
      setMessagesTopicId(tid);
      setTopicApprovals(cached.approvals);
      setActiveAgents(cached.activeAgents);
      setActiveAgentStates({});
      setTopicQueue(cached.queue);
      setTopicWorks(cached.works);
      setHasMoreMessages(cached.hasMore);
      setOldestSeq(cached.oldestSeq);
    } else {
      setMessages([]);
      setMessagesTopicId("");
      setActiveAgents([]);
      setActiveAgentStates({});
      setTopicQueue(null);
      setTopicWorks([]);
      setHasMoreMessages(false);
      setOldestSeq(0);
    }
    if (!activeHostSessionReady) {
      return;
    }
    let cancelled = false;
    setMessagesLoading(!cached);
    void Promise.all([
      api.listMessages(tid, { compact: true, limit: MOBILE_PAGE_LIMIT }),
      api.listApprovals({ topicId: tid, limit: 50 }).catch(() => ({ approvals: [] as Approval[] })),
      api.listWorks({ topicId: tid, limit: 30 }).catch(() => ({ works: [] as Work[] })),
    ])
      .then(([res, aprRes, worksRes]) => {
        if (cancelled) return;
        const list = res.messages ?? [];
        const aprMap: Record<string, Approval> = {};
        for (const a of aprRes.approvals ?? []) {
          aprMap[a.id] = a;
        }
        const nextActive = res.activeAgents ?? [];
        const nextStates = res.activeAgentStates ?? {};
        const nextQueue = res.queue ?? null;
        const nextWorks = worksRes.works ?? [];
        const nextHasMore = Boolean(res.hasMore);
        const nextOldest = res.oldestSeq ?? list[0]?.seq ?? 0;
        setMessages(list);
        setMessagesTopicId(tid);
        setTopicApprovals(aprMap);
        setActiveAgents(nextActive);
        setActiveAgentStates(nextStates);
        setTopicQueue(nextQueue);
        setTopicWorks(nextWorks);
        setHasMoreMessages(nextHasMore);
        setOldestSeq(nextOldest);
        saveTopicCache(cacheKey, {
          messages: list,
          approvals: aprMap,
          activeAgents: nextActive,
          queue: nextQueue,
          works: nextWorks,
          hasMore: nextHasMore,
          oldestSeq: nextOldest,
        });
        const lastSeq = list[list.length - 1]?.seq ?? 0;
        if (lastSeq > 0) {
          void api.markTopicRead(tid, lastSeq).catch(() => {});
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setMessagesLoading(false);
      });

    const unsub = subscribeTopicEvents(tid, {
      onMessageCreated: (m) => {
        setMessagesTopicId(tid);
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "message_created", message: m }));
      },
      onDelta: (d) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "delta", delta: d }));
        setActiveAgentStates((prev) =>
          touchActiveAgentEvent(prev, d.agentId, d.timestamp, d.messageId),
        );
      },
      onToolEvent: (ev) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "tool_event", data: ev }));
        setActiveAgentStates((prev) =>
          touchActiveAgentEvent(prev, ev.agentId, ev.event.timestamp, ev.messageId),
        );
      },
      onToolProgress: (ev) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "tool_progress", data: ev }));
        setActiveAgentStates((prev) =>
          touchActiveAgentEvent(prev, ev.agentId, ev.timestamp, ev.messageId),
        );
      },
      onMessageWorksUpdated: (d) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "message_works_updated", data: d }));
        void api
          .listWorks({ topicId: tid, limit: 30 })
          .then((r) => setTopicWorks(r.works ?? []))
          .catch(() => {});
      },
      onMessageUsageUpdated: (d) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "message_usage_updated", data: d }));
      },
      onMessageDone: (m) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "message_done", message: m }));
        if (m.seq > 0) void api.markTopicRead(tid, m.seq).catch(() => {});
      },
      onMessageDeleted: ({ messageId }) => {
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
      },
      onAgentStatus: (st) => {
        const { agentId, status } = st;
        setActiveAgents((prev) => {
          if (status === "working") {
            return prev.includes(agentId) ? prev : [...prev, agentId];
          }
          return prev.filter((id) => id !== agentId);
        });
        setActiveAgentStates((prev) => {
          if (status !== "working") {
            if (!(agentId in prev)) return prev;
            const next = { ...prev };
            delete next[agentId];
            return next;
          }
          const cur = prev[agentId];
          return {
            ...prev,
            [agentId]: {
              agentId,
              messageId: st.messageId ?? cur?.messageId,
              activity: cur?.activity,
              startedAt: st.startedAt ?? cur?.startedAt,
              lastEventAt: st.lastEventAt ?? cur?.lastEventAt,
            },
          };
        });
      },
      onQueueUpdated: (nextQueue) => {
        setTopicQueue(nextQueue);
      },
      onTopicUpdated: (tp) => {
        setTopics((prev) => prev.map((t) => (t.id === tp.id ? tp : t)));
      },
      onApprovalUpdated: (apr) => {
        setTopicApprovals((prev) => ({ ...prev, [apr.id]: apr }));
        void refreshAllHostsInbox();
      },
    });

    return () => {
      cancelled = true;
      unsub();
    };
  }, [activeTopic?.id, activeHostId, activeHostSessionReady, refreshAllHostsInbox, saveTopicCache]);

  const handleLoadOlderMessages = useCallback(async () => {
    const tid = activeTopic?.id;
    if (!tid || !activeHostId || !hasMoreMessages || loadingOlder || oldestSeq <= 0) return;
    setLoadingOlder(true);
    try {
      const res = await api.listMessages(tid, {
        compact: true,
        limit: MOBILE_PAGE_LIMIT,
        beforeSeq: oldestSeq,
      });
      const older = res.messages ?? [];
      const nextHasMore = Boolean(res.hasMore);
      const nextOldest = res.oldestSeq ?? older[0]?.seq ?? oldestSeq;
      const el = timelineRef.current;
      if (el) {
        prependAnchorRef.current = { scrollHeight: el.scrollHeight, scrollTop: el.scrollTop };
      }
      setMessages((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        const merged = [...older.filter((m) => !seen.has(m.id)), ...prev];
        saveTopicCache(`${activeHostId}:${tid}`, {
          messages: merged,
          approvals: topicApprovals,
          activeAgents,
          queue: topicQueue,
          works: topicWorks,
          hasMore: nextHasMore,
          oldestSeq: nextOldest,
        });
        return merged;
      });
      setHasMoreMessages(nextHasMore);
      setOldestSeq(nextOldest);
    } catch {
      prependAnchorRef.current = null;
      showToast(L("加载更早消息失败", "Failed to load earlier messages"));
    } finally {
      setLoadingOlder(false);
    }
  }, [
    activeTopic?.id,
    activeHostId,
    hasMoreMessages,
    loadingOlder,
    oldestSeq,
    saveTopicCache,
    topicApprovals,
    activeAgents,
    topicQueue,
    topicWorks,
    showToast,
    L,
  ]);

  // Auto-load older messages when scrolling near top
  useEffect(() => {
    const root = timelineRef.current;
    const sentinel = topSentinelRef.current;
    if (!root || !sentinel || !hasMoreMessages || loadingOlder) return;
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting) && scrolledTopicRef.current === activeTopic?.id) {
          void handleLoadOlderMessages();
        }
      },
      { root, rootMargin: "160px 0px 0px 0px" },
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [hasMoreMessages, loadingOlder, activeTopic?.id, handleLoadOlderMessages]);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    const dist = Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
    const pinned = dist <= BOTTOM_PIN_THRESHOLD;
    isPinnedBottomRef.current = pinned;
    if (pinned) {
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
    } else {
      setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
    }
  }, []);

  const jumpToBottom = useCallback((smooth = true) => {
    const el = timelineRef.current;
    if (!el) return;
    isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
  }, []);

  // Pre-paint scroll anchoring: instant bottom on topic switch, preserve anchor on prepend,
  // follow tail when pinned or show "new message" pill when scrolled up.
  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    const anchor = prependAnchorRef.current;
    if (anchor) {
      prependAnchorRef.current = null;
      const delta = el.scrollHeight - anchor.scrollHeight;
      if (delta > 0) {
        el.scrollTop = anchor.scrollTop + delta;
      }
      return;
    }
    const tid = activeTopic?.id ?? "";
    if (!tid || messagesTopicId !== tid || messages.length === 0) return;
    const tailMsg = messages[messages.length - 1];
    const tailId = tailMsg?.id ?? "";
    if (scrolledTopicRef.current !== tid) {
      scrolledTopicRef.current = tid;
      lastTailIdRef.current = tailId;
      isPinnedBottomRef.current = true;
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      el.scrollTop = el.scrollHeight;
      const raf = window.requestAnimationFrame(() => {
        if (timelineRef.current && scrolledTopicRef.current === tid) {
          timelineRef.current.scrollTop = timelineRef.current.scrollHeight;
        }
      });
      return () => window.cancelAnimationFrame(raf);
    }
    if (tailId && lastTailIdRef.current !== tailId) {
      lastTailIdRef.current = tailId;
      if (isPinnedBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      } else if (tailMsg && tailMsg.channel !== "dm") {
        setHasUnreadBelow(true);
      }
    }
  }, [activeTopic?.id, messagesTopicId, messages]);

  // Keep pinned to bottom while streaming text grows or lazy images settle
  useEffect(() => {
    const inner = timelineInnerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = timelineRef.current;
      if (!el || scrolledTopicRef.current !== activeTopic?.id) return;
      if (isPinnedBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [activeTopic?.id]);

  // Refresh cross-host inbox when opening the inbox sheet
  useEffect(() => {
    if (sheet === "inbox") {
      void refreshAllHostsInbox();
    }
  }, [sheet, refreshAllHostsInbox]);

  const totalPendingCount = useMemo(
    () => Object.values(pendingByHost).reduce((acc, arr) => acc + arr.length, 0),
    [pendingByHost],
  );

  const visibleInboxEntries = useMemo(() => {
    const all =
      inboxScope === "all"
        ? Object.values(pendingByHost).flat()
        : pendingByHost[activeHost?.deviceId ?? ""] ?? [];
    return all.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));
  }, [pendingByHost, inboxScope, activeHost?.deviceId]);

  const filteredTopics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    let list = topics.filter((t) => !t.archived);
    if (topicFilter === "active") {
      list = list.filter((t) => t.status === "working");
    } else if (topicFilter === "unread") {
      list = list.filter((t) => t.unreadCount > 0);
    } else if (topicFilter === "needs_reply") {
      list = list.filter((t) => t.status === "needs_reply" || t.status === "error");
    } else if (topicFilter === "pinned") {
      list = list.filter((t) => t.pinned);
    }
    if (!q) return list;
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.statusNote ?? "").toLowerCase().includes(q) ||
        (t.needsReplyNote ?? "").toLowerCase().includes(q) ||
        t.projects.some((p) => p.name.toLowerCase().includes(q)),
    );
  }, [topics, searchQuery, topicFilter]);

  const activeAttentionTopics = useMemo(
    () => filteredTopics.filter((t) => t.status !== "idle"),
    [filteredTopics],
  );

  const recentIdleTopics = useMemo(
    () => filteredTopics.filter((t) => t.status === "idle"),
    [filteredTopics],
  );

  const handleSendMessage = useCallback(
    async (content: string, attachmentIds: string[], delivery?: DeliveryMode) => {
      if (!activeTopic) throw new Error(L("当前没有选中的话题", "No topic selected"));
      isPinnedBottomRef.current = true;
      const res = await api.postMessage(activeTopic.id, content, {
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        delivery,
      });
      if (res.queue) {
        setTopicQueue(res.queue);
      }
      return { queued: Boolean(res.queued) };
    },
    [activeTopic, L],
  );

  const handleCancelTopic = useCallback(
    async (keepQueue = true, agentId?: string) => {
      if (!activeTopic) return;
      try {
        const res = await api.cancelTopic(activeTopic.id, { keepQueue, agentId });
        if (res.queue) setTopicQueue(res.queue);
        showToast(agentId ? L("已停止该成员", "Member stopped") : L("已停止当前运行", "Stopped"));
      } catch (e) {
        showToast(e instanceof Error ? e.message : L("停止失败", "Failed to stop"));
      }
    },
    [activeTopic, showToast, L],
  );

  const handleDismissStatus = useCallback(async () => {
    if (!activeTopic) return;
    try {
      const updated = await api.dismissNeedsReply(activeTopic.id);
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(L("已标为已知晓", "Marked as acknowledged"));
      void refreshAllHostsInbox();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    }
  }, [activeTopic, showToast, refreshAllHostsInbox, L]);

  const handleChangeAgentEfforts = useCallback(
    async (nextEfforts: Record<string, string>) => {
      if (!activeTopic) return;
      try {
        const updated = await api.updateTopic(activeTopic.id, { agentEfforts: nextEfforts });
        setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      } catch (e) {
        showToast(
          e instanceof Error ? e.message : L("调整思考强度失败", "Failed to update reasoning effort"),
        );
      }
    },
    [activeTopic, showToast, L],
  );

  const selectTopic = useCallback(
    (tid: string, targetHostId?: string) => {
      const nextHostId = targetHostId || activeHostId;
      if (targetHostId && targetHostId !== activeHostId) {
        relayClient.setActiveHost(targetHostId);
      }
      if (tid !== activeTopicId || (targetHostId && targetHostId !== activeHostId)) {
        scrolledTopicRef.current = "";
        lastTailIdRef.current = "";
        isPinnedBottomRef.current = true;
        setShowJumpToBottom(false);
        setHasUnreadBelow(false);
        const cached = nextHostId ? topicCacheRef.current.get(`${nextHostId}:${tid}`) : undefined;
        if (cached) {
          setMessages(cached.messages);
          setMessagesTopicId(tid);
          setTopicApprovals(cached.approvals);
          setActiveAgents(cached.activeAgents);
          setActiveAgentStates({});
          setTopicQueue(cached.queue);
          setTopicWorks(cached.works);
          setHasMoreMessages(cached.hasMore);
          setOldestSeq(cached.oldestSeq);
          setMessagesLoading(false);
        } else {
          setMessages([]);
          setMessagesTopicId("");
          setActiveAgents([]);
          setActiveAgentStates({});
          setTopicQueue(null);
          setTopicWorks([]);
          setHasMoreMessages(false);
          setOldestSeq(0);
          setMessagesLoading(true);
        }
        setActiveTopicId(tid);
      }
      setSheet("none");
    },
    [activeHostId, activeTopicId],
  );

  const openNewTopicSheet = () => {
    setNewTopicTitle("");
    setNewTopicProjectId(activeTopic?.projects[0]?.id ?? "");
    setSheet("newTopic");
  };

  const handleCreateTopicSubmit = async () => {
    if (!activeHost || creatingTopic) return;
    setCreatingTopic(true);
    try {
      const created = await api.createTopic({
        title: newTopicTitle.trim() || undefined,
        projectIds: newTopicProjectId ? [newTopicProjectId] : undefined,
      });
      setTopics((prev) => [created, ...prev].sort(compareTopics));
      selectTopic(created.id);
      setMessagesTopicId(created.id);
      setMessagesLoading(false);
      showToast(L("已创建新话题", "Topic created"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("创建话题失败", "Failed to create topic"));
    } finally {
      setCreatingTopic(false);
    }
  };

  const openTopicSettingsSheet = () => {
    if (!activeTopic) return;
    setTitleDraft(activeTopic.title);
    setEndlessGoalDraft(activeTopic.endlessGoal ?? "");
    setSheet("topicSettings");
  };

  const handleSetLeadAgent = async (agentId: string) => {
    if (!activeTopic || topicSettingsBusy) return;
    setTopicSettingsBusy(true);
    try {
      const nextLead = activeTopic.leadAgentId === agentId ? "" : agentId;
      const updated = await api.updateTopic(activeTopic.id, { leadAgentId: nextLead });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(nextLead ? L("已更新本话题统筹", "Topic lead updated") : L("已取消本话题统筹", "Topic lead cleared"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("设置失败", "Failed to update"));
    } finally {
      setTopicSettingsBusy(false);
    }
  };

  const handleToggleEndless = async () => {
    if (!activeTopic || topicSettingsBusy) return;
    setTopicSettingsBusy(true);
    try {
      const nextEnabled = !activeTopic.endlessMode;
      const updated = await api.updateTopic(activeTopic.id, { endlessMode: nextEnabled });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(nextEnabled ? L("已开启无穷模式", "Endless mode enabled") : L("已关闭无穷模式", "Endless mode disabled"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("切换失败", "Failed to toggle"));
    } finally {
      setTopicSettingsBusy(false);
    }
  };

  const handleSaveEndlessGoal = async () => {
    if (!activeTopic || topicSettingsBusy) return;
    setTopicSettingsBusy(true);
    try {
      const updated = await api.updateTopic(activeTopic.id, {
        endlessGoal: endlessGoalDraft.trim(),
      });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(L("已保存无穷目标", "Endless goal saved"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("保存失败", "Failed to save"));
    } finally {
      setTopicSettingsBusy(false);
    }
  };

  const handleSaveTopicTitle = async () => {
    const clean = titleDraft.trim();
    if (!activeTopic || !clean || clean === activeTopic.title || topicSettingsBusy) return;
    setTopicSettingsBusy(true);
    try {
      const updated = await api.updateTopic(activeTopic.id, { title: clean });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(L("已更新标题", "Title updated"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("更新标题失败", "Failed to update title"));
    } finally {
      setTopicSettingsBusy(false);
    }
  };

  const handleTogglePinTopic = async () => {
    if (!activeTopic || topicSettingsBusy) return;
    setTopicSettingsBusy(true);
    try {
      const updated = await api.updateTopic(activeTopic.id, { pinned: !activeTopic.pinned });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      showToast(updated.pinned ? L("已置顶话题", "Topic pinned") : L("已取消置顶", "Topic unpinned"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    } finally {
      setTopicSettingsBusy(false);
    }
  };

  const handleArchiveActiveTopic = async () => {
    if (!activeTopic || topicSettingsBusy) return;
    setTopicSettingsBusy(true);
    try {
      const updated = await api.updateTopic(activeTopic.id, { archived: true });
      setTopics((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      const nextVisible = topics.find((t) => t.id !== activeTopic.id && !t.archived);
      setSheet("none");
      if (nextVisible) {
        selectTopic(nextVisible.id);
      } else {
        setActiveTopicId("");
      }
      showToast(L("已归档话题", "Topic archived"));
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("归档失败", "Failed to archive"));
    } finally {
      setTopicSettingsBusy(false);
    }
  };

  const handleOpenFilePreview = useCallback(
    (rawRef: string) => {
      if (!activeTopic) return;
      const parsed = parseFileRefRange(rawRef);
      setFilePreviewRef(rawRef);
      setFilePreviewData(null);
      setFilePreviewError("");
      setFilePreviewLoading(true);
      setSheet("filePreview");
      void api
        .getTopicFile(activeTopic.id, parsed.path, {
          start: parsed.startLine,
          end: parsed.endLine,
        })
        .then((data) => {
          setFilePreviewData(data);
        })
        .catch((e) => {
          setFilePreviewError(e instanceof Error ? e.message : L("读取文件失败", "Failed to load file"));
        })
        .finally(() => {
          setFilePreviewLoading(false);
        });
    },
    [activeTopic, L],
  );

  const handleResolveApproval = useCallback(
    async (
      approvalId: string,
      body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
    ) => {
      const updated = await api.resolveApproval(approvalId, {
        ...body,
        decidedBy: L("手机端", "Mobile"),
      });
      setTopicApprovals((prev) => ({ ...prev, [updated.id]: updated }));
      showToast(L("已回执", "Submitted"));
      void refreshAllHostsInbox();
    },
    [refreshAllHostsInbox, showToast, L],
  );

  const handleResolveDecision = useCallback(
    async (msgId: string, option: string) => {
      if (!activeTopic) return;
      try {
        const updated = await api.resolveDecision(
          activeTopic.id,
          msgId,
          option,
          L("手机端", "Mobile"),
        );
        setMessages((prev) => prev.map((m) => (m.id === updated.id ? updated : m)));
        showToast(L(`已拍板：${option}`, `Decided: ${option}`));
      } catch (e) {
        showToast(e instanceof Error ? e.message : L("拍板失败", "Decision failed"));
      }
    },
    [activeTopic, showToast, L],
  );

  const handleFillComposer = useCallback((text: string) => {
    setExternalFillRequest({ id: Date.now(), text });
  }, []);

  const handleResolveInboxApproval = async (
    entry: MultiHostInboxEntry,
    body: { decision: "approve" | "reject" | "choose"; option?: string },
  ) => {
    const apr = entry.approval;
    if (!apr || resolvingAprId) return;
    setResolvingAprId(apr.id);
    try {
      const payload = { ...body, decidedBy: L("手机端", "Mobile") };
      if (entry.hostId === activeHost?.deviceId) {
        const updated = await api.resolveApproval(apr.id, payload);
        setTopicApprovals((prev) => ({ ...prev, [updated.id]: updated }));
      } else {
        const res = await relayClient.request(
          `/api/v1/approvals/${encodeURIComponent(apr.id)}/resolve`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          },
          entry.hostId,
        );
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }
      showToast(
        body.option
          ? L(`已选：${body.option}`, `Selected: ${body.option}`)
          : body.decision === "approve"
            ? L("已批准", "Approved")
            : apr.kind === "decision"
              ? L("已跳过", "Skipped")
              : L("已拒绝", "Rejected"),
      );
      await refreshAllHostsInbox();
    } catch (e) {
      showToast(e instanceof Error ? e.message : L("操作失败", "Action failed"));
    } finally {
      setResolvingAprId("");
    }
  };

  const handlePairSubmit = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    setPairBusy(true);
    setPairError("");
    try {
      const host = await relayClient.pairFromPayload(text);
      setPairInput("");
      setSheet("none");
      showToast(L(`已加密配对：${host.deviceName}`, `Paired (E2EE): ${host.deviceName}`));
    } catch (e) {
      setPairError(e instanceof Error ? e.message : String(e));
    } finally {
      setPairBusy(false);
    }
  };

  const stopCameraScan = useCallback(() => {
    if (scanStopRef.current) {
      scanStopRef.current();
      scanStopRef.current = null;
    }
    setScanning(false);
  }, []);

  useEffect(() => () => stopCameraScan(), [stopCameraScan]);

  const closeSheet = useCallback(() => {
    stopCameraScan();
    setConfirmRemoveHostId("");
    setSheet("none");
  }, [stopCameraScan]);

  const startCameraScan = async () => {
    setPairError("");
    const DetectorCtor = (
      window as unknown as {
        BarcodeDetector?: new (opts: { formats: string[] }) => {
          detect: (src: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
        };
      }
    ).BarcodeDetector;
    if (!DetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      setPairError(
        L(
          "当前浏览器不支持网页直扫，请直接用手机系统相机扫二维码，或粘贴配对链接。",
          "In-browser QR scanning is not supported here. Scan the QR code with your phone's camera app or paste the pairing link.",
        ),
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      setScanning(true);
      const detector = new DetectorCtor({ formats: ["qr_code"] });
      let alive = true;
      scanStopRef.current = () => {
        alive = false;
        stream.getTracks().forEach((tr) => tr.stop());
      };

      window.setTimeout(() => {
        const video = videoRef.current;
        if (!video || !alive) return;
        video.srcObject = stream;
        void video.play();
        const tick = async () => {
          if (!alive || !videoRef.current) return;
          try {
            if (videoRef.current.readyState >= 2) {
              const codes = await detector.detect(videoRef.current);
              const hit = codes.find((c) => c.rawValue && c.rawValue.includes("#pair="));
              if (hit?.rawValue) {
                stopCameraScan();
                await handlePairSubmit(hit.rawValue);
                return;
              }
            }
          } catch {
            // keep scanning
          }
          if (alive) window.setTimeout(() => void tick(), 260);
        };
        void tick();
      }, 60);
    } catch {
      setPairError(
        L(
          "无法打开相机权限，请直接用手机系统相机扫描电脑端二维码。",
          "Could not access camera. Scan the desktop QR code with your phone's camera app instead.",
        ),
      );
      setScanning(false);
    }
  };

  const leadAgent = useMemo(
    () => (activeTopic?.leadAgentId ? agents.find((a) => a.id === activeTopic.leadAgentId) : undefined),
    [activeTopic?.leadAgentId, agents],
  );

  const agentById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const worksById = useMemo(() => {
    const map = new Map<string, Work>();
    for (const w of topicWorks) map.set(w.id, w);
    return map;
  }, [topicWorks]);

  const agentRuntimeMetaById = useMemo(() => {
    const map = new Map<string, AgentRuntimeBadgeMeta>();
    for (const a of agents) {
      const ov = activeTopic?.agentEfforts?.[a.id];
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
  }, [agents, harnesses, activeTopic?.agentEfforts]);

  const timelineItems = useMemo(
    () => (messagesTopicId === activeTopic?.id ? groupMobileTimelineItems(messages) : []),
    [messages, messagesTopicId, activeTopic?.id],
  );

  const effectiveActiveAgents = useMemo(() => {
    const ids = new Set<string>(activeAgents);
    for (const m of messages) {
      if (m.status === "streaming" && m.agentId) ids.add(m.agentId);
    }
    return Array.from(ids);
  }, [activeAgents, messages]);

  const recentResponderId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m.channel !== "dm" && m.senderType === "agent" && m.agentId) {
        return m.agentId;
      }
    }
    return activeTopic?.preferredAgentIds?.[0] ?? "";
  }, [messages, activeTopic?.preferredAgentIds]);

  const styleCtxVal = useMemo(() => ({ uiStyle, presets: catPresets }), [uiStyle, catPresets]);
  const isWorking = activeTopic?.status === "working" || effectiveActiveAgents.length > 0;
  const statusDismissible =
    activeTopic?.status === "needs_reply" || activeTopic?.status === "error";
  const hostConnecting = Boolean(activeHost && !activeHost.statusKnown);
  const hostConfirmedOffline = Boolean(activeHost && activeHost.statusKnown && !activeHost.online);
  const hasLoadedContent = timelineItems.length > 0 || topics.length > 0;
  const headerDotClass = hostConnecting
    ? "is-working"
    : !activeHost?.online
      ? "is-idle"
      : activeTopic && activeTopic.status !== "idle"
        ? topicStatusClass(activeTopic.status)
        : "is-on";

  const renderTopicRow = (t: Topic, idx: number) => {
    const topicLead = t.leadAgentId ? agentById.get(t.leadAgentId) : undefined;
    const primaryProj = t.projects[0];
    return (
      <div key={t.id}>
        {idx > 0 && <div className="m-bs-div" />}
        <button
          type="button"
          className={`m-bs-row${t.id === activeTopic?.id ? " is-selected" : ""}${t.unreadCount > 0 ? " is-unread" : ""}`}
          onClick={() => selectTopic(t.id)}
        >
          {topicLead ? (
            <AgentAvatar agent={topicLead} size={AVATAR_SIZE.compact} />
          ) : (
            <span className="m-bs-row-dotwrap">
              {t.status === "working" ? (
                <WorkingIndicator size={12} />
              ) : (
                <span className={`m-dot ${topicStatusClass(t.status)}`} />
              )}
            </span>
          )}
          <span className="m-bs-row-main">
            <span className="m-bs-row-title-line">
              {t.pinned && <Pin size={11} className="m-topic-pin-ico" />}
              <span className="m-bs-row-title">{t.title || L("未命名话题", "Untitled topic")}</span>
              {t.endlessMode && (
                <InfinityIcon size={12} className="m-topic-endless-ico" />
              )}
            </span>
            <span className={`m-bs-row-sub${t.status === "error" ? " is-err" : ""}`}>
              {primaryProj
                ? `${primaryProj.name}${t.needsReplyNote || t.statusNote ? ` · ${t.needsReplyNote || t.statusNote}` : ""}`
                : (t.needsReplyNote || t.statusNote || L("纯讨论", "General"))}
            </span>
          </span>
          {t.unreadCount > 0 ? (
            <span className="m-topic-unread">{t.unreadCount}</span>
          ) : t.status === "working" ? (
            <WorkingIndicator size={12} />
          ) : (
            <span className={`m-dot ${topicStatusClass(t.status)}`} />
          )}
        </button>
      </div>
    );
  };

  const filePreviewLines = useMemo(() => {
    if (!filePreviewData?.content) return [];
    return filePreviewData.content.split(/\r?\n/);
  }, [filePreviewData?.content]);

  return (
    <I18nContext.Provider value={i18nCtxValue}>
      <UIStyleContext.Provider value={styleCtxVal}>
        <div className="m-shell" style={viewportStyle}>
        {/* ================= Quiet Borderless Paper Header ================= */}
        <header className="m-header">
          {activeHost ? (
            <button
              type="button"
              className="m-head-txt"
              onClick={() => setSheet("topics")}
              aria-label={L("切换话题或电脑", "Switch topic or computer")}
            >
              <span className="m-head-title-line">
                <span className="m-head-title">
                  {activeTopic?.title || (hostLoadError ? L("连接异常", "Connection error") : L("暂无话题", "No topics"))}
                </span>
                {activeTopic?.endlessMode && (
                  <InfinityIcon size={13} className="m-head-endless-ico" />
                )}
              </span>
              <span className="m-head-sub">
                {headerDotClass === "is-working" ? (
                  <WorkingIndicator size={11} />
                ) : (
                  <span className={`m-dot ${headerDotClass}`} />
                )}
                <span className="m-head-host">{activeHost.deviceName}</span>
                {activeTopic?.projects[0] && (
                  <>
                    <span className="m-head-sep">·</span>
                    <span className="m-head-proj">{activeTopic.projects[0].name}</span>
                  </>
                )}
                <span className="m-head-sep">·</span>
                <span>
                  {topicStatusLabel(
                    activeTopic?.status,
                    activeHost.online,
                    activeHost.statusKnown,
                    resolvedLocale,
                  )}
                </span>
              </span>
            </button>
          ) : (
            <div className="m-head-txt">
              <span className="m-head-title">{L("猫咖远程工作台", "Clowder Remote")}</span>
              <span className="m-head-sub">
                <Lock size={11} />
                <span>{L("端到端加密", "End-to-end encrypted")}</span>
              </span>
            </div>
          )}

          <div className="m-head-right">
            {activeHost && (
              <button
                type="button"
                className={`m-inbox-pill${totalPendingCount === 0 ? " is-clear" : ""}`}
                onClick={() => setSheet("inbox")}
                aria-label={L(`收件箱，${totalPendingCount} 条待办`, `Inbox, ${totalPendingCount} pending`)}
              >
                <Inbox size={13} />
                <span>
                  {totalPendingCount > 0
                    ? L(`待办 ${totalPendingCount}`, `Inbox ${totalPendingCount}`)
                    : L("待办", "Inbox")}
                </span>
              </button>
            )}
            {activeHost && activeTopic && (
              <button
                type="button"
                className={`m-lead-btn${leadAgent ? " has-lead" : ""}`}
                onClick={openTopicSettingsSheet}
                title={
                  leadAgent
                    ? L(
                        `统筹：${leadAgent.displayName}（点击调整话题设置）`,
                        `Lead: ${leadAgent.displayName} (tap for topic settings)`,
                      )
                    : L("设置本话题统筹与选项", "Topic lead & settings")
                }
                aria-label={
                  leadAgent
                    ? L(`统筹：${leadAgent.displayName}`, `Lead: ${leadAgent.displayName}`)
                    : L("话题设置", "Topic settings")
                }
              >
                {leadAgent ? (
                  <>
                    <AgentAvatar agent={leadAgent} size={AVATAR_SIZE.control} />
                    <span className="m-lead-compass">
                      <Compass size={9} />
                    </span>
                  </>
                ) : (
                  <Compass size={15} />
                )}
              </button>
            )}
          </div>
        </header>

        {/* ================= Subtle Non-Destructive Connection Banner ================= */}
        {activeHost && hasLoadedContent && (hostConnecting || hostConfirmedOffline || hostLoadError) && (
          <div className={`m-conn-bar${hostConfirmedOffline || hostLoadError ? " is-warn" : ""}`}>
            {hostConnecting ? (
              <WorkingIndicator size={11} />
            ) : (
              <span className="m-dot is-needs-reply" />
            )}
            <span className="m-conn-bar-txt">
              {hostConnecting
                ? L("正在重连中继…", "Reconnecting to relay…")
                : hostConfirmedOffline
                  ? L(
                      `${activeHost.deviceName} 暂时离线，重连后自动同步`,
                      `${activeHost.deviceName} is offline — will sync when back online`,
                    )
                  : hostLoadError}
            </span>
            <button
              type="button"
              className="m-conn-bar-btn"
              onClick={() => {
                relayClient.wakeAndVerify();
                void loadActiveHostData();
              }}
            >
              {L("重试", "Retry")}
            </button>
          </div>
        )}

        {/* ================= Dismissible Needs-Reply / Error Banner ================= */}
        {activeHost?.online && activeTopic && statusDismissible && (
          <div className={`m-status-bar${activeTopic.status === "error" ? " is-err" : ""}`}>
            <span className={`m-dot ${topicStatusClass(activeTopic.status)}`} />
            <span className="m-status-bar-txt">
              {activeTopic.needsReplyNote ||
                activeTopic.statusNote ||
                (activeTopic.status === "error"
                  ? L("本话题运行出错", "Error in this topic")
                  : L("等待你的回复", "Waiting for your reply"))}
            </span>
            <button
              type="button"
              className="m-status-bar-btn"
              onClick={() => void handleDismissStatus()}
            >
              {L("已知晓", "Dismiss")}
            </button>
          </div>
        )}

        {/* ================= Full-Width Conversation Timeline ================= */}
        <div className="m-timeline-stage">
          <main
            className="m-timeline"
            ref={timelineRef}
            onScroll={handleTimelineScroll}
          >
            {!activeHost ? (
              <div className="m-empty-center">
                <div className="m-empty-ico">
                  <QrCode size={24} />
                </div>
                <h2>{L("连接你的电脑猫咖", "Connect to your desktop Clowder")}</h2>
                <p>
                  {L(
                    "所有通信经由端到端加密隧道直达本机，中继服务器仅盲转密文。",
                    "All traffic flows through an end-to-end encrypted tunnel directly to your computer; the relay server only forwards ciphertext.",
                  )}
                </p>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setSheet("devices")}
                >
                  <QrCode size={14} />
                  <span>{L("扫码配对电脑", "Scan QR to pair")}</span>
                </button>
              </div>
            ) : !hasLoadedContent && hostConnecting ? (
              <div className="m-empty-center">
                <div className="m-empty-ico">
                  <Lock size={22} />
                </div>
                <h2>{L(`正在连接 ${activeHost.deviceName}…`, `Connecting to ${activeHost.deviceName}…`)}</h2>
                <p>{L("端到端加密通道握手中，请稍候。", "Completing end-to-end encrypted handshake…")}</p>
              </div>
            ) : !hasLoadedContent && (hostConfirmedOffline || hostLoadError) ? (
              <div className="m-empty-center">
                <div className="m-empty-ico">
                  <Lock size={22} />
                </div>
                <h2>
                  {hostConfirmedOffline
                    ? L(`${activeHost.deviceName} 当前离线`, `${activeHost.deviceName} is offline`)
                    : L("连接暂时中断", "Connection interrupted")}
                </h2>
                <p>
                  {hostLoadError ||
                    L(
                      "确认目标电脑上的猫咖正在运行且已开启远程互联。",
                      "Make sure Clowder is running on your computer with remote access enabled.",
                    )}
                </p>
                <div className="m-empty-btns">
                  <button
                    type="button"
                    className="btn subtle"
                    onClick={() => {
                      relayClient.wakeAndVerify();
                      void loadActiveHostData();
                    }}
                  >
                    <RefreshCw size={14} />
                    <span>{L("重试连接", "Retry")}</span>
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    onClick={() => setSheet("devices")}
                  >
                    {L("管理设备", "Manage devices")}
                  </button>
                </div>
              </div>
            ) : messagesLoading && timelineItems.length === 0 ? (
              <div className="m-empty-center">
                <p>{L("正在解密同步话题…", "Decrypting and syncing topic…")}</p>
              </div>
            ) : !activeTopic ? (
              <div className="m-empty-center">
                <p>{L("这台电脑还没有话题", "No topics on this computer yet")}</p>
                <button type="button" className="btn primary" onClick={openNewTopicSheet}>
                  <Plus size={14} />
                  <span>{L("新建话题", "New Topic")}</span>
                </button>
              </div>
            ) : (
              <div className="m-timeline-inner" ref={timelineInnerRef}>
                {hasMoreMessages && (
                  <div ref={topSentinelRef} className="m-load-more-wrap">
                    <button
                      type="button"
                      className="m-load-more-btn"
                      disabled={loadingOlder}
                      onClick={() => void handleLoadOlderMessages()}
                    >
                      {loadingOlder
                        ? L("正在加载更早消息…", "Loading earlier messages…")
                        : L("加载更早消息", "Load earlier messages")}
                    </button>
                  </div>
                )}

                {timelineItems.length === 0 && (
                  <div className="m-empty-topic-hint">
                    {L(
                      "直接输入需求，或点左下角头像呼叫成员开始对话。",
                      "Type a message below, or tap the avatar at bottom-left to call a member.",
                    )}
                  </div>
                )}

                {timelineItems.map((item) => {
                  if (item.kind === "dm_group") {
                    return (
                      <MobileDmGroupRow
                        key={item.id}
                        messages={item.messages}
                        topicId={activeTopic.id}
                        agents={agents}
                        agentById={agentById}
                        onOpenFile={handleOpenFilePreview}
                        onFillComposer={handleFillComposer}
                        onSelectTopic={(tid) => selectTopic(tid)}
                      />
                    );
                  }
                  const msg = item.message;
                  const ag = msg.agentId ? agentById.get(msg.agentId) : undefined;
                  const isLead = Boolean(
                    msg.agentId && activeTopic.leadAgentId && msg.agentId === activeTopic.leadAgentId,
                  );
                  return (
                    <MobileMessageItem
                      key={msg.id}
                      msg={msg}
                      agent={ag}
                      isLead={isLead}
                      runtimeMeta={msg.agentId ? agentRuntimeMetaById.get(msg.agentId) : undefined}
                      agentRuntimeState={msg.agentId ? activeAgentStates[msg.agentId] : undefined}
                      topicId={activeTopic.id}
                      agents={agents}
                      agentById={agentById}
                      worksById={worksById}
                      approval={msg.approvalId ? topicApprovals[msg.approvalId] : undefined}
                      onResolveApproval={handleResolveApproval}
                      onResolveDecision={handleResolveDecision}
                      onOpenFile={handleOpenFilePreview}
                      onFillComposer={handleFillComposer}
                      onOpenLightbox={setLightboxImg}
                      onToast={showToast}
                    />
                  );
                })}
              </div>
            )}
          </main>

          {(showJumpToBottom || hasUnreadBelow) && (
            <button
              type="button"
              className={`m-jump-bottom${hasUnreadBelow ? " has-new" : ""}`}
              onClick={() => jumpToBottom(true)}
              aria-label={
                hasUnreadBelow
                  ? L("有新消息，点击回到底部", "New messages — jump to bottom")
                  : L("回到底部", "Jump to bottom")
              }
            >
              {hasUnreadBelow && <span className="m-jump-dot" />}
              <ArrowDown size={14} />
              {hasUnreadBelow && <span>{L("新消息", "New")}</span>}
            </button>
          )}
        </div>

        {/* ================= Thumb-Zone Quick Strip + Upgraded MobileComposer ================= */}
        {activeHost && (
          <footer className="m-bottom">
            {!composerFocused && (
              <div className="m-thumb-strip">
                <button
                  type="button"
                  className="m-chip"
                  onClick={() => setSheet("topics")}
                >
                  <List size={13} />
                  <span>{L("话题", "Topics")}</span>
                  {topics.filter((t) => !t.archived).length > 0 && (
                    <span className="m-chip-cnt">{topics.filter((t) => !t.archived).length}</span>
                  )}
                </button>
                <button
                  type="button"
                  className="m-chip"
                  onClick={() => setSheet("devices")}
                >
                  <span className={`m-dot ${activeHost.online ? "is-on" : "is-idle"}`} />
                  <span className="m-chip-label">{activeHost.deviceName}</span>
                  <ChevronDown size={12} />
                </button>
                <button
                  type="button"
                  className="m-chip"
                  onClick={() => setSheet("inbox")}
                >
                  <Inbox size={13} />
                  <span>{L("收件箱", "Inbox")}</span>
                  {totalPendingCount > 0 && (
                    <span className="m-chip-cnt is-warn">{totalPendingCount}</span>
                  )}
                </button>
              </div>
            )}

            {activeHost.online && activeTopic && (
              <MobileComposer
                draftKey={`mobile:${activeHost.deviceId}:${activeTopic.id}`}
                topicId={activeTopic.id}
                leadAgentId={activeTopic.leadAgentId}
                fallbackAgentId={recentResponderId}
                agents={agents}
                harnesses={harnesses}
                agentEfforts={activeTopic.agentEfforts ?? {}}
                onChangeAgentEfforts={handleChangeAgentEfforts}
                activeAgents={effectiveActiveAgents}
                isWorking={isWorking}
                endlessMode={Boolean(activeTopic.endlessMode)}
                queue={topicQueue}
                onQueueChange={setTopicQueue}
                onSend={handleSendMessage}
                onCancel={handleCancelTopic}
                onFocusChange={setComposerFocused}
                onToast={showToast}
                onOpenLightbox={setLightboxImg}
                externalFillRequest={externalFillRequest}
              />
            )}
          </footer>
        )}

        {/* ================= Bottom Sheet: Topics & Host Switcher ================= */}
        <MobileBottomSheet
          open={sheet === "topics"}
          onClose={closeSheet}
          ariaLabel={L("话题与设备", "Topics & Devices")}
          header={
            <>
              <h3>{L("话题与设备", "Topics & Devices")}</h3>
              <div className="m-bs-head-right">
                <button
                  type="button"
                  className="btn subtle btn-sm"
                  disabled={!activeHost?.online}
                  onClick={openNewTopicSheet}
                >
                  <Plus size={13} />
                  <span>{L("新话题", "New Topic")}</span>
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={closeSheet}
                  aria-label={L("关闭", "Close")}
                >
                  <X size={16} />
                </button>
              </div>
            </>
          }
        >
          <div className="m-dev-pills">
            {snap.hosts.map((h) => {
              const cnt = pendingByHost[h.deviceId]?.length ?? 0;
              return (
                <button
                  key={h.deviceId}
                  type="button"
                  className={`m-dev-pill${h.deviceId === activeHost?.deviceId ? " is-active" : ""}`}
                  onClick={() => relayClient.setActiveHost(h.deviceId)}
                >
                  <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
                  <span>{h.deviceName}</span>
                  {cnt > 0 && <span className="m-dev-pill-cnt">{cnt}</span>}
                </button>
              );
            })}
            <button
              type="button"
              className="m-dev-pill"
              onClick={() => setSheet("devices")}
            >
              <Plus size={13} />
              <span>{L("配对", "Pair")}</span>
            </button>
          </div>

          <div className="m-bs-search">
            <Search size={14} />
            <input
              type="text"
              enterKeyHint="search"
              placeholder={L("搜索话题或项目…", "Search topics or projects…")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSearchQuery("")}
                aria-label={L("清除搜索", "Clear search")}
              >
                <X size={13} />
              </button>
            )}
          </div>

          <div className="m-filter-pills">
            {(
              [
                { id: "all", label: L("全部", "All") },
                { id: "active", label: L("干活中", "Working") },
                { id: "unread", label: L("未读", "Unread") },
                { id: "needs_reply", label: L("待处理", "Needs attention") },
                { id: "pinned", label: L("置顶", "Pinned") },
              ] as const
            ).map((f) => (
              <button
                key={f.id}
                type="button"
                className={`m-filter-pill${topicFilter === f.id ? " is-active" : ""}`}
                onClick={() => setTopicFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>

          {activeAttentionTopics.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("进行中与待处理", "Active & Needs Attention")}</span>
                <span>{activeAttentionTopics.length}</span>
              </div>
              <div className="m-bs-group">
                {activeAttentionTopics.map((t, idx) => renderTopicRow(t, idx))}
              </div>
            </>
          )}

          {recentIdleTopics.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("最近话题", "Recent Topics")}</span>
                <span>{recentIdleTopics.length}</span>
              </div>
              <div className="m-bs-group">
                {recentIdleTopics.map((t, idx) => renderTopicRow(t, idx))}
              </div>
            </>
          )}

          {filteredTopics.length === 0 && (
            <div className="m-bs-empty">{L("没有匹配的话题", "No matching topics")}</div>
          )}
        </MobileBottomSheet>

        {/* ================= Bottom Sheet: New Topic ================= */}
        <MobileBottomSheet
          open={sheet === "newTopic"}
          onClose={closeSheet}
          expandable={false}
          ariaLabel={L("新建话题", "New Topic")}
          header={
            <>
              <h3>{L("新建话题", "New Topic")}</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={closeSheet}
                aria-label={L("关闭", "Close")}
              >
                <X size={16} />
              </button>
            </>
          }
        >
          <div className="m-bs-group m-form-card">
            <label className="m-form-field">
              <span className="m-form-label">{L("话题标题（可选）", "Topic title (optional)")}</span>
              <input
                type="text"
                className="m-form-input"
                placeholder={L("留空将在首条消息后自动命名…", "Leave blank to auto-name after the first message…")}
                value={newTopicTitle}
                onChange={(e) => setNewTopicTitle(e.target.value)}
              />
            </label>

            <div className="m-form-field">
              <span className="m-form-label">{L("关联工作目录", "Project directory")}</span>
              <div className="m-proj-pick-list">
                <button
                  type="button"
                  className={`m-proj-pick-item${newTopicProjectId === "" ? " is-selected" : ""}`}
                  onClick={() => setNewTopicProjectId("")}
                >
                  <span className="m-proj-name">{L("纯讨论（不挂目录）", "General (no directory)")}</span>
                  {newTopicProjectId === "" && <Check size={14} className="m-check-ico" />}
                </button>
                {projects.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    className={`m-proj-pick-item${newTopicProjectId === p.id ? " is-selected" : ""}`}
                    onClick={() => setNewTopicProjectId(p.id)}
                  >
                    <Folder size={13.5} className="m-proj-ico" />
                    <span className="m-proj-name">{p.name}</span>
                    {newTopicProjectId === p.id && <Check size={14} className="m-check-ico" />}
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="btn primary m-scan-btn"
              disabled={creatingTopic}
              onClick={() => void handleCreateTopicSubmit()}
            >
              <Plus size={14} />
              <span>{creatingTopic ? L("创建中…", "Creating…") : L("创建并进入话题", "Create & Open")}</span>
            </button>
          </div>
        </MobileBottomSheet>

        {/* ================= Bottom Sheet: Topic Settings (Lead Roster / Endless / Rename / Archive) ================= */}
        <MobileBottomSheet
          open={sheet === "topicSettings" && Boolean(activeTopic)}
          onClose={closeSheet}
          ariaLabel={L("话题设置", "Topic Settings")}
          header={
            <>
              <h3>{L("话题设置", "Topic Settings")}</h3>
              <button
                type="button"
                className="icon-btn"
                onClick={closeSheet}
                aria-label={L("关闭", "Close")}
              >
                <X size={16} />
              </button>
            </>
          }
        >
          {activeTopic && (
            <>
              <div className="m-bs-sec">
                <span>{L("本话题统筹（点头像切换或取消）", "Topic Lead (tap avatar to set or clear)")}</span>
                {leadAgent && <span>{L(`当前：${leadAgent.displayName}`, `Current: ${leadAgent.displayName}`)}</span>}
              </div>
              <div className="m-bs-group m-lead-picker-card">
                <div className="m-lead-avatar-grid">
                  {readyAgents.map((a) => {
                    const isPicked = activeTopic.leadAgentId === a.id;
                    const spec = resolveFormattedAgentRuntime(
                      a,
                      harnesses,
                      activeTopic.agentEfforts?.[a.id],
                    );
                    return (
                      <button
                        key={a.id}
                        type="button"
                        className={`m-lead-avatar-cell${isPicked ? " is-picked" : ""}`}
                        disabled={topicSettingsBusy}
                        onClick={() => void handleSetLeadAgent(a.id)}
                        title={spec.fullText}
                      >
                        <span className="m-lead-avatar-wrap">
                          <AgentAvatar agent={a} size={AVATAR_SIZE.control} showHarnessCorner />
                          {isPicked && (
                            <span className="m-lead-compass">
                              <Compass size={10} />
                            </span>
                          )}
                        </span>
                        <span className="m-lead-avatar-name">{a.displayName}</span>
                        {spec.effortPart && (
                          <span
                            className="runtime-effort-kbd is-compact"
                            data-effort-tier={spec.effortTier ?? undefined}
                          >
                            {spec.effortPart}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="m-bs-sec">
                <span>{L("无穷模式", "Endless Mode")}</span>
                {activeTopic.endlessMode && (
                  <span>
                    {L(
                      `已跑 ${activeTopic.endlessRounds ?? 0} 轮`,
                      `${activeTopic.endlessRounds ?? 0} ${(activeTopic.endlessRounds ?? 0) === 1 ? "round" : "rounds"}`,
                    )}
                  </span>
                )}
              </div>
              <div className="m-bs-group">
                <div className="m-dev-row">
                  <div className="m-bs-row-main">
                    <span className="m-dev-label">{L("持续自主推进", "Autonomous continuation")}</span>
                    <span className="m-bs-row-sub">
                      {L("成员完成一轮后自动继续，直到达成目标", "Members keep iterating automatically until the goal is reached")}
                    </span>
                  </div>
                  <button
                    type="button"
                    className={`btn btn-sm${activeTopic.endlessMode ? " primary" : " subtle"}`}
                    disabled={topicSettingsBusy}
                    onClick={() => void handleToggleEndless()}
                  >
                    <InfinityIcon size={13} />
                    <span>{activeTopic.endlessMode ? L("已开启", "On") : L("开启", "Enable")}</span>
                  </button>
                </div>
                {activeTopic.endlessMode && (
                  <>
                    <div className="m-bs-div" />
                    <div className="m-goal-box">
                      <textarea
                        rows={2}
                        className="m-goal-input"
                        placeholder={L("写明本话题的终态验收目标…", "Describe the final acceptance goal for this topic…")}
                        value={endlessGoalDraft}
                        onChange={(e) => setEndlessGoalDraft(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn subtle btn-sm"
                        disabled={topicSettingsBusy}
                        onClick={() => void handleSaveEndlessGoal()}
                      >
                        {L("保存目标", "Save goal")}
                      </button>
                    </div>
                  </>
                )}
              </div>

              {activeTopic.projects.length > 0 && (
                <>
                  <div className="m-bs-sec">
                    <span>{L("关联工作目录", "Linked directories")}</span>
                    <span>{activeTopic.projects.length}</span>
                  </div>
                  <div className="m-bs-group">
                    {activeTopic.projects.map((p, idx) => (
                      <div key={p.id}>
                        {idx > 0 && <div className="m-bs-div" />}
                        <div className="m-dev-row">
                          <Folder size={14} className="m-proj-ico" />
                          <div className="m-bs-row-main">
                            <span className="m-bs-row-title">{p.name}</span>
                            <span className="m-bs-row-sub">{p.path}</span>
                          </div>
                          {idx === 0 && <span className="m-role-pill">{L("主目录", "Primary")}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}

              <div className="m-bs-sec">
                <span>{L("标题与管理", "Title & Management")}</span>
              </div>
              <div className="m-bs-group">
                <div className="m-rename-row">
                  <input
                    type="text"
                    className="m-form-input"
                    value={titleDraft}
                    onChange={(e) => setTitleDraft(e.target.value)}
                    placeholder={L("输入话题标题…", "Enter topic title…")}
                  />
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    disabled={
                      topicSettingsBusy ||
                      !titleDraft.trim() ||
                      titleDraft.trim() === activeTopic.title
                    }
                    onClick={() => void handleSaveTopicTitle()}
                  >
                    {L("保存", "Save")}
                  </button>
                </div>
                <div className="m-bs-div" />
                <button
                  type="button"
                  className="m-bs-row"
                  disabled={topicSettingsBusy}
                  onClick={() => void handleTogglePinTopic()}
                >
                  <Pin size={14} />
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">
                      {activeTopic.pinned ? L("取消置顶", "Unpin topic") : L("置顶此话题", "Pin topic")}
                    </span>
                  </span>
                </button>
                <div className="m-bs-div" />
                <button
                  type="button"
                  className="m-bs-row m-stop-all-row"
                  disabled={topicSettingsBusy}
                  onClick={() => void handleArchiveActiveTopic()}
                >
                  <Archive size={14} />
                  <span className="m-bs-row-main">
                    <span className="m-bs-row-title">{L("归档话题", "Archive topic")}</span>
                    <span className="m-bs-row-sub">
                      {L("隐藏于默认列表，可随时在电脑端恢复", "Hides from the main list; can be restored anytime on desktop")}
                    </span>
                  </span>
                </button>
              </div>
            </>
          )}
        </MobileBottomSheet>

        {/* ================= Bottom Sheet: File Preview ================= */}
        <MobileBottomSheet
          open={sheet === "filePreview"}
          onClose={closeSheet}
          initialExpanded
          ariaLabel={L("文件预览", "File Preview")}
          header={
            <>
              <div className="m-file-head-title">
                <FileCode2 size={14} />
                <h3>{filePreviewData?.name || filePreviewRef || L("文件预览", "File Preview")}</h3>
              </div>
              <div className="m-bs-head-right">
                {filePreviewRef && (
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    onClick={() => {
                      void writeTextToClipboard(filePreviewRef).then((ok) =>
                        showToast(ok ? L("已复制路径", "Path copied") : L("复制失败", "Copy failed")),
                      );
                    }}
                  >
                    <Copy size={12} />
                    <span>{L("路径", "Path")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="icon-btn"
                  onClick={closeSheet}
                  aria-label={L("关闭", "Close")}
                >
                  <X size={16} />
                </button>
              </div>
            </>
          }
        >
          {filePreviewData?.relPath && (
            <div className="m-file-path-bar">{filePreviewData.relPath}</div>
          )}
          {filePreviewLoading ? (
            <div className="m-bs-empty">{L("正在读取文件…", "Loading file…")}</div>
          ) : filePreviewError ? (
            <div className="msg-error">{filePreviewError}</div>
          ) : filePreviewData?.isImage && filePreviewData.rawUrl ? (
            <div className="m-file-img-wrap">
              <RelayImage
                src={filePreviewData.rawUrl}
                alt={filePreviewData.name}
                className="m-file-img"
                onClick={() =>
                  setLightboxImg({
                    src: filePreviewData.rawUrl!,
                    alt: filePreviewData.name,
                    fileRef: filePreviewData.path,
                  })
                }
              />
            </div>
          ) : filePreviewData?.isBinary ? (
            <div className="m-bs-empty">{L("二进制文件暂不支持文本预览", "Binary file cannot be previewed as text")}</div>
          ) : filePreviewLines.length > 0 ? (
            <div className="m-file-code-card">
              <pre className="m-file-code">
                {filePreviewLines.map((line, i) => {
                  const lineNo = (filePreviewData?.startLine ?? 1) + i;
                  const highlighted = Boolean(
                    filePreviewData?.focusStart &&
                      lineNo >= filePreviewData.focusStart &&
                      lineNo <= (filePreviewData.focusEnd ?? filePreviewData.focusStart),
                  );
                  return (
                    <div
                      key={lineNo}
                      className={`m-file-line${highlighted ? " is-focus" : ""}`}
                    >
                      <span className="m-file-ln">{lineNo}</span>
                      <span className="m-file-code-txt">{line || " "}</span>
                    </div>
                  );
                })}
              </pre>
            </div>
          ) : (
            <div className="m-bs-empty">{L("文件内容为空", "File is empty")}</div>
          )}
        </MobileBottomSheet>

        {/* ================= Bottom Sheet: Cross-Device Inbox ================= */}
        <MobileBottomSheet
          open={sheet === "inbox"}
          onClose={closeSheet}
          ariaLabel={L("收件箱", "Inbox")}
          header={
            <>
              <h3>{L("收件箱", "Inbox")}</h3>
              <div className="m-bs-head-right">
                <span className="m-seg">
                  <button
                    type="button"
                    className={`m-seg-btn${inboxTab === "pending" ? " is-active" : ""}`}
                    onClick={() => setInboxTab("pending")}
                  >
                    {L("待办", "Pending")}
                  </button>
                  <button
                    type="button"
                    className={`m-seg-btn${inboxTab === "history" ? " is-active" : ""}`}
                    onClick={() => setInboxTab("history")}
                  >
                    {L("历史", "History")}
                  </button>
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={closeSheet}
                  aria-label={L("关闭", "Close")}
                >
                  <X size={16} />
                </button>
              </div>
            </>
          }
        >
          {inboxTab === "pending" && snap.hosts.length > 1 && (
            <div className="m-dev-pills">
              <button
                type="button"
                className={`m-dev-pill${inboxScope === "all" ? " is-active" : ""}`}
                onClick={() => setInboxScope("all")}
              >
                {L("全部设备", "All devices")}
              </button>
              {activeHost && (
                <button
                  type="button"
                  className={`m-dev-pill${inboxScope === "current" ? " is-active" : ""}`}
                  onClick={() => setInboxScope("current")}
                >
                  {L(`仅 ${activeHost.deviceName}`, `${activeHost.deviceName} only`)}
                </button>
              )}
            </div>
          )}

          {inboxTab === "pending" ? (
            visibleInboxEntries.length === 0 ? (
              <div className="m-bs-empty">{L("全部待办已清空", "All caught up")}</div>
            ) : (
              visibleInboxEntries.map((entry) => {
                const apr = entry.approval;
                const busy = Boolean(apr && resolvingAprId === apr.id);
                const jumpToEntry = () => {
                  selectTopic(entry.topicId, entry.hostId);
                };
                return (
                  <div key={`${entry.hostId}:${entry.key}`} className="m-inbox-card">
                    <button type="button" className="m-inbox-card-top" onClick={jumpToEntry}>
                      <span className="m-inbox-host">
                        {entry.hostName} · {entry.topicTitle}
                      </span>
                      <span className={`m-inbox-kind${entry.kind === "error" ? " is-err" : ""}`}>
                        {entry.badgeLabel}
                      </span>
                    </button>
                    <button type="button" className="m-inbox-card-title" onClick={jumpToEntry}>
                      {entry.title}
                    </button>
                    {apr?.summary && <div className="m-inbox-card-sub">{apr.summary}</div>}
                    {apr && apr.status === "pending" && (
                      <div className="m-inbox-actions">
                        {apr.kind === "decision" && apr.options && apr.options.length > 0 ? (
                          <>
                            {apr.options.map((opt, idx) => (
                              <button
                                key={opt.id || opt.label}
                                type="button"
                                className={`btn btn-sm${opt.recommended || idx === 0 ? " primary" : " subtle"}`}
                                disabled={busy}
                                onClick={() =>
                                  void handleResolveInboxApproval(entry, {
                                    decision: "choose",
                                    option: opt.label,
                                  })
                                }
                              >
                                {opt.label}
                              </button>
                            ))}
                            {apr.allowNote && (
                              <button
                                type="button"
                                className="btn subtle btn-sm"
                                disabled={busy}
                                onClick={jumpToEntry}
                              >
                                {L("自行回复", "Write reply")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn ghost btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void handleResolveInboxApproval(entry, { decision: "reject" })
                              }
                            >
                              {L("跳过", "Skip")}
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn primary btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void handleResolveInboxApproval(entry, { decision: "approve" })
                              }
                            >
                              <Check size={13} />
                              <span>{L("批准", "Approve")}</span>
                            </button>
                            <button
                              type="button"
                              className="btn subtle btn-sm"
                              disabled={busy}
                              onClick={() =>
                                void handleResolveInboxApproval(entry, { decision: "reject" })
                              }
                            >
                              {L("拒绝", "Reject")}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                );
              })
            )
          ) : handledApprovals.length === 0 ? (
            <div className="m-bs-empty">{L("暂无历史审批记录", "No approval history yet")}</div>
          ) : (
            <div className="m-bs-group">
              {handledApprovals.map((apr, idx) => (
                <div key={apr.id}>
                  {idx > 0 && <div className="m-bs-div" />}
                  <button
                    type="button"
                    className="m-bs-row"
                    onClick={() => selectTopic(apr.topicId)}
                  >
                    <span className="m-bs-row-main">
                      <span className="m-bs-row-title">{apr.title}</span>
                      <span className="m-bs-row-sub">{apr.topicTitle || L("未命名话题", "Untitled topic")}</span>
                    </span>
                    <span className="m-inbox-kind is-done">
                      {apr.chosenOption ||
                        (() => {
                          const st = classifyApprovalState(apr);
                          if (st === "approved") return L("已通过", "Approved");
                          if (st === "custom_reply") return L("已回复", "Responded");
                          if (st === "skipped") return L("已跳过", "Skipped");
                          if (st === "rejected") return L("已拒绝", "Rejected");
                          return apr.status;
                        })()}
                    </span>
                  </button>
                </div>
              ))}
            </div>
          )}
        </MobileBottomSheet>

        {/* ================= Bottom Sheet: Devices & Appearance ================= */}
        <MobileBottomSheet
          open={sheet === "devices"}
          onClose={closeSheet}
          dismissible={snap.hosts.length > 0}
          ariaLabel={L("设备与设置", "Devices & Settings")}
          header={
            <>
              <h3>{L("设备与设置", "Devices & Settings")}</h3>
              {snap.hosts.length > 0 && (
                <button
                  type="button"
                  className="icon-btn"
                  onClick={closeSheet}
                  aria-label={L("关闭", "Close")}
                >
                  <X size={16} />
                </button>
              )}
            </>
          }
        >
          {pairError && <div className="msg-error">{pairError}</div>}

          <button
            type="button"
            className="btn primary m-scan-btn"
            disabled={pairBusy}
            onClick={() => (scanning ? stopCameraScan() : void startCameraScan())}
          >
            <QrCode size={15} />
            <span>{scanning ? L("停止扫码", "Stop scanning") : L("扫描电脑端配对二维码", "Scan desktop pairing QR code")}</span>
          </button>

          {scanning && (
            <div className="m-scan-preview">
              <video ref={videoRef} playsInline muted />
            </div>
          )}

          <div className="m-paste-pair">
            <input
              type="text"
              placeholder={L("或粘贴电脑端复制的配对链接（含 #pair=）…", "Or paste pairing link (with #pair=)…")}
              value={pairInput}
              onChange={(e) => setPairInput(e.target.value)}
            />
            <button
              type="button"
              className="btn subtle"
              disabled={!pairInput.trim() || pairBusy}
              onClick={() => void handlePairSubmit(pairInput)}
            >
              {pairBusy ? L("配对中…", "Pairing…") : L("绑定", "Pair")}
            </button>
          </div>

          {snap.hosts.length > 0 && (
            <>
              <div className="m-bs-sec">
                <span>{L("已配对电脑", "Paired computers")}</span>
                <span>{L(`${snap.hosts.length} 台`, `${snap.hosts.length}`)}</span>
              </div>
              <div className="m-bs-group">
                {snap.hosts.map((h, idx) => (
                  <div key={h.deviceId}>
                    {idx > 0 && <div className="m-bs-div" />}
                    <div className={`m-dev-row${h.deviceId === activeHost?.deviceId ? " is-selected" : ""}`}>
                      <button
                        type="button"
                        className="m-dev-row-main"
                        onClick={() => {
                          relayClient.setActiveHost(h.deviceId);
                          closeSheet();
                        }}
                      >
                        <span className="m-dev-row-ico">{pickHostIcon(h.deviceName)}</span>
                        <span className="m-bs-row-main">
                          <span className="m-dev-row-title">
                            <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
                            <span>{h.deviceName}</span>
                          </span>
                          <span className="m-dev-fp">{h.fingerprint}</span>
                        </span>
                        {h.deviceId === activeHost?.deviceId && (
                          <Check size={14} className="m-check-ico" />
                        )}
                      </button>
                      {confirmRemoveHostId === h.deviceId ? (
                        <div className="m-dev-rm-confirm">
                          <button
                            type="button"
                            className="btn btn-sm m-btn-danger"
                            onClick={() => {
                              setConfirmRemoveHostId("");
                              void relayClient.removeHost(h.deviceId);
                            }}
                          >
                            {L("确认移除", "Remove")}
                          </button>
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={L("取消移除", "Cancel removal")}
                            onClick={() => setConfirmRemoveHostId("")}
                          >
                            <X size={13} />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          className="icon-btn m-dev-rm-btn"
                          title={L("移除此电脑", "Remove computer")}
                          aria-label={L(`移除 ${h.deviceName}`, `Remove ${h.deviceName}`)}
                          onClick={() => setConfirmRemoveHostId(h.deviceId)}
                        >
                          <Trash2 size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          <div className="m-bs-sec">
            <span>{L("外观与安全", "Appearance & Security")}</span>
          </div>
          <div className="m-bs-group">
            <div className="m-dev-row">
              <span className="m-dev-label">{L("外观主题", "Theme")}</span>
              <span className="m-seg">
                <button
                  type="button"
                  className={`m-seg-btn${themeChoice === "system" ? " is-active" : ""}`}
                  onClick={() => setThemeChoice("system")}
                >
                  {L("自动", "Auto")}
                </button>
                <button
                  type="button"
                  className={`m-seg-btn${themeChoice === "light" ? " is-active" : ""}`}
                  onClick={() => setThemeChoice("light")}
                >
                  {L("浅色", "Light")}
                </button>
                <button
                  type="button"
                  className={`m-seg-btn${themeChoice === "dark" ? " is-active" : ""}`}
                  onClick={() => setThemeChoice("dark")}
                >
                  {L("深色", "Dark")}
                </button>
              </span>
            </div>
            <div className="m-bs-div" />
            <div className="m-dev-row">
              <span className="m-dev-label">{L("端到端加密", "End-to-end encryption")}</span>
              <span className="m-dev-fp">ECDH P-256 · AES-GCM</span>
            </div>
          </div>
        </MobileBottomSheet>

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
