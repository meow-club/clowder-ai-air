import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { touchActiveAgentEvent } from "../../lib/agentSilence";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type DeliveryMode,
  type Message,
  type Topic,
  type TopicQueueSnapshot,
  type Work,
} from "../../lib/api";
import { relayClient } from "../../lib/relayClient";
import { applyTopicStreamEvent } from "../../lib/topicStream";
import {
  MOBILE_PAGE_LIMIT,
  TOPIC_CACHE_MAX,
  type CachedTopicView,
} from "./mobileTypes";

interface PageMetaState {
  hasMore: boolean;
  oldestSeq: number;
  loadingOlder: boolean;
  messagesLoading: boolean;
}

const EMPTY_PAGE_META: PageMetaState = {
  hasMore: false,
  oldestSeq: 0,
  loadingOlder: false,
  messagesLoading: false,
};

export interface UseMobileTopicSessionOptions {
  activeHostId: string;
  activeHostSessionReady: boolean;
  topics: Topic[];
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  refreshAllHostsInbox: () => Promise<void>;
  showToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
  onCapturePrependAnchor: () => void;
  onClearPrependAnchor: () => void;
  onPinToBottomNext: () => void;
  onResetScrollForTopic: () => void;
  onCloseSheet: () => void;
}

export function useMobileTopicSession({
  activeHostId,
  activeHostSessionReady,
  topics,
  setTopics,
  refreshAllHostsInbox,
  showToast,
  L,
  onCapturePrependAnchor,
  onClearPrependAnchor,
  onPinToBottomNext,
  onResetScrollForTopic,
  onCloseSheet,
}: UseMobileTopicSessionOptions) {
  const [activeTopicId, setActiveTopicId] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesTopicId, setMessagesTopicId] = useState("");
  const [activeAgents, setActiveAgents] = useState<string[]>([]);
  const [activeAgentStates, setActiveAgentStates] = useState<Record<string, ActiveAgentState>>({});
  const [topicQueue, setTopicQueue] = useState<TopicQueueSnapshot | null>(null);
  const [topicWorks, setTopicWorks] = useState<Work[]>([]);
  const [topicApprovals, setTopicApprovals] = useState<Record<string, Approval>>({});
  const [pageMeta, setPageMeta] = useState<PageMetaState>(EMPTY_PAGE_META);

  const topicCacheRef = useRef<Map<string, CachedTopicView>>(new Map());
  const sessionEpochRef = useRef(0);
  const activeSessionKeyRef = useRef("");
  const loadingOlderEpochRef = useRef<number | null>(null);

  const activeTopic: Topic | undefined = useMemo(
    () => topics.find((t) => t.id === activeTopicId) ?? topics[0],
    [topics, activeTopicId],
  );

  const saveTopicCache = useCallback((cacheKey: string, view: CachedTopicView) => {
    const m = topicCacheRef.current;
    m.delete(cacheKey);
    m.set(cacheKey, view);
    if (m.size > TOPIC_CACHE_MAX) {
      const oldestKey = m.keys().next().value;
      if (oldestKey) m.delete(oldestKey);
    }
  }, []);

  const resetForEmptyHost = useCallback(() => {
    sessionEpochRef.current += 1;
    activeSessionKeyRef.current = "";
    loadingOlderEpochRef.current = null;
    setMessages([]);
    setActiveTopicId("");
    setPageMeta(EMPTY_PAGE_META);
  }, []);

  const ensureDefaultTopic = useCallback((tpList: Topic[]) => {
    setActiveTopicId((prev) => {
      if (prev && tpList.some((t) => t.id === prev)) return prev;
      return tpList[0]?.id ?? "";
    });
  }, []);

  useEffect(() => {
    const tid = activeTopic?.id;
    const epoch = sessionEpochRef.current + 1;
    sessionEpochRef.current = epoch;
    loadingOlderEpochRef.current = null;
    if (!tid || !activeHostId) {
      activeSessionKeyRef.current = "";
      setMessages([]);
      setMessagesTopicId("");
      setActiveAgents([]);
      setActiveAgentStates({});
      setTopicQueue(null);
      setTopicWorks([]);
      setPageMeta(EMPTY_PAGE_META);
      return;
    }
    const cacheKey = `${activeHostId}:${tid}`;
    activeSessionKeyRef.current = cacheKey;
    const isCurrentSession = () =>
      sessionEpochRef.current === epoch && activeSessionKeyRef.current === cacheKey;
    const cached = topicCacheRef.current.get(cacheKey);
    if (cached) {
      setMessages(cached.messages);
      setMessagesTopicId(tid);
      setTopicApprovals(cached.approvals);
      setActiveAgents(cached.activeAgents);
      setActiveAgentStates({});
      setTopicQueue(cached.queue);
      setTopicWorks(cached.works);
      setPageMeta({
        hasMore: cached.hasMore,
        oldestSeq: cached.oldestSeq,
        loadingOlder: false,
        messagesLoading: false,
      });
    } else {
      setMessages([]);
      setMessagesTopicId("");
      setActiveAgents([]);
      setActiveAgentStates({});
      setTopicQueue(null);
      setTopicWorks([]);
      setPageMeta({ ...EMPTY_PAGE_META, messagesLoading: activeHostSessionReady });
    }
    if (!activeHostSessionReady) return;

    let cancelled = false;
    setPageMeta((prev) => ({ ...prev, messagesLoading: !cached }));
    void Promise.all([
      api.listMessages(tid, { compact: true, limit: MOBILE_PAGE_LIMIT }),
      api.listApprovals({ topicId: tid, limit: 50 }).catch(() => ({ approvals: [] as Approval[] })),
      api.listWorks({ topicId: tid, limit: 30 }).catch(() => ({ works: [] as Work[] })),
    ])
      .then(([res, aprRes, worksRes]) => {
        if (cancelled || !isCurrentSession()) return;
        const list = res.messages ?? [];
        const aprMap: Record<string, Approval> = {};
        for (const a of aprRes.approvals ?? []) aprMap[a.id] = a;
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
        setPageMeta({
          hasMore: nextHasMore,
          oldestSeq: nextOldest,
          loadingOlder: false,
          messagesLoading: false,
        });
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
        if (lastSeq > 0) void api.markTopicRead(tid, lastSeq).catch(() => {});
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled && isCurrentSession()) {
          setPageMeta((prev) => ({ ...prev, messagesLoading: false }));
        }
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
        setMessages((prev) =>
          applyTopicStreamEvent(prev, { type: "message_works_updated", data: d }),
        );
        void api
          .listWorks({ topicId: tid, limit: 30 })
          .then((r) => {
            if (!cancelled && isCurrentSession()) setTopicWorks(r.works ?? []);
          })
          .catch(() => {});
      },
      onMessageUsageUpdated: (d) => {
        setMessages((prev) =>
          applyTopicStreamEvent(prev, { type: "message_usage_updated", data: d }),
        );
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
          if (status === "working") return prev.includes(agentId) ? prev : [...prev, agentId];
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
      onQueueUpdated: (nextQueue) => setTopicQueue(nextQueue),
      onTopicUpdated: (tp) => setTopics((prev) => prev.map((t) => (t.id === tp.id ? tp : t))),
      onApprovalUpdated: (apr) => {
        setTopicApprovals((prev) => ({ ...prev, [apr.id]: apr }));
        void refreshAllHostsInbox();
      },
    });

    return () => {
      cancelled = true;
      sessionEpochRef.current += 1;
      loadingOlderEpochRef.current = null;
      unsub();
    };
  }, [activeTopic?.id, activeHostId, activeHostSessionReady, refreshAllHostsInbox, saveTopicCache, setTopics]);

  const handleLoadOlderMessages = useCallback(async () => {
    const tid = activeTopic?.id;
    const reqEpoch = sessionEpochRef.current;
    const reqKey = tid && activeHostId ? `${activeHostId}:${tid}` : "";
    if (
      !tid ||
      !activeHostId ||
      !pageMeta.hasMore ||
      pageMeta.loadingOlder ||
      pageMeta.oldestSeq <= 0 ||
      activeSessionKeyRef.current !== reqKey ||
      loadingOlderEpochRef.current === reqEpoch
    ) {
      return;
    }
    const isStale = () =>
      sessionEpochRef.current !== reqEpoch || activeSessionKeyRef.current !== reqKey;
    loadingOlderEpochRef.current = reqEpoch;
    setPageMeta((prev) => ({ ...prev, loadingOlder: true }));
    try {
      const res = await api.listMessages(tid, {
        compact: true,
        limit: MOBILE_PAGE_LIMIT,
        beforeSeq: pageMeta.oldestSeq,
      });
      if (isStale()) return;
      const older = res.messages ?? [];
      const nextHasMore = Boolean(res.hasMore);
      const nextOldest = res.oldestSeq ?? older[0]?.seq ?? pageMeta.oldestSeq;
      onCapturePrependAnchor();
      setMessages((prev) => {
        if (isStale()) return prev;
        const seen = new Set(prev.map((m) => m.id));
        const merged = [...older.filter((m) => !seen.has(m.id)), ...prev];
        saveTopicCache(reqKey, {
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
      if (isStale()) return;
      setPageMeta((prev) => ({
        ...prev,
        hasMore: nextHasMore,
        oldestSeq: nextOldest,
      }));
    } catch {
      if (isStale()) return;
      onClearPrependAnchor();
      showToast(L("加载更早消息失败", "Failed to load earlier messages"));
    } finally {
      if (loadingOlderEpochRef.current === reqEpoch) {
        loadingOlderEpochRef.current = null;
      }
      if (!isStale()) {
        setPageMeta((prev) => ({ ...prev, loadingOlder: false }));
      }
    }
  }, [
    activeTopic?.id,
    activeHostId,
    pageMeta.hasMore,
    pageMeta.loadingOlder,
    pageMeta.oldestSeq,
    saveTopicCache,
    topicApprovals,
    activeAgents,
    topicQueue,
    topicWorks,
    showToast,
    L,
    onCapturePrependAnchor,
    onClearPrependAnchor,
  ]);

  const selectTopic = useCallback(
    (tid: string, targetHostId?: string) => {
      const nextHostId = targetHostId || activeHostId;
      if (targetHostId && targetHostId !== activeHostId) {
        relayClient.setActiveHost(targetHostId);
      }
      if (tid !== activeTopicId || (targetHostId && targetHostId !== activeHostId)) {
        sessionEpochRef.current += 1;
        activeSessionKeyRef.current = nextHostId && tid ? `${nextHostId}:${tid}` : "";
        loadingOlderEpochRef.current = null;
        onResetScrollForTopic();
        const cached = nextHostId ? topicCacheRef.current.get(`${nextHostId}:${tid}`) : undefined;
        if (cached) {
          setMessages(cached.messages);
          setMessagesTopicId(tid);
          setTopicApprovals(cached.approvals);
          setActiveAgents(cached.activeAgents);
          setActiveAgentStates({});
          setTopicQueue(cached.queue);
          setTopicWorks(cached.works);
          setPageMeta({
            hasMore: cached.hasMore,
            oldestSeq: cached.oldestSeq,
            loadingOlder: false,
            messagesLoading: false,
          });
        } else {
          setMessages([]);
          setMessagesTopicId("");
          setActiveAgents([]);
          setActiveAgentStates({});
          setTopicQueue(null);
          setTopicWorks([]);
          setPageMeta({ ...EMPTY_PAGE_META, messagesLoading: true });
        }
        setActiveTopicId(tid);
      }
      onCloseSheet();
    },
    [activeHostId, activeTopicId, onResetScrollForTopic, onCloseSheet],
  );

  const handleSendMessage = useCallback(
    async (content: string, attachmentIds: string[], delivery?: DeliveryMode) => {
      if (!activeTopic) throw new Error(L("当前没有选中的话题", "No topic selected"));
      onPinToBottomNext();
      const res = await api.postMessage(activeTopic.id, content, {
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        delivery,
      });
      if (res.queue) setTopicQueue(res.queue);
      return { queued: Boolean(res.queued) };
    },
    [activeTopic, L, onPinToBottomNext],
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
  }, [activeTopic, setTopics, showToast, refreshAllHostsInbox, L]);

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
    [activeTopic, setTopics, showToast, L],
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

  const worksById = useMemo(() => {
    const map = new Map<string, Work>();
    for (const w of topicWorks) map.set(w.id, w);
    return map;
  }, [topicWorks]);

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
      if (m.channel !== "dm" && m.senderType === "agent" && m.agentId) return m.agentId;
    }
    return activeTopic?.preferredAgentIds?.[0] ?? "";
  }, [messages, activeTopic?.preferredAgentIds]);

  const markTopicCreatedOpen = useCallback((tid: string) => {
    setMessagesTopicId(tid);
    setPageMeta((prev) => ({ ...prev, messagesLoading: false }));
  }, []);

  return {
    activeTopic,
    activeTopicId,
    setActiveTopicId,
    messages,
    messagesTopicId,
    activeAgentStates,
    topicQueue,
    setTopicQueue,
    topicApprovals,
    setTopicApprovals,
    worksById,
    effectiveActiveAgents,
    recentResponderId,
    hasMoreMessages: pageMeta.hasMore,
    loadingOlder: pageMeta.loadingOlder,
    messagesLoading: pageMeta.messagesLoading,
    resetForEmptyHost,
    ensureDefaultTopic,
    markTopicCreatedOpen,
    handleLoadOlderMessages,
    selectTopic,
    handleSendMessage,
    handleCancelTopic,
    handleDismissStatus,
    handleChangeAgentEfforts,
    handleResolveApproval,
    handleResolveDecision,
  };
}
