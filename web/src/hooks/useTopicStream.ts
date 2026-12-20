import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HarnessLoginRequest } from "../components/HarnessLoginModal";
import { touchActiveAgentEvent } from "../lib/agentSilence";
import {
  api,
  subscribeTopicEvents,
  type ActiveAgentState,
  type Approval,
  type Message,
  type Topic,
  type TopicQueueSnapshot,
  type TreeListing,
} from "../lib/api";
import { deleteTopicDraft } from "../lib/draftStore";
import { tr } from "../lib/i18n";
import { deleteTopicScrollSnapshot } from "../lib/scrollMemory";
import { upsertActiveTopic } from "../lib/topicFilter";
import {
  applyTopicStreamEvent,
  reconcileTopicMessagesSnapshot,
  type TopicStreamEvent,
} from "../lib/topicStream";
import { VIEW_CACHE_KEYS, deleteCached, getCached, setCached } from "../lib/viewCache";

const EMPTY_MESSAGES: Message[] = [];
const EMPTY_STRING_LIST: string[] = [];
const EMPTY_ACTIVE_AGENT_STATES: Record<string, ActiveAgentState> = {};

function makeWatchClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fs-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface UseTopicStreamOptions {
  activeTopic: Topic | null;
  activeTopicId: string | null;
  activeTopicIdRef: React.RefObject<string | null>;
  creatingNewTopicRef: React.RefObject<boolean>;
  topicsRef: React.RefObject<Topic[]>;
  externalTopicRef: React.RefObject<Topic | null>;
  activeViewedTopicId: string | null;
  topics: Topic[];
  setTopics: React.Dispatch<React.SetStateAction<Topic[]>>;
  setExternalTopic: React.Dispatch<React.SetStateAction<Topic | null>>;
  setActiveTopicId: React.Dispatch<React.SetStateAction<string | null>>;
  setLoginRequest: React.Dispatch<React.SetStateAction<HarnessLoginRequest | null>>;
  markReadIfVisible: (topicId: string, upToSeq?: number) => void;
  refreshTopics: () => Promise<void>;
  scheduleWorktreeRefresh: (topicId: string | null) => void;
}

export function useTopicStream({
  activeTopic,
  activeTopicId,
  activeTopicIdRef,
  creatingNewTopicRef,
  topicsRef,
  externalTopicRef,
  activeViewedTopicId,
  topics,
  setTopics,
  setExternalTopic,
  setActiveTopicId,
  setLoginRequest,
  markReadIfVisible,
  refreshTopics,
  scheduleWorktreeRefresh,
}: UseTopicStreamOptions) {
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
  const [topicApprovals, setTopicApprovals] = useState<Approval[]>([]);
  const [fsReconnectTick, setFsReconnectTick] = useState(0);

  const promptedAuthMsgIdsRef = useRef<Set<string>>(new Set());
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
        setTopicMessages({ topicId, items, loaded: true });
        setTopicActive({ topicId, agents: msgRes.activeAgents, states: nextStates });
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
            const nextStates = touchActiveAgentEvent(
              prev.states,
              d.agentId,
              d.event.timestamp,
              d.messageId,
            );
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
  }, [
    activeTopicId,
    watchClientId,
    markReadIfVisible,
    refreshTopics,
    scheduleWorktreeRefresh,
    activeTopicIdRef,
    creatingNewTopicRef,
    topicsRef,
    externalTopicRef,
    setTopics,
    setExternalTopic,
    setActiveTopicId,
    setLoginRequest,
  ]);

  const activeViewedTopicUnread = useMemo(() => {
    if (!activeViewedTopicId) return 0;
    const activeTp = topics.find((t) => t.id === activeViewedTopicId);
    return activeTp?.unreadCount ?? 0;
  }, [activeViewedTopicId, topics]);

  useEffect(() => {
    if (!activeViewedTopicId || activeViewedTopicUnread <= 0) return;
    markReadIfVisible(activeViewedTopicId);
  }, [activeViewedTopicId, activeViewedTopicUnread, markReadIfVisible]);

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

  return {
    topicQueue,
    setTopicQueue,
    topicApprovals,
    fsReconnectTick,
    watchClientId,
    subscribeFSTree,
    resolvedTopicMessages,
    resolvedTopicMessagesLoaded,
    resolvedActiveAgents,
    resolvedActiveAgentStates,
  };
}
