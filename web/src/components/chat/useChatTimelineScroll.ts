import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type { Message } from "../../lib/api";
import {
  HISTORY_WINDOW_INITIAL,
  HISTORY_WINDOW_STEP,
  computeExpandedWindowCount,
  computeWindowBounds,
  findTimelineItemIndex,
  focusWindow,
} from "../../lib/historyWindow";
import {
  flushTopicScrollSnapshots,
  getTopicScrollSnapshot,
  setTopicScrollSnapshot,
} from "../../lib/scrollMemory";
import {
  ANCHOR_SETTLE_MS,
  SMOOTH_TO_BOTTOM_MS,
  createInitialScrollMachine,
  recordProgrammaticScroll,
  resolveResizeAction,
  resolveRestoredScrollOutcome,
  resolveTailAppendAction,
  transitionAnchor,
  transitionFree,
  transitionOnScroll,
  transitionPinBottom,
  transitionUserIntent,
  type TimelineScrollMachine,
} from "../../lib/timelineScrollState";
import { sortTimelineMessages } from "../../lib/topicStream";
import type { TimelineItem } from "../ChatTimelineRow";
import {
  applyRestoredDomScroll,
  applyTimelineAnchor,
  captureTimelineSnapshot,
  distanceFromBottom,
  groupTimelineItems,
  measureAnchorOffset,
  watchSmoothJumpSettlement,
  writeProgrammaticScrollTop,
} from "./chatTimelineScrollHelpers";

export { groupTimelineItems };

interface ScrollRuntime {
  timelineRef: MutableRefObject<HTMLDivElement | null>;
  timelineInnerRef: MutableRefObject<HTMLDivElement | null>;
  historyGateRef: MutableRefObject<HTMLDivElement | null>;
  machine: TimelineScrollMachine;
  lastScrollTop: number | null;
  restoredTopicId: string | null;
  pendingPrepend: {
    topicId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
    source: "window" | "server";
  } | null;
  wasLoadingOlder: boolean;
  cancelPendingSmoothJump: (() => void) | null;
  pendingJump: {
    topicId: string;
    targetId: string;
    behavior: ScrollBehavior;
    block: ScrollLogicalPosition;
  } | null;
  highlightTimer: number | null;
  persistScrollTimer: number | null;
  prevMessageCount: number;
  prevTimelineInfo: { topicId: string; len: number };
  prevTail: { topicId: string; id: string | null };
  timelineItems: TimelineItem[];
  activeWindowCount: number;
  hasMoreOnServer: boolean;
  loadingOlderMessages: boolean;
  onLoadOlderMessages?: () => void;
  onEnsureAllMessagesLoaded?: () => void;
  setHighlightedMsgId: Dispatch<SetStateAction<string | null>>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowState: Dispatch<SetStateAction<{ topicId: string; count: number }>>;
}

function useScrollActions(rt: ScrollRuntime, topicId: string, topicIdRef: MutableRefObject<string>) {
  const pinToBottomInstant = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el) return;
    const appliedTop = writeProgrammaticScrollTop(el, el.scrollHeight);
    rt.lastScrollTop = el.scrollTop;
    rt.machine = recordProgrammaticScroll(rt.machine, appliedTop);
  }, [rt]);

  const releaseBottomPin = useCallback(() => {
    rt.machine = transitionFree(rt.machine);
  }, [rt]);

  const pinBottomForSend = useCallback(() => {
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.machine = transitionPinBottom(rt.machine);
    rt.setShowJumpToBottom(false);
    rt.setHasUnreadBelow(false);
    pinToBottomInstant();
    setTopicScrollSnapshot(
      topicIdRef.current,
      { atBottom: true, scrollTop: rt.timelineRef.current?.scrollHeight ?? 0 },
      true,
    );
  }, [rt, pinToBottomInstant, topicIdRef]);

  const handleJumpToBottom = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el) return;
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.machine = transitionPinBottom(rt.machine, {
      smoothUntil: performance.now() + SMOOTH_TO_BOTTOM_MS,
    });
    rt.setShowJumpToBottom(false);
    rt.setHasUnreadBelow(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setTopicScrollSnapshot(topicId, { atBottom: true, scrollTop: el.scrollHeight }, true);
  }, [rt, topicId]);

  const executeDomJump = useCallback(
    (targetId: string, behavior: ScrollBehavior, block: ScrollLogicalPosition = "center", onDone?: () => void) => {
      window.requestAnimationFrame(() => {
        const el = document.getElementById(`msg-${targetId}`);
        if (!el) return;
        const parentDetails = el.closest("details");
        if (parentDetails && !parentDetails.open) parentDetails.open = true;
        const timelineEl = rt.timelineRef.current;
        const beforeTop = timelineEl?.scrollTop ?? 0;
        const jumpTopicId = topicIdRef.current;
        rt.cancelPendingSmoothJump?.();
        rt.cancelPendingSmoothJump = null;
        rt.lastScrollTop = beforeTop;
        rt.machine = transitionFree(rt.machine);
        el.scrollIntoView({ behavior, block });

        const establishAnchor = () => {
          if (!timelineEl || !el.isConnected || topicIdRef.current !== jumpTopicId) return;
          const anchorEl = el.closest<HTMLElement>("[data-scroll-anchor]") ?? el;
          const anchorId = anchorEl.dataset.scrollAnchor;
          if (!anchorId) return;
          const anchorOffset = measureAnchorOffset(timelineEl, rt.timelineInnerRef.current, anchorEl);
          rt.machine = transitionAnchor(rt.machine, {
            topicId: jumpTopicId,
            anchorId,
            anchorOffset,
            settleUntil: performance.now() + ANCHOR_SETTLE_MS,
          });
        };

        if (behavior === "auto" && timelineEl) {
          const afterTop = timelineEl.scrollTop;
          rt.lastScrollTop = afterTop;
          if (Math.abs(afterTop - beforeTop) >= 0.5) {
            rt.machine = recordProgrammaticScroll(rt.machine, afterTop);
          }
          establishAnchor();
        } else if (timelineEl) {
          const cancel = watchSmoothJumpSettlement(timelineEl, () => {
            if (rt.cancelPendingSmoothJump === cancel) rt.cancelPendingSmoothJump = null;
            establishAnchor();
          });
          rt.cancelPendingSmoothJump = cancel;
        }

        rt.setHighlightedMsgId(null);
        window.requestAnimationFrame(() => rt.setHighlightedMsgId(targetId));
        if (rt.highlightTimer !== null) window.clearTimeout(rt.highlightTimer);
        rt.highlightTimer = window.setTimeout(() => {
          rt.setHighlightedMsgId((curr) => (curr === targetId ? null : curr));
        }, 1800);
        onDone?.();
      });
    },
    [rt, topicIdRef],
  );

  const handleJumpToMessage = useCallback(
    (targetId: string, behavior: ScrollBehavior = "smooth", block: ScrollLogicalPosition = "center", onDone?: () => void) => {
      const idx = findTimelineItemIndex(rt.timelineItems, targetId);
      if (idx < 0) {
        if (rt.hasMoreOnServer && rt.onEnsureAllMessagesLoaded) {
          rt.pendingJump = { topicId: topicIdRef.current, targetId, behavior, block };
          rt.onEnsureAllMessagesLoaded();
        }
        return;
      }
      const needed = computeExpandedWindowCount(rt.timelineItems.length, rt.activeWindowCount, idx);
      if (needed !== null) {
        rt.pendingJump = { topicId: topicIdRef.current, targetId, behavior, block };
        rt.setWindowState({ topicId: topicIdRef.current, count: needed });
        return;
      }
      executeDomJump(targetId, behavior, block, onDone);
    },
    [rt, executeDomJump, topicIdRef],
  );

  const handleLoadEarlier = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el || rt.pendingPrepend) return;
    const total = rt.timelineItems.length;
    const cur = rt.activeWindowCount;
    if (cur < total) {
      rt.pendingPrepend = {
        topicId: topicIdRef.current,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
        source: "window",
      };
      rt.setWindowState({ topicId: topicIdRef.current, count: Math.min(total, cur + HISTORY_WINDOW_STEP) });
      return;
    }
    if (rt.hasMoreOnServer && !rt.loadingOlderMessages && rt.onLoadOlderMessages) {
      rt.pendingPrepend = {
        topicId: topicIdRef.current,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
        source: "server",
      };
      rt.setWindowState({ topicId: topicIdRef.current, count: cur + HISTORY_WINDOW_STEP });
      rt.onLoadOlderMessages();
    }
  }, [rt, topicIdRef]);

  const handleUserScrollIntent = useCallback(() => {
    const hadSmoothAnimation =
      (rt.machine.state.mode === "pinned-bottom" && rt.machine.state.smoothUntil !== undefined) ||
      rt.cancelPendingSmoothJump !== null;
    rt.cancelPendingSmoothJump?.();
    rt.cancelPendingSmoothJump = null;
    rt.machine = transitionUserIntent(rt.machine);
    if (hadSmoothAnimation) {
      const el = rt.timelineRef.current;
      if (el) {
        el.scrollTo({ top: el.scrollTop, behavior: "instant" });
        rt.lastScrollTop = el.scrollTop;
      }
    }
  }, [rt]);

  const handleTimelineScroll = useCallback(() => {
    const el = rt.timelineRef.current;
    if (!el || rt.restoredTopicId !== topicId) return;
    const prevScrollTop = rt.lastScrollTop ?? undefined;
    rt.lastScrollTop = el.scrollTop;
    const outcome = transitionOnScroll(rt.machine, {
      scrollTop: el.scrollTop,
      distanceFromBottom: distanceFromBottom(el),
      now: performance.now(),
      prevScrollTop,
    });
    rt.machine = outcome.machine;
    if (outcome.ignored) return;
    rt.setShowJumpToBottom(outcome.showJumpToBottom);
    if (outcome.clearUnreadBelow) rt.setHasUnreadBelow(false);
    if (outcome.shouldPersistSnapshot) {
      setTopicScrollSnapshot(topicId, captureTimelineSnapshot(el, rt.timelineInnerRef.current), false);
      if (rt.persistScrollTimer === null) {
        rt.persistScrollTimer = window.setTimeout(() => {
          rt.persistScrollTimer = null;
          flushTopicScrollSnapshots();
        }, 150);
      }
    }
  }, [rt, topicId]);

  return {
    pinToBottomInstant, releaseBottomPin, pinBottomForSend, handleJumpToBottom,
    executeDomJump, handleJumpToMessage, handleLoadEarlier, handleUserScrollIntent, handleTimelineScroll,
  };
}

function useScrollObserversAndWindow(
  rt: ScrollRuntime,
  topicId: string,
  messagesLoaded: boolean,
  timelineLength: number,
  visibleLength: number,
  hiddenCount: number,
  hasMoreOnServer: boolean,
  loadingOlderMessages: boolean,
  actions: ReturnType<typeof useScrollActions>,
) {
  useLayoutEffect(() => {
    const prev = rt.prevTimelineInfo;
    if (prev.topicId !== topicId) {
      rt.prevTimelineInfo = { topicId, len: timelineLength };
      return;
    }
    if (messagesLoaded && prev.len > 0 && timelineLength > prev.len && rt.activeWindowCount < prev.len) {
      const delta = timelineLength - prev.len;
      rt.setWindowState((curr) => ({
        topicId,
        count: (curr.topicId === topicId ? curr.count : HISTORY_WINDOW_INITIAL) + delta,
      }));
    }
    if (messagesLoaded) rt.prevTimelineInfo = { topicId, len: timelineLength };
  }, [rt, topicId, messagesLoaded, timelineLength]);

  useLayoutEffect(() => {
    const prepend = rt.pendingPrepend;
    if (!prepend || prepend.topicId !== topicId) return;
    rt.pendingPrepend = null;
    const el = rt.timelineRef.current;
    if (!el) return;
    const delta = el.scrollHeight - prepend.prevScrollHeight;
    if (delta > 0) {
      const appliedTop = writeProgrammaticScrollTop(el, prepend.prevScrollTop + delta);
      rt.lastScrollTop = el.scrollTop;
      rt.machine = recordProgrammaticScroll(rt.machine, appliedTop);
    }
  }, [rt, topicId, visibleLength]);

  useEffect(() => {
    const finishedServerLoad = rt.wasLoadingOlder && !loadingOlderMessages;
    rt.wasLoadingOlder = loadingOlderMessages;
    if (
      rt.pendingPrepend?.topicId === topicId &&
      rt.pendingPrepend.source === "server" &&
      (finishedServerLoad || (!loadingOlderMessages && !hasMoreOnServer && hiddenCount === 0))
    ) {
      rt.pendingPrepend = null;
    }
  }, [rt, topicId, loadingOlderMessages, hasMoreOnServer, hiddenCount]);

  useEffect(() => {
    const pending = rt.pendingJump;
    if (!pending || pending.topicId !== topicId) return;
    if (!document.getElementById(`msg-${pending.targetId}`)) {
      const idx = findTimelineItemIndex(rt.timelineItems, pending.targetId);
      const needed = computeExpandedWindowCount(rt.timelineItems.length, rt.activeWindowCount, idx);
      if (needed !== null) rt.setWindowState({ topicId, count: needed });
      return;
    }
    rt.pendingJump = null;
    actions.executeDomJump(pending.targetId, pending.behavior, pending.block);
  }, [rt, topicId, timelineLength, visibleLength, actions.executeDomJump]);

  useEffect(() => {
    const gate = rt.historyGateRef.current;
    const root = rt.timelineRef.current;
    if (!gate || !root || (hiddenCount <= 0 && !hasMoreOnServer) || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && rt.restoredTopicId === topicId) actions.handleLoadEarlier();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    io.observe(gate);
    return () => io.disconnect();
  }, [rt, topicId, hiddenCount, hasMoreOnServer, actions.handleLoadEarlier]);

  useLayoutEffect(() => {
    return () => {
      if (rt.persistScrollTimer !== null) {
        window.clearTimeout(rt.persistScrollTimer);
        rt.persistScrollTimer = null;
      }
      flushTopicScrollSnapshots();
      rt.cancelPendingSmoothJump?.();
      rt.cancelPendingSmoothJump = null;
      rt.restoredTopicId = null;
      rt.lastScrollTop = null;
      rt.pendingPrepend = null;
      rt.wasLoadingOlder = false;
      rt.pendingJump = null;
      rt.machine = createInitialScrollMachine();
    };
  }, [rt, topicId]);

  useEffect(() => {
    const persist = () => {
      const el = rt.timelineRef.current;
      if (el && rt.restoredTopicId === topicId) {
        setTopicScrollSnapshot(topicId, captureTimelineSnapshot(el, rt.timelineInnerRef.current), true);
      }
    };
    const onVis = () => { if (document.visibilityState === "hidden") persist(); };
    window.addEventListener("pagehide", persist);
    window.addEventListener("beforeunload", persist);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("pagehide", persist);
      window.removeEventListener("beforeunload", persist);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [rt, topicId]);

  useEffect(() => {
    const inner = rt.timelineInnerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = rt.timelineRef.current;
      if (!el || rt.restoredTopicId !== topicId) return;
      const resolved = resolveResizeAction(rt.machine, topicId, performance.now());
      rt.machine = resolved.machine;
      if (resolved.action.kind === "pin-bottom") {
        actions.pinToBottomInstant();
      } else if (resolved.action.kind === "reapply-anchor") {
        const applied = applyTimelineAnchor(el, inner, resolved.action.anchorId, resolved.action.anchorOffset);
        rt.lastScrollTop = el.scrollTop;
        rt.machine = recordProgrammaticScroll(rt.machine, applied.appliedScrollTop);
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [rt, topicId, actions.pinToBottomInstant]);
}

function useScrollRestoreAndFollow(
  rt: ScrollRuntime,
  topicId: string,
  messagesLoaded: boolean,
  orderedMessages: Message[],
  timelineItems: TimelineItem[],
  redirects: Map<string, string>,
  visibleStartIndex: number,
  activeWindowCount: number,
  actions: ReturnType<typeof useScrollActions>,
  focusMessageId?: string | null,
  focusMessageSeq = 0,
  onFocusMessageHandled?: (seq?: number) => void,
) {
  const lastMsg = orderedMessages[orderedMessages.length - 1];

  useLayoutEffect(() => {
    if (!messagesLoaded || rt.restoredTopicId === topicId) return;
    const el = rt.timelineRef.current;
    if (!el) return;
    const saved = getTopicScrollSnapshot(topicId);
    const neededAnchorId = focusMessageId ?? (saved && !saved.atBottom ? saved.anchorId : undefined);
    if (neededAnchorId) {
      const idx = findTimelineItemIndex(timelineItems, neededAnchorId);
      const needed = computeExpandedWindowCount(timelineItems.length, activeWindowCount, idx);
      if (needed !== null) {
        rt.setWindowState({ topicId, count: needed });
        return;
      }
    }
    rt.restoredTopicId = topicId;
    rt.prevMessageCount = orderedMessages.length;
    if (focusMessageId) {
      rt.machine = transitionFree(rt.machine);
      return;
    }
    const { anchored, appliedScrollTop } = applyRestoredDomScroll(el, rt.timelineInnerRef.current, saved);
    rt.lastScrollTop = el.scrollTop;
    const restored = resolveRestoredScrollOutcome({
      topicId, saved, anchored, appliedScrollTop, distanceFromBottom: distanceFromBottom(el), now: performance.now(),
    });
    rt.machine = restored.machine;
    rt.setShowJumpToBottom(restored.showJumpToBottom);
    rt.setHasUnreadBelow(false);
  }, [rt, topicId, messagesLoaded, focusMessageId, orderedMessages.length, timelineItems, visibleStartIndex, activeWindowCount]);

  useEffect(() => {
    if (!focusMessageId || !messagesLoaded) return;
    if (!orderedMessages.some((m) => m.id === focusMessageId)) {
      if (rt.hasMoreOnServer && rt.onEnsureAllMessagesLoaded) rt.onEnsureAllMessagesLoaded();
      return;
    }
    const { target, expandTo } = focusWindow(timelineItems, activeWindowCount, focusMessageId, redirects);
    if (expandTo !== null) {
      rt.setWindowState({ topicId, count: expandTo });
      return;
    }
    let cancelled = false;
    const raf = window.requestAnimationFrame(() => {
      if (!cancelled) {
        actions.handleJumpToMessage(target, "auto", "center", () => {
          if (!cancelled) onFocusMessageHandled?.(focusMessageSeq);
        });
      }
    });
    return () => { cancelled = true; window.cancelAnimationFrame(raf); };
  }, [rt, focusMessageId, focusMessageSeq, messagesLoaded, orderedMessages, redirects, actions.handleJumpToMessage, onFocusMessageHandled, timelineItems, activeWindowCount, topicId]);

  useEffect(() => {
    const tailId = lastMsg?.id ?? null;
    if (!messagesLoaded || rt.restoredTopicId !== topicId) {
      rt.prevTail = { topicId, id: tailId };
      return;
    }
    const appendedAtTail = rt.prevTail.topicId === topicId && tailId !== null && tailId !== rt.prevTail.id;
    if (orderedMessages.length > rt.prevMessageCount && appendedAtTail) {
      const action = resolveTailAppendAction(rt.machine, lastMsg?.channel);
      if (action === "pin-bottom") actions.pinToBottomInstant();
      else if (action === "mark-unread") rt.setHasUnreadBelow(true);
    }
    rt.prevMessageCount = orderedMessages.length;
    rt.prevTail = { topicId, id: tailId };
  }, [rt, orderedMessages.length, lastMsg?.id, lastMsg?.channel, topicId, messagesLoaded, actions.pinToBottomInstant]);
}

export function useChatTimelineScroll({
  topicId,
  topicExternalKey,
  topicIdRef,
  messages,
  messagesLoaded,
  hasMoreOnServer = false,
  loadingOlderMessages = false,
  onLoadOlderMessages,
  onEnsureAllMessagesLoaded,
  focusMessageId,
  focusMessageSeq = 0,
  onFocusMessageHandled,
}: {
  topicId: string;
  topicExternalKey?: string;
  topicIdRef: MutableRefObject<string>;
  messages: Message[];
  messagesLoaded: boolean;
  hasMoreOnServer?: boolean;
  loadingOlderMessages?: boolean;
  onLoadOlderMessages?: () => void;
  onEnsureAllMessagesLoaded?: () => void;
  focusMessageId?: string | null;
  focusMessageSeq?: number;
  onFocusMessageHandled?: (seq?: number) => void;
}) {
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [windowState, setWindowState] = useState<{ topicId: string; count: number }>({
    topicId,
    count: HISTORY_WINDOW_INITIAL,
  });

  const orderedMessages = useMemo(() => sortTimelineMessages(messages), [messages]);
  const { items: timelineItems, redirects } = useMemo(
    () => groupTimelineItems(orderedMessages, topicExternalKey),
    [orderedMessages, topicExternalKey],
  );
  const activeWindowCount = windowState.topicId === topicId ? windowState.count : HISTORY_WINDOW_INITIAL;
  const { startIndex: visibleStartIndex, hiddenCount } = computeWindowBounds(timelineItems.length, activeWindowCount);
  const visibleItems = useMemo(
    () => (hiddenCount > 0 ? timelineItems.slice(visibleStartIndex) : timelineItems),
    [timelineItems, hiddenCount, visibleStartIndex],
  );

  const rtRef = useRef<ScrollRuntime | null>(null);
  if (rtRef.current === null) {
    rtRef.current = {
      timelineRef: { current: null },
      timelineInnerRef: { current: null },
      historyGateRef: { current: null },
      machine: createInitialScrollMachine(),
      lastScrollTop: null,
      restoredTopicId: null,
      pendingPrepend: null,
      wasLoadingOlder: loadingOlderMessages,
      cancelPendingSmoothJump: null,
      pendingJump: null,
      highlightTimer: null,
      persistScrollTimer: null,
      prevMessageCount: 0,
      prevTimelineInfo: { topicId, len: 0 },
      prevTail: { topicId, id: orderedMessages[orderedMessages.length - 1]?.id ?? null },
      timelineItems,
      activeWindowCount,
      hasMoreOnServer,
      loadingOlderMessages,
      onLoadOlderMessages,
      onEnsureAllMessagesLoaded,
      setHighlightedMsgId,
      setShowJumpToBottom,
      setHasUnreadBelow,
      setWindowState,
    };
  }
  const rt = rtRef.current;
  rt.timelineItems = timelineItems;
  rt.activeWindowCount = activeWindowCount;
  rt.hasMoreOnServer = hasMoreOnServer;
  rt.loadingOlderMessages = loadingOlderMessages;
  rt.onLoadOlderMessages = onLoadOlderMessages;
  rt.onEnsureAllMessagesLoaded = onEnsureAllMessagesLoaded;

  useEffect(() => () => {
    if (rt.highlightTimer !== null) window.clearTimeout(rt.highlightTimer);
    if (rt.persistScrollTimer !== null) window.clearTimeout(rt.persistScrollTimer);
  }, [rt]);

  useEffect(() => { setShowJumpToBottom(false); setHasUnreadBelow(false); }, [topicId]);

  const actions = useScrollActions(rt, topicId, topicIdRef);
  useScrollObserversAndWindow(
    rt, topicId, messagesLoaded, timelineItems.length, visibleItems.length,
    hiddenCount, hasMoreOnServer, loadingOlderMessages, actions,
  );
  useScrollRestoreAndFollow(
    rt, topicId, messagesLoaded, orderedMessages, timelineItems, redirects,
    visibleStartIndex, activeWindowCount, actions, focusMessageId, focusMessageSeq, onFocusMessageHandled,
  );

  return {
    timelineRef: rt.timelineRef, timelineInnerRef: rt.timelineInnerRef, historyGateRef: rt.historyGateRef,
    orderedMessages, timelineItems, redirects, visibleItems, visibleStartIndex, hiddenCount,
    highlightedMsgId, showJumpToBottom, hasUnreadBelow,
    releaseBottomPin: actions.releaseBottomPin, pinBottomForSend: actions.pinBottomForSend,
    handleJumpToMessage: actions.handleJumpToMessage, handleLoadEarlier: actions.handleLoadEarlier,
    handleJumpToBottom: actions.handleJumpToBottom, handleUserScrollIntent: actions.handleUserScrollIntent,
    handleTimelineScroll: actions.handleTimelineScroll,
  };
}
