import {
  ArrowUp,
  Check,
  ChevronDown,
  Compass,
  Inbox,
  Laptop,
  List,
  ListPlus,
  Lock,
  Monitor,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Server,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  api,
  isAgentReady,
  reconnectGlobalEvents,
  subscribeGlobalEvents,
  subscribeTopicEvents,
  type Agent,
  type Approval,
  type CatCafePreset,
  type DeliveryMode,
  type InboxSnapshot,
  type Message,
  type Topic,
  type UIStyle,
} from "../lib/api";
import { buildInboxPendingEntries, type InboxPendingEntry } from "../lib/inbox";
import { relayClient, type RelayHostState } from "../lib/relayClient";
import { applyTopicStreamEvent } from "../lib/topicStream";
import {
  DEFAULT_CAT_CAFE_PRESETS,
  UIStyleContext,
  readCachedUIStyle,
  writeCachedUIStyle,
} from "../lib/uiStyle";
import { AVATAR_SIZE, AgentAvatar } from "./AgentAvatar";
import { InlineApprovalCard } from "./InlineApprovalCard";
import { MarkdownContent } from "./markdown/MarkdownContent";
import { ProcessSteps } from "./ProcessSteps";
import "./MobileRelayApp.css";

interface MobileRelayAppProps {
  initialPairError?: string;
}

type MobileSheet = "none" | "topics" | "inbox" | "devices" | "mention";
type ThemeChoice = "system" | "light" | "dark";

interface MultiHostInboxEntry extends InboxPendingEntry {
  hostId: string;
  hostName: string;
}

interface CachedTopicView {
  messages: Message[];
  approvals: Record<string, Approval>;
  hasMore: boolean;
  oldestSeq: number;
}

const MOBILE_PAGE_LIMIT = 15;
const TOPIC_CACHE_MAX = 15;

interface MobileMessageItemProps {
  msg: Message;
  agent?: Agent;
  topicId: string;
  agents: Agent[];
  approval?: Approval;
  onResolveApproval: (
    approvalId: string,
    body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
  ) => Promise<void>;
  onOpenFile: (path: string) => void;
  onFillComposer: (text: string) => void;
}

const MobileMessageItem = memo(function MobileMessageItem({
  msg,
  agent,
  topicId,
  agents,
  approval,
  onResolveApproval,
  onOpenFile,
  onFillComposer,
}: MobileMessageItemProps) {
  if (msg.senderType === "user") {
    return <div className="m-msg-user">{msg.content}</div>;
  }
  const hasSteps = Boolean(msg.toolEvents?.length || msg.thinking);
  return (
    <div className="m-msg-agent">
      <div className="m-msg-agent-head">
        {agent ? (
          <AgentAvatar agent={agent} size={AVATAR_SIZE.compact} />
        ) : (
          <span className="m-sys-av">猫</span>
        )}
        <span className="m-msg-agent-name">
          {agent?.displayName || msg.senderName || "系统"}
        </span>
        <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
      </div>
      {hasSteps && (
        <ProcessSteps
          message={msg}
          topicId={topicId}
          agents={agents}
          onOpenFile={onOpenFile}
          hasBodyAfter={Boolean(msg.content?.trim())}
        />
      )}
      {msg.content?.trim() && (
        <div className="m-msg-body">
          <MarkdownContent
            content={msg.content}
            topicId={topicId}
            agents={agents}
            streaming={msg.status === "streaming"}
            onFillComposer={onFillComposer}
          />
        </div>
      )}
      {approval && (
        <InlineApprovalCard
          approval={approval}
          agents={agents}
          onResolve={onResolveApproval}
        />
      )}
      {msg.errorText && <div className="msg-error">{msg.errorText}</div>}
    </div>
  );
});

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
): string {
  if (!statusKnown) return "连接中…";
  if (!online) return "离线";
  if (status === "working") return "干活中";
  if (status === "needs_reply") return "等你回复";
  if (status === "error") return "出错了";
  return "在线";
}

function formatMsgTime(iso?: string): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  } catch {
    return "";
  }
}

export function MobileRelayApp({ initialPairError }: MobileRelayAppProps) {
  const snap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );

  const [uiStyle, setUiStyle] = useState<UIStyle>(() => readCachedUIStyle());
  const [catPresets, setCatPresets] = useState<CatCafePreset[]>(DEFAULT_CAT_CAFE_PRESETS);
  const [themeChoice, setThemeChoice] = useState<ThemeChoice>(() => readThemeChoice());

  const [sheet, setSheet] = useState<MobileSheet>(() =>
    snap.hosts.length === 0 ? "devices" : "none",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [inboxTab, setInboxTab] = useState<"pending" | "history">("pending");
  const [inboxScope, setInboxScope] = useState<"all" | "current">("all");
  const [resolvingAprId, setResolvingAprId] = useState("");

  // Active host state
  const [agents, setAgents] = useState<Agent[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [activeTopicId, setActiveTopicId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesTopicId, setMessagesTopicId] = useState("");
  const [topicApprovals, setTopicApprovals] = useState<Record<string, Approval>>({});
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [oldestSeq, setOldestSeq] = useState(0);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [hostLoadError, setHostLoadError] = useState("");
  const [pendingByHost, setPendingByHost] = useState<Record<string, MultiHostInboxEntry[]>>({});
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);
  const topicCacheRef = useRef<Map<string, CachedTopicView>>(new Map());
  const timelineRef = useRef<HTMLElement | null>(null);
  const scrolledTopicRef = useRef("");
  const lastTailIdRef = useRef("");
  const prependAnchorRef = useRef<{ scrollHeight: number; scrollTop: number } | null>(null);

  // Composer state
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [composerFocused, setComposerFocused] = useState(false);
  const [selectedMentionId, setSelectedMentionId] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // Pairing UI state
  const [pairInput, setPairInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState(initialPairError ?? "");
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

  // Auto-resize composer textarea cleanly
  useEffect(() => {
    const ta = inputRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(120, Math.max(24, ta.scrollHeight))}px`;
  }, [draft]);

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

  // Load active host data when activeHostId changes or comes online
  const loadActiveHostData = useCallback(async () => {
    if (!activeHostId) {
      setAgents([]);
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
      await relayClient.ensureSession(activeHostId);
      const [styleSnap, agList, tpList, inboxSnap] = await Promise.all([
        api.getUIStyle().catch(() => null),
        api.listAgents(),
        api.listTopics(),
        api.getInbox().catch(() => null),
      ]);
      if (styleSnap) {
        setUiStyle(styleSnap.style);
        if (styleSnap.presets?.length) setCatPresets(styleSnap.presets);
      }
      setAgents(agList);
      setTopics(tpList);
      if (inboxSnap) {
        setHandledApprovals(inboxSnap.handledApprovals ?? []);
        const entries = buildInboxPendingEntries(inboxSnap.pendingApprovals ?? [], tpList);
        const displayName =
          relayClient.getSnapshot().hosts.find((h) => h.deviceId === activeHostId)?.deviceName ??
          activeHostName;
        setPendingByHost((prev) => ({
          ...prev,
          [activeHostId]: entries.map((e) => ({
            ...e,
            hostId: activeHostId,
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
      setHostLoadError(e instanceof Error ? e.message : String(e));
    }
  }, [activeHostId, activeHostName, activeHostOnline, activeHostStatusKnown]);

  useEffect(() => {
    if (!activeHostId) return;
    if (activeHostStatusKnown && !activeHostOnline) return;
    void loadActiveHostData();
  }, [activeHostId, activeHostOnline, activeHostStatusKnown, activeHostSessionReady, loadActiveHostData]);

  // Global SSE subscription on active host
  useEffect(() => {
    if (!activeHost?.sessionReady) return;
    return subscribeGlobalEvents({
      onTopicUpdated: (updated) => {
        setTopics((prev) => {
          const idx = prev.findIndex((t) => t.id === updated.id);
          if (idx < 0) return [updated, ...prev];
          const next = [...prev];
          next[idx] = updated;
          return next;
        });
      },
      onTopicDeleted: ({ topicId }) => {
        setTopics((prev) => prev.filter((t) => t.id !== topicId));
      },
      onApprovalUpdated: () => {
        void refreshAllHostsInbox();
      },
      onAgentsChanged: ({ agents: next }) => {
        if (next) setAgents(next);
      },
      onUIStyleChanged: ({ style }) => {
        setUiStyle(style);
      },
    });
  }, [activeHost?.deviceId, activeHost?.sessionReady, refreshAllHostsInbox]);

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

  // Load messages & subscribe to active topic SSE (compact tail + instant memory cache)
  useEffect(() => {
    const tid = activeTopic?.id;
    if (!tid || !activeHostId) {
      setMessages([]);
      setMessagesTopicId("");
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
      setHasMoreMessages(cached.hasMore);
      setOldestSeq(cached.oldestSeq);
    } else {
      setMessages([]);
      setMessagesTopicId("");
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
    ])
      .then(([res, aprRes]) => {
        if (cancelled) return;
        const list = res.messages ?? [];
        const aprMap: Record<string, Approval> = {};
        for (const a of aprRes.approvals ?? []) {
          aprMap[a.id] = a;
        }
        const nextHasMore = Boolean(res.hasMore);
        const nextOldest = res.oldestSeq ?? list[0]?.seq ?? 0;
        setMessages(list);
        setMessagesTopicId(tid);
        setTopicApprovals(aprMap);
        setHasMoreMessages(nextHasMore);
        setOldestSeq(nextOldest);
        saveTopicCache(cacheKey, {
          messages: list,
          approvals: aprMap,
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
      },
      onToolEvent: (ev) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "tool_event", data: ev }));
      },
      onMessageDone: (m) => {
        setMessages((prev) => applyTopicStreamEvent(prev, { type: "message_done", message: m }));
        if (m.seq > 0) void api.markTopicRead(tid, m.seq).catch(() => {});
      },
      onMessageDeleted: ({ messageId }) => {
        setMessages((prev) => prev.filter((m) => m.id !== messageId));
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

  const handleLoadOlderMessages = async () => {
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
          hasMore: nextHasMore,
          oldestSeq: nextOldest,
        });
        return merged;
      });
      setHasMoreMessages(nextHasMore);
      setOldestSeq(nextOldest);
    } catch {
      prependAnchorRef.current = null;
      showToast("加载更早消息失败");
    } finally {
      setLoadingOlder(false);
    }
  };

  // Pre-paint scroll anchoring: instant bottom on topic switch, anchor preserve on prepend,
  // and follow tail only when a genuinely new message arrives near bottom.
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
    const tailId = messages[messages.length - 1]?.id ?? "";
    if (scrolledTopicRef.current !== tid) {
      scrolledTopicRef.current = tid;
      lastTailIdRef.current = tailId;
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
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distFromBottom < 240) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [activeTopic?.id, messagesTopicId, messages]);

  // Refresh cross-host inbox only when opening the inbox sheet (avoid competing with topic switch)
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
    const list = topics.filter((t) => !t.archived);
    if (!q) return list;
    return list.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.statusNote ?? "").toLowerCase().includes(q) ||
        (t.needsReplyNote ?? "").toLowerCase().includes(q),
    );
  }, [topics, searchQuery]);

  const activeAttentionTopics = useMemo(
    () => filteredTopics.filter((t) => t.status !== "idle"),
    [filteredTopics],
  );

  const recentIdleTopics = useMemo(
    () => filteredTopics.filter((t) => t.status === "idle"),
    [filteredTopics],
  );

  const handleSend = async (delivery?: DeliveryMode) => {
    const raw = draft.trim();
    if (!raw || !activeTopic || sending) return;
    const mentionAgent = selectedMentionId
      ? agents.find((a) => a.id === selectedMentionId)
      : undefined;
    const content =
      mentionAgent && !raw.includes(`@${mentionAgent.displayName}`) && !raw.includes(`@${mentionAgent.name}`)
        ? `@${mentionAgent.displayName || mentionAgent.name} ${raw}`
        : raw;

    setSending(true);
    setDraft("");
    try {
      const res = await api.postMessage(activeTopic.id, content, delivery ? { delivery } : undefined);
      if (res.queued) {
        showToast("已排入队列");
      }
    } catch (e) {
      setDraft(raw);
      showToast(e instanceof Error ? e.message : "发送失败");
    } finally {
      setSending(false);
    }
  };

  const handleStopTopic = async () => {
    if (!activeTopic) return;
    try {
      await api.cancelTopic(activeTopic.id);
      showToast("已停止当前运行");
    } catch (e) {
      showToast(e instanceof Error ? e.message : "停止失败");
    }
  };

  const handleCreateTopic = async () => {
    if (!activeHost) return;
    try {
      const created = await api.createTopic({ title: "手机新话题" });
      setTopics((prev) => [created, ...prev]);
      selectTopic(created.id);
      setMessagesTopicId(created.id);
      setMessagesLoading(false);
      window.setTimeout(() => inputRef.current?.focus(), 120);
    } catch (e) {
      showToast(e instanceof Error ? e.message : "创建话题失败");
    }
  };

  const handleResolveApproval = useCallback(
    async (
      approvalId: string,
      body: { decision: "approve" | "reject" | "choose"; option?: string; reason?: string },
    ) => {
      const updated = await api.resolveApproval(approvalId, {
        ...body,
        decidedBy: "手机端",
      });
      setTopicApprovals((prev) => ({ ...prev, [updated.id]: updated }));
      showToast("已回执");
      void refreshAllHostsInbox();
    },
    [refreshAllHostsInbox, showToast],
  );

  const handleOpenFileToast = useCallback(
    (p: string) => {
      showToast(`文件：${p}`);
    },
    [showToast],
  );

  const handleFillComposer = useCallback((text: string) => {
    setDraft(text);
  }, []);

  const handleResolveInboxApproval = async (
    entry: MultiHostInboxEntry,
    body: { decision: "approve" | "reject" | "choose"; option?: string },
  ) => {
    const apr = entry.approval;
    if (!apr || resolvingAprId) return;
    setResolvingAprId(apr.id);
    try {
      const payload = { ...body, decidedBy: "手机端" };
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
      showToast(body.option ? `已选：${body.option}` : body.decision === "approve" ? "已批准" : "已拒绝");
      await refreshAllHostsInbox();
    } catch (e) {
      showToast(e instanceof Error ? e.message : "操作失败");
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
      showToast(`已加密配对：${host.deviceName}`);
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
      setPairError("当前浏览器不支持网页直扫，请直接用手机系统相机扫二维码，或粘贴配对链接。");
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
      setPairError("无法打开相机权限，请直接用手机系统相机扫描电脑端二维码。");
      setScanning(false);
    }
  };

  const leadAgent = useMemo(
    () => (activeTopic?.leadAgentId ? agents.find((a) => a.id === activeTopic.leadAgentId) : undefined),
    [activeTopic?.leadAgentId, agents],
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
        const cached = nextHostId ? topicCacheRef.current.get(`${nextHostId}:${tid}`) : undefined;
        if (cached) {
          setMessages(cached.messages);
          setMessagesTopicId(tid);
          setTopicApprovals(cached.approvals);
          setHasMoreMessages(cached.hasMore);
          setOldestSeq(cached.oldestSeq);
          setMessagesLoading(false);
        } else {
          setMessages([]);
          setMessagesTopicId("");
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

  const visibleMessages = useMemo(
    () => (messagesTopicId === activeTopic?.id ? messages.filter((m) => m.channel !== "dm") : []),
    [messages, messagesTopicId, activeTopic?.id],
  );

  const selectedMentionAgent = useMemo(
    () => (selectedMentionId ? readyAgents.find((a) => a.id === selectedMentionId) : undefined),
    [selectedMentionId, readyAgents],
  );

  const agentById = useMemo(() => {
    const map = new Map<string, Agent>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const styleCtxVal = useMemo(() => ({ uiStyle, presets: catPresets }), [uiStyle, catPresets]);
  const isWorking = activeTopic?.status === "working";
  const hasDraft = draft.trim().length > 0;
  const hostConnecting = Boolean(activeHost && !activeHost.statusKnown);
  const hostConfirmedOffline = Boolean(activeHost && activeHost.statusKnown && !activeHost.online);
  const hasLoadedContent = visibleMessages.length > 0 || topics.length > 0;
  const headerDotClass = hostConnecting
    ? "is-working"
    : !activeHost?.online
      ? "is-idle"
      : activeTopic && activeTopic.status !== "idle"
        ? topicStatusClass(activeTopic.status)
        : "is-on";

  const renderTopicRow = (t: Topic, idx: number) => {
    const topicLead = t.leadAgentId ? agents.find((a) => a.id === t.leadAgentId) : undefined;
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
              <span className={`m-dot ${topicStatusClass(t.status)}`} />
            </span>
          )}
          <span className="m-bs-row-main">
            <span className="m-bs-row-title">{t.title || "未命名话题"}</span>
            {(t.needsReplyNote || t.statusNote) && (
              <span className={`m-bs-row-sub${t.status === "error" ? " is-err" : ""}`}>
                {t.needsReplyNote || t.statusNote}
              </span>
            )}
          </span>
          {t.unreadCount > 0 ? (
            <span className="m-topic-unread">{t.unreadCount}</span>
          ) : (
            <span className={`m-dot ${topicStatusClass(t.status)}`} />
          )}
        </button>
      </div>
    );
  };

  return (
    <UIStyleContext.Provider value={styleCtxVal}>
      <div className="m-shell">
        {/* ================= Quiet Borderless Paper Header ================= */}
        <header className="m-header">
          {activeHost ? (
            <button
              type="button"
              className="m-head-txt"
              onClick={() => setSheet("topics")}
              aria-label="切换话题或电脑"
            >
              <span className="m-head-title">
                {activeTopic?.title || (hostLoadError ? "连接异常" : "暂无话题")}
              </span>
              <span className="m-head-sub">
                <span className={`m-dot ${headerDotClass}`} />
                <span className="m-head-host">{activeHost.deviceName}</span>
                <span className="m-head-sep">·</span>
                <span>
                  {topicStatusLabel(activeTopic?.status, activeHost.online, activeHost.statusKnown)}
                </span>
              </span>
            </button>
          ) : (
            <div className="m-head-txt">
              <span className="m-head-title">猫咖远程工作台</span>
              <span className="m-head-sub">
                <Lock size={11} />
                <span>端到端加密</span>
              </span>
            </div>
          )}

          <div className="m-head-right">
            {activeHost && (
              <button
                type="button"
                className={`m-inbox-pill${totalPendingCount === 0 ? " is-clear" : ""}`}
                onClick={() => setSheet("inbox")}
                aria-label={`收件箱，${totalPendingCount} 条待办`}
              >
                <Inbox size={13} />
                <span>{totalPendingCount > 0 ? `待办 ${totalPendingCount}` : "待办"}</span>
              </button>
            )}
            {leadAgent && (
              <span className="m-lead-badge" title={`统筹：${leadAgent.displayName}`}>
                <AgentAvatar agent={leadAgent} size={AVATAR_SIZE.control} />
                <span className="m-lead-compass">
                  <Compass size={9} />
                </span>
              </span>
            )}
          </div>
        </header>

        {/* ================= Subtle Non-Destructive Connection Banner ================= */}
        {activeHost && hasLoadedContent && (hostConnecting || hostConfirmedOffline || hostLoadError) && (
          <div className={`m-conn-bar${hostConfirmedOffline || hostLoadError ? " is-warn" : ""}`}>
            <span className={`m-dot ${hostConnecting ? "is-working" : "is-needs-reply"}`} />
            <span className="m-conn-bar-txt">
              {hostConnecting
                ? "正在重连中继…"
                : hostConfirmedOffline
                  ? `${activeHost.deviceName} 暂时离线，重连后自动同步`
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
              重试
            </button>
          </div>
        )}

        {/* ================= Full-Width Conversation Timeline ================= */}
        <main className="m-timeline" ref={timelineRef}>
          {!activeHost ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <QrCode size={24} />
              </div>
              <h2>连接你的电脑猫咖</h2>
              <p>所有通信经由端到端加密隧道直达本机，中继服务器仅盲转密文。</p>
              <button
                type="button"
                className="btn primary"
                onClick={() => setSheet("devices")}
              >
                <QrCode size={14} />
                <span>扫码配对电脑</span>
              </button>
            </div>
          ) : !hasLoadedContent && hostConnecting ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <Lock size={22} />
              </div>
              <h2>正在连接 {activeHost.deviceName}…</h2>
              <p>端到端加密通道握手中，请稍候。</p>
            </div>
          ) : !hasLoadedContent && (hostConfirmedOffline || hostLoadError) ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <Lock size={22} />
              </div>
              <h2>{hostConfirmedOffline ? `${activeHost.deviceName} 当前离线` : "连接暂时中断"}</h2>
              <p>{hostLoadError || "确认目标电脑上的猫咖正在运行且已开启远程互联。"}</p>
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
                  <span>重试连接</span>
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setSheet("devices")}
                >
                  管理设备
                </button>
              </div>
            </div>
          ) : messagesLoading && visibleMessages.length === 0 ? (
            <div className="m-empty-center">
              <p>正在解密同步话题…</p>
            </div>
          ) : !activeTopic ? (
            <div className="m-empty-center">
              <p>这台电脑还没有话题</p>
              <button type="button" className="btn primary" onClick={() => void handleCreateTopic()}>
                <Plus size={14} />
                <span>新建话题</span>
              </button>
            </div>
          ) : (
            <div className="m-timeline-inner">
              {hasMoreMessages && (
                <button
                  type="button"
                  className="m-load-more-btn"
                  disabled={loadingOlder}
                  onClick={() => void handleLoadOlderMessages()}
                >
                  {loadingOlder ? "正在加载更早消息…" : "加载更早消息"}
                </button>
              )}
              {visibleMessages.map((msg) => (
                <MobileMessageItem
                  key={msg.id}
                  msg={msg}
                  agent={msg.agentId ? agentById.get(msg.agentId) : undefined}
                  topicId={activeTopic.id}
                  agents={agents}
                  approval={msg.approvalId ? topicApprovals[msg.approvalId] : undefined}
                  onResolveApproval={handleResolveApproval}
                  onOpenFile={handleOpenFileToast}
                  onFillComposer={handleFillComposer}
                />
              ))}
            </div>
          )}
        </main>

        {/* ================= Thumb-Zone Quick Strip + Composer ================= */}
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
                  <span>话题</span>
                  {filteredTopics.length > 0 && (
                    <span className="m-chip-cnt">{filteredTopics.length}</span>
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
                  <span>收件箱</span>
                  {totalPendingCount > 0 && (
                    <span className="m-chip-cnt is-warn">{totalPendingCount}</span>
                  )}
                </button>
              </div>
            )}

            {activeHost.online && activeTopic && (
              <div className="m-composer-wrap">
                <div className="m-composer-box">
                  <textarea
                    ref={inputRef}
                    className="m-composer-input"
                    rows={1}
                    enterKeyHint="send"
                    placeholder={isWorking ? "输入随时插话或排队…" : "输入消息，或用键盘语音听写…"}
                    value={draft}
                    onFocus={() => setComposerFocused(true)}
                    onBlur={() => setComposerFocused(false)}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                  />
                  <div className="m-composer-bar">
                    <button
                      type="button"
                      className="m-mention-trigger"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setSheet("mention")}
                      title="选择点名成员"
                      aria-label="选择点名成员"
                    >
                      <span className="m-av-stack">
                        {(selectedMentionAgent
                          ? [
                              selectedMentionAgent,
                              ...readyAgents
                                .filter((a) => a.id !== selectedMentionAgent.id)
                                .slice(0, 2),
                            ]
                          : readyAgents.slice(0, 3)
                        ).map((a, idx) => (
                          <span
                            key={a.id}
                            className={`m-av-stack-item${selectedMentionAgent && idx > 0 ? " is-dim" : ""}`}
                          >
                            <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                          </span>
                        ))}
                      </span>
                      {selectedMentionAgent && (
                        <span className="m-mention-picked">@{selectedMentionAgent.displayName}</span>
                      )}
                    </button>

                    <div className="m-composer-right">
                      {isWorking ? (
                        hasDraft ? (
                          <>
                            <button
                              type="button"
                              className="m-stop-btn is-ghost"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handleStopTopic()}
                              title="停止当前运行"
                              aria-label="停止当前运行"
                            >
                              <Square size={11} fill="currentColor" />
                            </button>
                            <button
                              type="button"
                              className="m-queue-btn"
                              disabled={sending}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handleSend("queue")}
                              title="排入队列"
                              aria-label="排入队列"
                            >
                              <ListPlus size={15} />
                            </button>
                            <button
                              type="button"
                              className="m-send-btn"
                              disabled={sending}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => void handleSend("steer")}
                              title="立刻引导发送"
                              aria-label="立刻引导发送"
                            >
                              <ArrowUp size={16} />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="m-stop-btn"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => void handleStopTopic()}
                            title="停止当前运行"
                            aria-label="停止当前运行"
                          >
                            <Square size={12} fill="currentColor" />
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="m-send-btn"
                          disabled={!hasDraft || sending}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => void handleSend()}
                          title="发送"
                          aria-label="发送"
                        >
                          <ArrowUp size={16} />
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </footer>
        )}

        {/* ================= Bottom Sheet: Topics & Host Switcher ================= */}
        {sheet === "topics" && (
          <div className="m-bs-scrim" onClick={closeSheet}>
            <section className="m-bs-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="m-bs-handle-wrap">
                <div className="m-bs-handle" />
              </div>
              <div className="m-bs-head">
                <h3>话题与设备</h3>
                <div className="m-bs-head-right">
                  <button
                    type="button"
                    className="btn subtle btn-sm"
                    disabled={!activeHost?.online}
                    onClick={() => void handleCreateTopic()}
                  >
                    <Plus size={13} />
                    <span>新话题</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={closeSheet}
                    aria-label="关闭"
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>

              <div className="m-bs-body">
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
                    <span>配对</span>
                  </button>
                </div>

                <div className="m-bs-search">
                  <Search size={14} />
                  <input
                    type="text"
                    enterKeyHint="search"
                    placeholder="搜索话题…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => setSearchQuery("")}
                      aria-label="清除搜索"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>

                {activeAttentionTopics.length > 0 && (
                  <>
                    <div className="m-bs-sec">
                      <span>进行中与待处理</span>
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
                      <span>最近话题</span>
                      <span>{recentIdleTopics.length}</span>
                    </div>
                    <div className="m-bs-group">
                      {recentIdleTopics.map((t, idx) => renderTopicRow(t, idx))}
                    </div>
                  </>
                )}

                {filteredTopics.length === 0 && (
                  <div className="m-bs-empty">没有匹配的话题</div>
                )}
              </div>
            </section>
          </div>
        )}

        {/* ================= Bottom Sheet: Cross-Device Inbox (In-Place Approvals) ================= */}
        {sheet === "inbox" && (
          <div className="m-bs-scrim" onClick={closeSheet}>
            <section className="m-bs-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="m-bs-handle-wrap">
                <div className="m-bs-handle" />
              </div>
              <div className="m-bs-head">
                <h3>收件箱</h3>
                <div className="m-bs-head-right">
                  <span className="m-seg">
                    <button
                      type="button"
                      className={`m-seg-btn${inboxTab === "pending" ? " is-active" : ""}`}
                      onClick={() => setInboxTab("pending")}
                    >
                      待办
                    </button>
                    <button
                      type="button"
                      className={`m-seg-btn${inboxTab === "history" ? " is-active" : ""}`}
                      onClick={() => setInboxTab("history")}
                    >
                      历史
                    </button>
                  </span>
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={closeSheet}
                    aria-label="关闭"
                  >
                    <X size={16} />
                  </button>
                </div>
              </div>

              <div className="m-bs-body">
                {inboxTab === "pending" && snap.hosts.length > 1 && (
                  <div className="m-dev-pills">
                    <button
                      type="button"
                      className={`m-dev-pill${inboxScope === "all" ? " is-active" : ""}`}
                      onClick={() => setInboxScope("all")}
                    >
                      全部设备
                    </button>
                    {activeHost && (
                      <button
                        type="button"
                        className={`m-dev-pill${inboxScope === "current" ? " is-active" : ""}`}
                        onClick={() => setInboxScope("current")}
                      >
                        仅 {activeHost.deviceName}
                      </button>
                    )}
                  </div>
                )}

                {inboxTab === "pending" ? (
                  visibleInboxEntries.length === 0 ? (
                    <div className="m-bs-empty">全部待办已清空</div>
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
                                apr.options.map((opt, idx) => (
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
                                ))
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
                                    <span>批准</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn subtle btn-sm"
                                    disabled={busy}
                                    onClick={() =>
                                      void handleResolveInboxApproval(entry, { decision: "reject" })
                                    }
                                  >
                                    拒绝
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
                  <div className="m-bs-empty">暂无历史审批记录</div>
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
                            <span className="m-bs-row-sub">{apr.topicTitle || "未命名话题"}</span>
                          </span>
                          <span className="m-inbox-kind is-done">
                            {apr.chosenOption || (apr.status === "approved" ? "已通过" : apr.status)}
                          </span>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </section>
          </div>
        )}

        {/* ================= Bottom Sheet: Devices & Appearance ================= */}
        {sheet === "devices" && (
          <div
            className="m-bs-scrim"
            onClick={() => {
              if (snap.hosts.length > 0) closeSheet();
            }}
          >
            <section className="m-bs-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="m-bs-handle-wrap">
                <div className="m-bs-handle" />
              </div>
              <div className="m-bs-head">
                <h3>设备与设置</h3>
                {snap.hosts.length > 0 && (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={closeSheet}
                    aria-label="关闭"
                  >
                    <X size={16} />
                  </button>
                )}
              </div>

              <div className="m-bs-body">
                {pairError && <div className="msg-error">{pairError}</div>}

                <button
                  type="button"
                  className="btn primary m-scan-btn"
                  disabled={pairBusy}
                  onClick={() => (scanning ? stopCameraScan() : void startCameraScan())}
                >
                  <QrCode size={15} />
                  <span>{scanning ? "停止扫码" : "扫描电脑端配对二维码"}</span>
                </button>

                {scanning && (
                  <div className="m-scan-preview">
                    <video ref={videoRef} playsInline muted />
                  </div>
                )}

                <div className="m-paste-pair">
                  <input
                    type="text"
                    placeholder="或粘贴电脑端复制的配对链接（含 #pair=）…"
                    value={pairInput}
                    onChange={(e) => setPairInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn subtle"
                    disabled={!pairInput.trim() || pairBusy}
                    onClick={() => void handlePairSubmit(pairInput)}
                  >
                    {pairBusy ? "配对中…" : "绑定"}
                  </button>
                </div>

                {snap.hosts.length > 0 && (
                  <>
                    <div className="m-bs-sec">
                      <span>已配对电脑</span>
                      <span>{snap.hosts.length} 台</span>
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
                            <button
                              type="button"
                              className="icon-btn m-dev-rm-btn"
                              title="移除此电脑"
                              aria-label={`移除 ${h.deviceName}`}
                              onClick={() => void relayClient.removeHost(h.deviceId)}
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                <div className="m-bs-sec">
                  <span>外观与安全</span>
                </div>
                <div className="m-bs-group">
                  <div className="m-dev-row">
                    <span className="m-dev-label">外观主题</span>
                    <span className="m-seg">
                      <button
                        type="button"
                        className={`m-seg-btn${themeChoice === "system" ? " is-active" : ""}`}
                        onClick={() => setThemeChoice("system")}
                      >
                        自动
                      </button>
                      <button
                        type="button"
                        className={`m-seg-btn${themeChoice === "light" ? " is-active" : ""}`}
                        onClick={() => setThemeChoice("light")}
                      >
                        浅色
                      </button>
                      <button
                        type="button"
                        className={`m-seg-btn${themeChoice === "dark" ? " is-active" : ""}`}
                        onClick={() => setThemeChoice("dark")}
                      >
                        深色
                      </button>
                    </span>
                  </div>
                  <div className="m-bs-div" />
                  <div className="m-dev-row">
                    <span className="m-dev-label">端到端加密</span>
                    <span className="m-dev-fp">ECDH P-256 · AES-GCM</span>
                  </div>
                </div>
              </div>
            </section>
          </div>
        )}

        {/* ================= Bottom Sheet: Mention Agent ================= */}
        {sheet === "mention" && (
          <div className="m-bs-scrim" onClick={closeSheet}>
            <section className="m-bs-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="m-bs-handle-wrap">
                <div className="m-bs-handle" />
              </div>
              <div className="m-bs-head">
                <h3>选择点名成员</h3>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={closeSheet}
                  aria-label="关闭"
                >
                  <X size={16} />
                </button>
              </div>
              <div className="m-bs-body">
                <div className="m-bs-group">
                  <button
                    type="button"
                    className={`m-bs-row${selectedMentionId === "" ? " is-selected" : ""}`}
                    onClick={() => {
                      setSelectedMentionId("");
                      setSheet("none");
                    }}
                  >
                    <span className="m-bs-row-main">
                      <span className="m-bs-row-title">自动路由（默认）</span>
                      <span className="m-bs-row-sub">按话题统筹或最近对话成员自动响应</span>
                    </span>
                    {selectedMentionId === "" && <Check size={14} className="m-check-ico" />}
                  </button>
                  {readyAgents.map((a) => (
                    <div key={a.id}>
                      <div className="m-bs-div" />
                      <button
                        type="button"
                        className={`m-bs-row${selectedMentionId === a.id ? " is-selected" : ""}`}
                        onClick={() => {
                          setSelectedMentionId(a.id);
                          setSheet("none");
                        }}
                      >
                        <AgentAvatar agent={a} size={AVATAR_SIZE.control} />
                        <span className="m-bs-row-main">
                          <span className="m-bs-row-title">{a.displayName}</span>
                          <span className="m-bs-row-sub">
                            {a.model ? `${a.adapter} × ${a.model}` : a.adapter}
                          </span>
                        </span>
                        {selectedMentionId === a.id && <Check size={14} className="m-check-ico" />}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          </div>
        )}

        {toastMsg && <div className="m-toast">{toastMsg}</div>}
      </div>
    </UIStyleContext.Provider>
  );
}
