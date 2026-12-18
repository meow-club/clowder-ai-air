import {
  ArrowUp,
  Check,
  Compass,
  Inbox,
  Laptop,
  Lock,
  Monitor,
  PanelLeft,
  Plus,
  QrCode,
  RefreshCw,
  Search,
  Server,
  Settings,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  api,
  isAgentReady,
  reconnectGlobalEvents,
  subscribeGlobalEvents,
  subscribeTopicEvents,
  type Agent,
  type Approval,
  type CatCafePreset,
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

type MobileOverlay = "none" | "drawer" | "inbox" | "devices";
type ThemeChoice = "system" | "light" | "dark";

interface MultiHostInboxEntry extends InboxPendingEntry {
  hostId: string;
  hostName: string;
}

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

function applyDocumentTheme(choice: ThemeChoice): void {
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const resolved = choice === "system" ? (prefersDark ? "dark" : "light") : choice;
  document.documentElement.dataset.theme = resolved;
}

function pickHostIcon(name: string) {
  const low = name.toLowerCase();
  if (low.includes("win") || low.includes("server") || low.includes("linux") || low.includes("nas")) {
    return <Server size={17} />;
  }
  if (low.includes("air") || low.includes("book") || low.includes("laptop")) {
    return <Laptop size={17} />;
  }
  return <Monitor size={17} />;
}

function topicStatusClass(status: Topic["status"]): string {
  if (status === "working") return "is-working";
  if (status === "needs_reply") return "is-needs-reply";
  if (status === "error") return "is-error";
  return "is-idle";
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

  const [overlay, setOverlay] = useState<MobileOverlay>(() =>
    snap.hosts.length === 0 ? "devices" : "none",
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [inboxTab, setInboxTab] = useState<"pending" | "history">("pending");
  const [inboxScope, setInboxScope] = useState<"all" | "current">("all");

  // Active host state
  const [agents, setAgents] = useState<Agent[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [activeTopicId, setActiveTopicId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [topicApprovals, setTopicApprovals] = useState<Record<string, Approval>>({});
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [hostLoadError, setHostLoadError] = useState("");
  const [pendingByHost, setPendingByHost] = useState<Record<string, MultiHostInboxEntry[]>>({});
  const [handledApprovals, setHandledApprovals] = useState<Approval[]>([]);

  // Composer state
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [selectedMentionId, setSelectedMentionId] = useState("");
  const timelineEndRef = useRef<HTMLDivElement | null>(null);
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

  // Theme & UI style sync
  useEffect(() => {
    document.documentElement.dataset.uiStyle = uiStyle;
    writeCachedUIStyle(uiStyle);
  }, [uiStyle]);

  useEffect(() => {
    applyDocumentTheme(themeChoice);
    try {
      localStorage.setItem(THEME_KEY, themeChoice);
    } catch {
      // ignore
    }
    if (themeChoice !== "system" || !window.matchMedia) return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => applyDocumentTheme("system");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [themeChoice]);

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

  // Load active host data when activeHostId changes or comes online
  const loadActiveHostData = useCallback(async () => {
    if (!activeHostId) {
      setAgents([]);
      setTopics([]);
      setMessages([]);
      setActiveTopicId("");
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
  }, [activeHostId, activeHostName]);

  useEffect(() => {
    if (!activeHostId) return;
    void loadActiveHostData();
  }, [activeHostId, activeHostOnline, loadActiveHostData]);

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

  // Load messages & subscribe to active topic SSE
  useEffect(() => {
    const tid = activeTopic?.id;
    if (!tid || !activeHost?.sessionReady) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    setMessagesLoading(true);
    void Promise.all([
      api.listMessages(tid),
      api.listApprovals({ topicId: tid, limit: 100 }).catch(() => ({ approvals: [] as Approval[] })),
    ])
      .then(([res, aprRes]) => {
        if (cancelled) return;
        const list = res.messages ?? [];
        setMessages(list);
        const aprMap: Record<string, Approval> = {};
        for (const a of aprRes.approvals ?? []) {
          aprMap[a.id] = a;
        }
        setTopicApprovals(aprMap);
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
  }, [activeTopic?.id, activeHost?.deviceId, activeHost?.sessionReady, refreshAllHostsInbox]);

  useEffect(() => {
    timelineEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length]);

  // Refresh cross-host inbox when opening inbox or drawer
  useEffect(() => {
    if (overlay === "inbox" || overlay === "drawer") {
      void refreshAllHostsInbox();
    }
  }, [overlay, refreshAllHostsInbox]);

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
    if (!q) return topics;
    return topics.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        (t.statusNote ?? "").toLowerCase().includes(q),
    );
  }, [topics, searchQuery]);

  const handleSend = async () => {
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
    setMentionOpen(false);
    try {
      await api.postMessage(activeTopic.id, content);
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
      setActiveTopicId(created.id);
      setOverlay("none");
      window.setTimeout(() => inputRef.current?.focus(), 120);
    } catch (e) {
      showToast(e instanceof Error ? e.message : "创建话题失败");
    }
  };

  const handleResolveApproval = async (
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
  };

  const handlePairSubmit = async (raw: string) => {
    const text = raw.trim();
    if (!text) return;
    setPairBusy(true);
    setPairError("");
    try {
      const host = await relayClient.pairFromPayload(text);
      setPairInput("");
      setOverlay("none");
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

  const visibleMessages = useMemo(
    () => messages.filter((m) => m.channel !== "dm"),
    [messages],
  );

  const styleCtxVal = useMemo(() => ({ uiStyle, presets: catPresets }), [uiStyle, catPresets]);

  return (
    <UIStyleContext.Provider value={styleCtxVal}>
      <div className="m-shell">
        {/* ================= Top Bar (46px authentic Clowder chat-topbar) ================= */}
        <header className="m-topbar">
          <div className="m-topbar-left">
            <button
              type="button"
              className="icon-btn m-menu-btn"
              onClick={() => setOverlay("drawer")}
              aria-label="打开设备与话题列表"
            >
              <PanelLeft size={17} />
              {totalPendingCount > 0 && <span className="m-menu-dot" />}
            </button>
            {activeHost ? (
              <>
                <button
                  type="button"
                  className="m-crumb-host"
                  onClick={() => setOverlay("drawer")}
                >
                  <span className={`m-dot ${activeHost.online ? "is-on" : "is-idle"}`} />
                  <span>{activeHost.deviceName}</span>
                </button>
                <span className="m-crumb-sep">/</span>
                <span className="m-crumb-title">
                  {activeTopic?.title || (hostLoadError ? "连接异常" : "暂无话题")}
                </span>
              </>
            ) : (
              <span className="m-crumb-title">猫咖远程工作台</span>
            )}
          </div>

          <div className="m-topbar-right">
            {activeTopic && activeTopic.status !== "idle" && (
              <span
                className={`m-status-pill ${topicStatusClass(activeTopic.status)}`}
                onClick={() => {
                  if (activeTopic.status === "needs_reply" || activeTopic.status === "error") {
                    void api
                      .dismissNeedsReply(activeTopic.id)
                      .then((u) => setTopics((prev) => prev.map((t) => (t.id === u.id ? u : t))))
                      .catch(() => {});
                  }
                }}
              >
                <span className={`m-dot ${topicStatusClass(activeTopic.status)}`} />
                {activeTopic.status === "working"
                  ? "干活中"
                  : activeTopic.status === "needs_reply"
                    ? "等你回复"
                    : "出错了"}
              </span>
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

        {/* ================= Main Conversation Timeline ================= */}
        <main className="m-timeline">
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
                onClick={() => setOverlay("devices")}
              >
                <QrCode size={14} />
                <span>扫码配对电脑</span>
              </button>
            </div>
          ) : !activeHost.online || hostLoadError ? (
            <div className="m-empty-center">
              <div className="m-empty-ico">
                <Lock size={22} />
              </div>
              <h2>{activeHost.online ? "正在建立加密会话…" : `${activeHost.deviceName} 当前离线`}</h2>
              <p>{hostLoadError || "确认目标电脑上的猫咖正在运行且已开启远程互联。"}</p>
              <div className="m-empty-btns">
                <button
                  type="button"
                  className="btn subtle"
                  onClick={() => void loadActiveHostData()}
                >
                  <RefreshCw size={14} />
                  <span>重试连接</span>
                </button>
                <button
                  type="button"
                  className="btn primary"
                  onClick={() => setOverlay("drawer")}
                >
                  切换设备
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
              {visibleMessages.map((msg) => {
                if (msg.senderType === "user") {
                  return (
                    <div key={msg.id} className="m-msg-user">
                      {msg.content}
                    </div>
                  );
                }
                const agent = agents.find((a) => a.id === msg.agentId);
                const hasSteps = Boolean(msg.toolEvents?.length || msg.thinking);
                const approval = msg.approvalId ? topicApprovals[msg.approvalId] : undefined;
                return (
                  <div key={msg.id} className="m-msg-agent">
                    {agent ? (
                      <AgentAvatar agent={agent} size={AVATAR_SIZE.control} />
                    ) : (
                      <span className="m-sys-av">猫</span>
                    )}
                    <div className="m-msg-agent-col">
                      <div className="m-msg-agent-head">
                        <span className="m-msg-agent-name">
                          {agent?.displayName || msg.senderName || "系统"}
                        </span>
                        <span className="m-msg-agent-time">{formatMsgTime(msg.createdAt)}</span>
                      </div>
                      {hasSteps && (
                        <ProcessSteps
                          message={msg}
                          topicId={activeTopic.id}
                          agents={agents}
                          onOpenFile={(p) => showToast(`文件：${p}`)}
                          hasBodyAfter={Boolean(msg.content?.trim())}
                        />
                      )}
                      {msg.content?.trim() && (
                        <div className="m-msg-body">
                          <MarkdownContent
                            content={msg.content}
                            topicId={activeTopic.id}
                            agents={agents}
                            streaming={msg.status === "streaming"}
                            onFillComposer={(text) => setDraft(text)}
                          />
                        </div>
                      )}
                      {approval && (
                        <InlineApprovalCard
                          approval={approval}
                          agents={agents}
                          onResolve={handleResolveApproval}
                        />
                      )}
                      {msg.errorText && <div className="msg-error">{msg.errorText}</div>}
                    </div>
                  </div>
                );
              })}
              <div ref={timelineEndRef} />
            </div>
          )}
        </main>

        {/* ================= Bottom Composer (authentic borderless Clowder box) ================= */}
        {activeHost && activeHost.online && activeTopic && (
          <footer className="m-composer-wrap">
            <div className="m-composer-box">
              {mentionOpen && (
                <div className="m-mention-pop">
                  <button
                    type="button"
                    className={`m-mention-row${selectedMentionId === "" ? " is-active" : ""}`}
                    onClick={() => {
                      setSelectedMentionId("");
                      setMentionOpen(false);
                    }}
                  >
                    <span>自动路由（默认）</span>
                    {selectedMentionId === "" && <Check size={13} />}
                  </button>
                  {readyAgents.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className={`m-mention-row${selectedMentionId === a.id ? " is-active" : ""}`}
                      onClick={() => {
                        setSelectedMentionId(a.id);
                        setMentionOpen(false);
                      }}
                    >
                      <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                      <span>{a.displayName}</span>
                      {selectedMentionId === a.id && <Check size={13} />}
                    </button>
                  ))}
                </div>
              )}

              <textarea
                ref={inputRef}
                className="m-composer-input"
                rows={1}
                placeholder="输入消息，或用键盘语音听写…"
                value={draft}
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
                  onClick={() => setMentionOpen((v) => !v)}
                  title="选择点名成员"
                >
                  <span className="m-av-stack">
                    {(selectedMentionId
                      ? [
                          ...readyAgents.filter((a) => a.id === selectedMentionId),
                          ...readyAgents.filter((a) => a.id !== selectedMentionId).slice(0, 2),
                        ]
                      : readyAgents.slice(0, 3)
                    ).map((a, idx) => (
                      <span
                        key={a.id}
                        className={`m-av-stack-item${selectedMentionId && idx > 0 ? " is-dim" : ""}`}
                      >
                        <AgentAvatar agent={a} size={AVATAR_SIZE.compact} />
                      </span>
                    ))}
                  </span>
                </button>

                <div className="m-composer-right">
                  {activeTopic.status === "working" && (
                    <button
                      type="button"
                      className="m-stop-btn"
                      onClick={() => void handleStopTopic()}
                      title="停止当前运行"
                      aria-label="停止当前运行"
                    >
                      <Square size={12} fill="currentColor" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="m-send-btn"
                    disabled={!draft.trim() || sending}
                    onClick={() => void handleSend()}
                    title="发送"
                    aria-label="发送"
                  >
                    <ArrowUp size={16} />
                  </button>
                </div>
              </div>
            </div>
          </footer>
        )}

        {/* ================= Slide-Over Scheme B Drawer (52px Host Rail + Clowder Sidebar) ================= */}
        {overlay === "drawer" && (
          <div className="m-scrim" onClick={() => setOverlay("none")}>
            <aside className="m-drawer" onClick={(e) => e.stopPropagation()}>
              {/* Left 52px Host Rail */}
              <div className="m-host-rail">
                {snap.hosts.map((h) => {
                  const cnt = pendingByHost[h.deviceId]?.length ?? 0;
                  return (
                    <button
                      key={h.deviceId}
                      type="button"
                      className={`m-host-btn${h.deviceId === activeHost?.deviceId ? " is-active" : ""}${!h.online ? " is-offline" : ""}`}
                      title={`${h.deviceName}${h.online ? "（在线）" : "（离线）"}`}
                      onClick={() => {
                        relayClient.setActiveHost(h.deviceId);
                      }}
                    >
                      {pickHostIcon(h.deviceName)}
                      <span className={`m-host-dot${h.online ? " is-on" : ""}`} />
                      {cnt > 0 && <span className="m-host-badge">{cnt}</span>}
                    </button>
                  );
                })}
                <div className="m-rail-spacer" />
                <button
                  type="button"
                  className="m-host-btn"
                  title="配对新电脑"
                  onClick={() => setOverlay("devices")}
                >
                  <Plus size={16} />
                </button>
                <span className="m-rail-lock" title="端到端加密已开启">
                  <Lock size={13} />
                </span>
              </div>

              {/* Right Authentic Clowder Sidebar */}
              <div className="m-sb">
                <div className="m-sb-host-head">
                  <span className="m-sb-host-name">{activeHost?.deviceName || "未连接"}</span>
                  <span className={`m-sb-host-state${activeHost?.online ? " is-on" : ""}`}>
                    {activeHost?.online ? "在线" : "离线"}
                  </span>
                </div>

                <div className="m-sb-search">
                  <Search size={14} />
                  <input
                    type="text"
                    placeholder="搜索话题…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>

                <button
                  type="button"
                  className="m-sb-nav-row"
                  onClick={() => setOverlay("inbox")}
                >
                  <Inbox size={15} />
                  <span>收件箱</span>
                  <span className={`m-sb-badge${totalPendingCount === 0 ? " is-zero" : ""}`}>
                    {totalPendingCount}
                  </span>
                </button>

                <div className="m-sb-sec">
                  <span>话题</span>
                  <span>{filteredTopics.length}</span>
                </div>

                <div className="m-sb-topics">
                  {filteredTopics.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      className={`m-topic-row${t.id === activeTopic?.id ? " is-selected" : ""}${t.unreadCount > 0 ? " is-unread" : ""}`}
                      onClick={() => {
                        setActiveTopicId(t.id);
                        setOverlay("none");
                      }}
                    >
                      <div className="m-topic-row-main">
                        <span className={`m-dot ${topicStatusClass(t.status)}`} />
                        <span className="m-topic-row-title">{t.title || "未命名话题"}</span>
                        {t.unreadCount > 0 && (
                          <span className="m-topic-unread">{t.unreadCount}</span>
                        )}
                      </div>
                      {(t.statusNote || t.needsReplyNote) && (
                        <div className={`m-topic-sub${t.status === "error" ? " is-err" : ""}`}>
                          {t.needsReplyNote || t.statusNote}
                        </div>
                      )}
                    </button>
                  ))}
                  {filteredTopics.length === 0 && (
                    <div className="m-sb-empty">没有匹配的话题</div>
                  )}
                </div>

                <div className="m-sb-footer">
                  <button
                    type="button"
                    className="m-sb-new-btn"
                    disabled={!activeHost?.online}
                    onClick={() => void handleCreateTopic()}
                  >
                    <Plus size={15} />
                    <span>新建话题</span>
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    title="设备与外观设置"
                    onClick={() => setOverlay("devices")}
                  >
                    <Settings size={15} />
                  </button>
                </div>
              </div>
            </aside>
          </div>
        )}

        {/* ================= Cross-Device Inbox Sheet ================= */}
        {overlay === "inbox" && (
          <div className="m-scrim" onClick={() => setOverlay("none")}>
            <section className="m-full-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="m-sheet-head">
                <div className="m-sheet-head-top">
                  <h3>收件箱</h3>
                  <div className="m-sheet-head-right">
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
                      onClick={() => setOverlay("none")}
                      aria-label="关闭"
                    >
                      <X size={16} />
                    </button>
                  </div>
                </div>
                {inboxTab === "pending" && (
                  <div className="m-filter-row">
                    <button
                      type="button"
                      className={`m-fpill${inboxScope === "all" ? " is-active" : ""}`}
                      onClick={() => setInboxScope("all")}
                    >
                      全部设备
                    </button>
                    {activeHost && (
                      <button
                        type="button"
                        className={`m-fpill${inboxScope === "current" ? " is-active" : ""}`}
                        onClick={() => setInboxScope("current")}
                      >
                        仅 {activeHost.deviceName}
                      </button>
                    )}
                  </div>
                )}
              </div>

              <div className="m-sheet-list">
                {inboxTab === "pending" ? (
                  visibleInboxEntries.length === 0 ? (
                    <div className="m-sheet-empty">全部待办已清空</div>
                  ) : (
                    visibleInboxEntries.map((entry) => (
                      <button
                        key={`${entry.hostId}:${entry.key}`}
                        type="button"
                        className="m-inbox-item"
                        onClick={() => {
                          if (entry.hostId !== activeHost?.deviceId) {
                            relayClient.setActiveHost(entry.hostId);
                          }
                          setActiveTopicId(entry.topicId);
                          setOverlay("none");
                        }}
                      >
                        <div className="m-inbox-top">
                          <span className="m-inbox-host">{entry.hostName}</span>
                          <span className="m-inbox-kind">{entry.badgeLabel}</span>
                        </div>
                        <div className="m-inbox-title">{entry.title}</div>
                        <div className="m-inbox-sub">{entry.topicTitle}</div>
                      </button>
                    ))
                  )
                ) : handledApprovals.length === 0 ? (
                  <div className="m-sheet-empty">暂无历史审批记录</div>
                ) : (
                  handledApprovals.map((apr) => (
                    <button
                      key={apr.id}
                      type="button"
                      className="m-inbox-item"
                      onClick={() => {
                        setActiveTopicId(apr.topicId);
                        setOverlay("none");
                      }}
                    >
                      <div className="m-inbox-top">
                        <span className="m-inbox-host">{activeHost?.deviceName}</span>
                        <span className="m-inbox-kind">
                          {apr.status === "approved" ? "已通过" : apr.status}
                        </span>
                      </div>
                      <div className="m-inbox-title">{apr.title}</div>
                      <div className="m-inbox-sub">{apr.topicTitle || "未命名话题"}</div>
                    </button>
                  ))
                )}
              </div>
            </section>
          </div>
        )}

        {/* ================= Devices & QR Pairing Sheet ================= */}
        {overlay === "devices" && (
          <div
            className="m-scrim"
            onClick={() => {
              if (snap.hosts.length > 0) {
                stopCameraScan();
                setOverlay("none");
              }
            }}
          >
            <section className="m-full-sheet" onClick={(e) => e.stopPropagation()}>
              <div className="m-sheet-head">
                <div className="m-sheet-head-top">
                  <h3>已配对电脑</h3>
                  {snap.hosts.length > 0 && (
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => {
                        stopCameraScan();
                        setOverlay("none");
                      }}
                      aria-label="关闭"
                    >
                      <X size={16} />
                    </button>
                  )}
                </div>
              </div>

              <div className="m-pair-body">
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
                  <div className="inset-group">
                    {snap.hosts.map((h) => (
                      <div key={h.deviceId} className="inset-row m-dev-row">
                        <button
                          type="button"
                          className="m-dev-row-main"
                          onClick={() => {
                            relayClient.setActiveHost(h.deviceId);
                            setOverlay("none");
                          }}
                        >
                          <span className="m-dev-row-title">
                            <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
                            <strong>{h.deviceName}</strong>
                          </span>
                          <span className="m-dev-fp">{h.fingerprint}</span>
                        </button>
                        <button
                          type="button"
                          className="icon-btn"
                          title="移除此电脑"
                          onClick={() => void relayClient.removeHost(h.deviceId)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                <div className="inset-group">
                  <div className="inset-row m-dev-row">
                    <span style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-strong)" }}>
                      外观主题
                    </span>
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
                  <div className="inset-row m-dev-row">
                    <span style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-strong)" }}>
                      端到端加密
                    </span>
                    <span className="m-dev-fp">ECDH P-256 · AES-GCM</span>
                  </div>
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
