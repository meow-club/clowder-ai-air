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
import { sortTimelineMessages } from "../../lib/topicStream";
import type { TimelineItem } from "../ChatTimelineRow";
import {
  BOTTOM_PIN_THRESHOLD,
  JUMP_BTN_THRESHOLD,
  applyRestoredScrollSnapshot,
  applyTimelineAnchor,
  captureTimelineSnapshot,
  distanceFromBottom,
  groupTimelineItems,
  type TimelineScrollRefs,
} from "./chatTimelineScrollHelpers";

export { groupTimelineItems };

function useTimelineScrollRefs(
  topicId: string,
  timelineItems: TimelineItem[],
  activeWindowCount: number,
): TimelineScrollRefs {
  const bagRef = useRef<TimelineScrollRefs | null>(null);
  if (bagRef.current === null) {
    bagRef.current = {
      highlightTimerRef: { current: null },
      timelineRef: { current: null },
      timelineInnerRef: { current: null },
      historyGateRef: { current: null },
      restoredTopicIdRef: { current: null },
      isPinnedBottomRef: { current: true },
      pendingAnchorRef: { current: null },
      pendingPrependRef: { current: null },
      pendingJumpRef: { current: null },
      ignoreScrollUntilRef: { current: 0 },
      smoothToBottomUntilRef: { current: 0 },
      persistScrollTimerRef: { current: null },
      prevMessageCountRef: { current: 0 },
      prevTimelineInfoRef: { current: { topicId, len: 0 } },
      timelineItemsRef: { current: timelineItems },
      activeWindowCountRef: { current: activeWindowCount },
    };
  }
  bagRef.current.timelineItemsRef.current = timelineItems;
  bagRef.current.activeWindowCountRef.current = activeWindowCount;
  return bagRef.current;
}

function useTimelinePinActions({
  topicId,
  topicIdRef,
  refs,
  setShowJumpToBottom,
  setHasUnreadBelow,
}: {
  topicId: string;
  topicIdRef: MutableRefObject<string>;
  refs: TimelineScrollRefs;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
}) {
  const releaseBottomPin = useCallback(() => {
    refs.isPinnedBottomRef.current = false;
    refs.pendingAnchorRef.current = null;
  }, [refs]);

  const pinToBottomInstant = useCallback(() => {
    const el = refs.timelineRef.current;
    if (!el) return;
    refs.ignoreScrollUntilRef.current = performance.now() + 80;
    el.scrollTop = el.scrollHeight;
  }, [refs]);

  const pinBottomForSend = useCallback(() => {
    const tid = topicIdRef.current;
    refs.pendingAnchorRef.current = null;
    refs.isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    pinToBottomInstant();
    setTopicScrollSnapshot(
      tid,
      { atBottom: true, scrollTop: refs.timelineRef.current?.scrollHeight ?? 0 },
      true,
    );
  }, [pinToBottomInstant, topicIdRef, refs, setShowJumpToBottom, setHasUnreadBelow]);

  const handleJumpToBottom = useCallback(() => {
    const el = refs.timelineRef.current;
    if (!el) return;
    refs.pendingAnchorRef.current = null;
    refs.isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    refs.smoothToBottomUntilRef.current = performance.now() + 1500;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setTopicScrollSnapshot(topicId, { atBottom: true, scrollTop: el.scrollHeight }, true);
  }, [topicId, refs, setShowJumpToBottom, setHasUnreadBelow]);

  return { releaseBottomPin, pinToBottomInstant, pinBottomForSend, handleJumpToBottom };
}

function useTimelineJumpActions({
  topicIdRef,
  refs,
  hasMoreOnServerRef,
  onEnsureAllMessagesLoadedRef,
  setHighlightedMsgId,
  setWindowState,
}: {
  topicIdRef: MutableRefObject<string>;
  refs: TimelineScrollRefs;
  hasMoreOnServerRef: MutableRefObject<boolean>;
  onEnsureAllMessagesLoadedRef: MutableRefObject<(() => void) | undefined>;
  setHighlightedMsgId: Dispatch<SetStateAction<string | null>>;
  setWindowState: Dispatch<SetStateAction<{ topicId: string; count: number }>>;
}) {
  const executeDomJump = useCallback(
    (targetId: string, behavior: ScrollBehavior, block: ScrollLogicalPosition = "center") => {
      window.requestAnimationFrame(() => {
        const el = document.getElementById(`msg-${targetId}`);
        if (!el) return;
        const parentDetails = el.closest("details");
        if (parentDetails && !parentDetails.open) parentDetails.open = true;
        refs.pendingAnchorRef.current = null;
        refs.isPinnedBottomRef.current = false;
        el.scrollIntoView({ behavior, block });
        setHighlightedMsgId(null);
        window.requestAnimationFrame(() => setHighlightedMsgId(targetId));
        if (refs.highlightTimerRef.current !== null) {
          window.clearTimeout(refs.highlightTimerRef.current);
        }
        refs.highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedMsgId((curr) => (curr === targetId ? null : curr));
        }, 1600);
      });
    },
    [refs, setHighlightedMsgId],
  );

  const handleJumpToMessage = useCallback(
    (
      targetId: string,
      behavior: ScrollBehavior = "smooth",
      block: ScrollLogicalPosition = "center",
    ) => {
      const items = refs.timelineItemsRef.current;
      const idx = findTimelineItemIndex(items, targetId);
      if (idx < 0) {
        if (hasMoreOnServerRef.current && onEnsureAllMessagesLoadedRef.current) {
          refs.pendingJumpRef.current = { topicId: topicIdRef.current, targetId, behavior, block };
          onEnsureAllMessagesLoadedRef.current();
        }
        return;
      }
      const needed = computeExpandedWindowCount(items.length, refs.activeWindowCountRef.current, idx);
      if (needed !== null) {
        refs.pendingJumpRef.current = { topicId: topicIdRef.current, targetId, behavior, block };
        setWindowState({ topicId: topicIdRef.current, count: needed });
        return;
      }
      executeDomJump(targetId, behavior, block);
    },
    [executeDomJump, topicIdRef, refs, setWindowState, hasMoreOnServerRef, onEnsureAllMessagesLoadedRef],
  );

  return { executeDomJump, handleJumpToMessage };
}

function useTimelineScrollHandlers({
  topicId,
  topicIdRef,
  refs,
  hasMoreOnServerRef,
  loadingOlderMessagesRef,
  onLoadOlderMessagesRef,
  setShowJumpToBottom,
  setHasUnreadBelow,
  setWindowState,
}: {
  topicId: string;
  topicIdRef: MutableRefObject<string>;
  refs: TimelineScrollRefs;
  hasMoreOnServerRef: MutableRefObject<boolean>;
  loadingOlderMessagesRef: MutableRefObject<boolean>;
  onLoadOlderMessagesRef: MutableRefObject<(() => void) | undefined>;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowState: Dispatch<SetStateAction<{ topicId: string; count: number }>>;
}) {
  const handleLoadEarlier = useCallback(() => {
    const el = refs.timelineRef.current;
    if (!el || refs.pendingPrependRef.current) return;
    const total = refs.timelineItemsRef.current.length;
    const cur = refs.activeWindowCountRef.current;
    if (cur < total) {
      refs.pendingPrependRef.current = {
        topicId: topicIdRef.current,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
      setWindowState({
        topicId: topicIdRef.current,
        count: Math.min(total, cur + HISTORY_WINDOW_STEP),
      });
      return;
    }
    if (
      hasMoreOnServerRef.current &&
      !loadingOlderMessagesRef.current &&
      onLoadOlderMessagesRef.current
    ) {
      refs.pendingPrependRef.current = {
        topicId: topicIdRef.current,
        prevScrollHeight: el.scrollHeight,
        prevScrollTop: el.scrollTop,
      };
      setWindowState({
        topicId: topicIdRef.current,
        count: cur + HISTORY_WINDOW_STEP,
      });
      onLoadOlderMessagesRef.current();
    }
  }, [
    topicIdRef,
    refs,
    hasMoreOnServerRef,
    loadingOlderMessagesRef,
    onLoadOlderMessagesRef,
    setWindowState,
  ]);

  const handleUserScrollIntent = useCallback(() => {
    refs.pendingAnchorRef.current = null;
    refs.ignoreScrollUntilRef.current = 0;
    refs.smoothToBottomUntilRef.current = 0;
  }, [refs]);

  const handleTimelineScroll = useCallback(() => {
    const el = refs.timelineRef.current;
    if (!el || refs.restoredTopicIdRef.current !== topicId) return;
    const now = performance.now();
    if (now < refs.ignoreScrollUntilRef.current) return;

    const dist = distanceFromBottom(el);
    const nearBottom = dist <= BOTTOM_PIN_THRESHOLD;
    if (refs.smoothToBottomUntilRef.current > 0) {
      if (nearBottom || now >= refs.smoothToBottomUntilRef.current) {
        refs.smoothToBottomUntilRef.current = 0;
      } else {
        return;
      }
    }

    refs.isPinnedBottomRef.current = nearBottom;
    setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
    if (nearBottom) setHasUnreadBelow(false);

    const snap = captureTimelineSnapshot(el, refs.timelineInnerRef.current);
    setTopicScrollSnapshot(topicId, snap, false);
    if (refs.persistScrollTimerRef.current === null) {
      refs.persistScrollTimerRef.current = window.setTimeout(() => {
        refs.persistScrollTimerRef.current = null;
        flushTopicScrollSnapshots();
      }, 150);
    }
  }, [topicId, refs, setShowJumpToBottom, setHasUnreadBelow]);

  return { handleLoadEarlier, handleUserScrollIntent, handleTimelineScroll };
}

function useTimelineWindowEffects({
  topicId,
  messagesLoaded,
  timelineLength,
  visibleItemsLength,
  hiddenCount,
  hasMoreOnServer,
  refs,
  setWindowState,
  executeDomJump,
  handleLoadEarlier,
}: {
  topicId: string;
  messagesLoaded: boolean;
  timelineLength: number;
  visibleItemsLength: number;
  hiddenCount: number;
  hasMoreOnServer: boolean;
  refs: TimelineScrollRefs;
  setWindowState: Dispatch<SetStateAction<{ topicId: string; count: number }>>;
  executeDomJump: (targetId: string, behavior: ScrollBehavior, block?: ScrollLogicalPosition) => void;
  handleLoadEarlier: () => void;
}) {
  useLayoutEffect(() => {
    const prev = refs.prevTimelineInfoRef.current;
    if (prev.topicId !== topicId) {
      refs.prevTimelineInfoRef.current = { topicId, len: timelineLength };
      return;
    }
    if (messagesLoaded && prev.len > 0 && timelineLength > prev.len) {
      const delta = timelineLength - prev.len;
      if (refs.activeWindowCountRef.current < prev.len) {
        setWindowState((curr) => {
          const curCount = curr.topicId === topicId ? curr.count : HISTORY_WINDOW_INITIAL;
          return { topicId, count: curCount + delta };
        });
      }
    }
    if (messagesLoaded) {
      refs.prevTimelineInfoRef.current = { topicId, len: timelineLength };
    }
  }, [topicId, messagesLoaded, timelineLength, refs, setWindowState]);

  useLayoutEffect(() => {
    const prepend = refs.pendingPrependRef.current;
    if (!prepend || prepend.topicId !== topicId) return;
    refs.pendingPrependRef.current = null;
    const el = refs.timelineRef.current;
    if (!el) return;
    const delta = el.scrollHeight - prepend.prevScrollHeight;
    if (delta > 0) {
      refs.ignoreScrollUntilRef.current = performance.now() + 80;
      el.scrollTop = prepend.prevScrollTop + delta;
    }
  }, [topicId, visibleItemsLength, refs]);

  useEffect(() => {
    const pending = refs.pendingJumpRef.current;
    if (!pending || pending.topicId !== topicId) return;
    if (!document.getElementById(`msg-${pending.targetId}`)) {
      const items = refs.timelineItemsRef.current;
      const idx = findTimelineItemIndex(items, pending.targetId);
      const needed = computeExpandedWindowCount(items.length, refs.activeWindowCountRef.current, idx);
      if (needed !== null) {
        setWindowState({ topicId, count: needed });
      }
      return;
    }
    refs.pendingJumpRef.current = null;
    executeDomJump(pending.targetId, pending.behavior, pending.block);
  }, [topicId, timelineLength, visibleItemsLength, executeDomJump, refs, setWindowState]);

  useEffect(() => {
    const gate = refs.historyGateRef.current;
    const root = refs.timelineRef.current;
    if (
      !gate ||
      !root ||
      (hiddenCount <= 0 && !hasMoreOnServer) ||
      typeof IntersectionObserver === "undefined"
    ) {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (refs.restoredTopicIdRef.current !== topicId) return;
        handleLoadEarlier();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    io.observe(gate);
    return () => io.disconnect();
  }, [topicId, hiddenCount, hasMoreOnServer, handleLoadEarlier, refs]);
}

function useTimelinePersistAndResize(
  topicId: string,
  refs: TimelineScrollRefs,
  pinToBottomInstant: () => void,
) {
  useLayoutEffect(() => {
    return () => {
      if (refs.persistScrollTimerRef.current !== null) {
        window.clearTimeout(refs.persistScrollTimerRef.current);
        refs.persistScrollTimerRef.current = null;
      }
      flushTopicScrollSnapshots();
      refs.restoredTopicIdRef.current = null;
      refs.pendingAnchorRef.current = null;
      refs.pendingPrependRef.current = null;
      refs.pendingJumpRef.current = null;
      refs.smoothToBottomUntilRef.current = 0;
    };
  }, [topicId, refs]);

  useEffect(() => {
    const persistCurrent = () => {
      const el = refs.timelineRef.current;
      if (!el || refs.restoredTopicIdRef.current !== topicId) return;
      const snap = captureTimelineSnapshot(el, refs.timelineInnerRef.current);
      setTopicScrollSnapshot(topicId, snap, true);
    };
    const onVisChange = () => {
      if (document.visibilityState === "hidden") persistCurrent();
    };
    window.addEventListener("pagehide", persistCurrent);
    window.addEventListener("beforeunload", persistCurrent);
    document.addEventListener("visibilitychange", onVisChange);
    return () => {
      window.removeEventListener("pagehide", persistCurrent);
      window.removeEventListener("beforeunload", persistCurrent);
      document.removeEventListener("visibilitychange", onVisChange);
    };
  }, [topicId, refs]);

  useEffect(() => {
    const inner = refs.timelineInnerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = refs.timelineRef.current;
      if (!el || refs.restoredTopicIdRef.current !== topicId) return;
      if (refs.isPinnedBottomRef.current) {
        pinToBottomInstant();
        return;
      }
      const anchor = refs.pendingAnchorRef.current;
      if (anchor && anchor.topicId === topicId) {
        if (performance.now() <= anchor.until) {
          refs.ignoreScrollUntilRef.current = performance.now() + 80;
          applyTimelineAnchor(el, inner, anchor.anchorId, anchor.anchorOffset);
        } else {
          refs.pendingAnchorRef.current = null;
        }
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [topicId, pinToBottomInstant, refs]);
}

function useTimelineRestoreEffect({
  topicId,
  messagesLoaded,
  focusMessageId,
  orderedMessagesLength,
  timelineItems,
  visibleStartIndex,
  activeWindowCount,
  refs,
  pinToBottomInstant,
  setShowJumpToBottom,
  setHasUnreadBelow,
  setWindowState,
}: {
  topicId: string;
  messagesLoaded: boolean;
  focusMessageId?: string | null;
  orderedMessagesLength: number;
  timelineItems: TimelineItem[];
  visibleStartIndex: number;
  activeWindowCount: number;
  refs: TimelineScrollRefs;
  pinToBottomInstant: () => void;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowState: Dispatch<SetStateAction<{ topicId: string; count: number }>>;
}) {
  useLayoutEffect(() => {
    if (!messagesLoaded || refs.restoredTopicIdRef.current === topicId) return;
    const el = refs.timelineRef.current;
    if (!el) return;
    const saved = getTopicScrollSnapshot(topicId);
    const neededAnchorId =
      focusMessageId ?? (saved && !saved.atBottom ? saved.anchorId : undefined);
    if (neededAnchorId) {
      const idx = findTimelineItemIndex(timelineItems, neededAnchorId);
      const needed = computeExpandedWindowCount(timelineItems.length, activeWindowCount, idx);
      if (needed !== null) {
        setWindowState({ topicId, count: needed });
        return;
      }
    }
    refs.restoredTopicIdRef.current = topicId;
    refs.prevMessageCountRef.current = orderedMessagesLength;
    if (focusMessageId) {
      refs.isPinnedBottomRef.current = false;
      refs.pendingAnchorRef.current = null;
      return;
    }
    applyRestoredScrollSnapshot({
      el,
      inner: refs.timelineInnerRef.current,
      topicId,
      saved,
      refs,
      pinToBottomInstant,
      setShowJumpToBottom,
      setHasUnreadBelow,
    });
  }, [
    topicId,
    messagesLoaded,
    focusMessageId,
    orderedMessagesLength,
    timelineItems,
    visibleStartIndex,
    activeWindowCount,
    pinToBottomInstant,
    refs,
    setShowJumpToBottom,
    setHasUnreadBelow,
    setWindowState,
  ]);
}

function useTimelineFocusAndFollow({
  topicId,
  messagesLoaded,
  hasMoreOnServer,
  onEnsureAllMessagesLoaded,
  focusMessageId,
  onFocusMessageHandled,
  orderedMessages,
  timelineItems,
  redirects,
  activeWindowCount,
  refs,
  pinToBottomInstant,
  handleJumpToMessage,
  setHasUnreadBelow,
  setWindowState,
}: {
  topicId: string;
  messagesLoaded: boolean;
  hasMoreOnServer: boolean;
  onEnsureAllMessagesLoaded?: () => void;
  focusMessageId?: string | null;
  onFocusMessageHandled?: () => void;
  orderedMessages: Message[];
  timelineItems: TimelineItem[];
  redirects: Map<string, string>;
  activeWindowCount: number;
  refs: TimelineScrollRefs;
  pinToBottomInstant: () => void;
  handleJumpToMessage: (targetId: string, behavior?: ScrollBehavior) => void;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
  setWindowState: Dispatch<SetStateAction<{ topicId: string; count: number }>>;
}) {
  const lastOrderedMessage = orderedMessages[orderedMessages.length - 1];
  const prevTailRef = useRef<{ topicId: string; id: string | null }>({
    topicId,
    id: lastOrderedMessage?.id ?? null,
  });

  useEffect(() => {
    if (!focusMessageId || !messagesLoaded) return;
    if (!orderedMessages.some((m) => m.id === focusMessageId)) {
      if (hasMoreOnServer && onEnsureAllMessagesLoaded) {
        onEnsureAllMessagesLoaded();
      }
      return;
    }
    const { target, expandTo } = focusWindow(
      timelineItems,
      activeWindowCount,
      focusMessageId,
      redirects,
    );
    if (expandTo !== null) {
      setWindowState({ topicId, count: expandTo });
      return;
    }
    const raf = window.requestAnimationFrame(() => {
      handleJumpToMessage(target, "auto");
      onFocusMessageHandled?.();
    });
    return () => window.cancelAnimationFrame(raf);
  }, [
    focusMessageId,
    messagesLoaded,
    hasMoreOnServer,
    onEnsureAllMessagesLoaded,
    orderedMessages,
    redirects,
    handleJumpToMessage,
    onFocusMessageHandled,
    timelineItems,
    activeWindowCount,
    topicId,
    setWindowState,
  ]);

  useEffect(() => {
    const tailId = lastOrderedMessage?.id ?? null;
    if (!messagesLoaded || refs.restoredTopicIdRef.current !== topicId) {
      prevTailRef.current = { topicId, id: tailId };
      return;
    }
    const prevTail = prevTailRef.current;
    const appendedAtTail = prevTail.topicId === topicId && tailId !== null && tailId !== prevTail.id;
    if (orderedMessages.length > refs.prevMessageCountRef.current && appendedAtTail) {
      if (refs.isPinnedBottomRef.current) {
        pinToBottomInstant();
      } else if (lastOrderedMessage && lastOrderedMessage.channel !== "dm") {
        setHasUnreadBelow(true);
      }
    }
    refs.prevMessageCountRef.current = orderedMessages.length;
    prevTailRef.current = { topicId, id: tailId };
  }, [
    orderedMessages.length,
    lastOrderedMessage?.id,
    lastOrderedMessage?.channel,
    topicId,
    messagesLoaded,
    pinToBottomInstant,
    refs,
    setHasUnreadBelow,
  ]);
}

function useTimelineVisibleWindow(
  topicId: string,
  topicExternalKey: string | undefined,
  messages: Message[],
  windowState: { topicId: string; count: number },
) {
  const orderedMessages = useMemo(() => sortTimelineMessages(messages), [messages]);
  const { items: timelineItems, redirects } = useMemo(
    () => groupTimelineItems(orderedMessages, topicExternalKey),
    [orderedMessages, topicExternalKey],
  );
  const activeWindowCount =
    windowState.topicId === topicId ? windowState.count : HISTORY_WINDOW_INITIAL;
  const { startIndex: visibleStartIndex, hiddenCount } = computeWindowBounds(
    timelineItems.length,
    activeWindowCount,
  );
  const visibleItems = useMemo(
    () => (hiddenCount > 0 ? timelineItems.slice(visibleStartIndex) : timelineItems),
    [timelineItems, hiddenCount, visibleStartIndex],
  );
  return { orderedMessages, timelineItems, redirects, activeWindowCount, visibleStartIndex, hiddenCount, visibleItems };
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
  onFocusMessageHandled?: () => void;
}) {
  const [highlightedMsgId, setHighlightedMsgId] = useState<string | null>(null);
  const [showJumpToBottom, setShowJumpToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [windowState, setWindowState] = useState<{ topicId: string; count: number }>({
    topicId,
    count: HISTORY_WINDOW_INITIAL,
  });

  const hasMoreOnServerRef = useRef(hasMoreOnServer);
  hasMoreOnServerRef.current = hasMoreOnServer;
  const loadingOlderMessagesRef = useRef(loadingOlderMessages);
  loadingOlderMessagesRef.current = loadingOlderMessages;
  const onLoadOlderMessagesRef = useRef(onLoadOlderMessages);
  onLoadOlderMessagesRef.current = onLoadOlderMessages;
  const onEnsureAllMessagesLoadedRef = useRef(onEnsureAllMessagesLoaded);
  onEnsureAllMessagesLoadedRef.current = onEnsureAllMessagesLoaded;

  const win = useTimelineVisibleWindow(topicId, topicExternalKey, messages, windowState);
  const refs = useTimelineScrollRefs(topicId, win.timelineItems, win.activeWindowCount);

  useEffect(() => {
    return () => {
      if (refs.highlightTimerRef.current !== null) window.clearTimeout(refs.highlightTimerRef.current);
      if (refs.persistScrollTimerRef.current !== null) {
        window.clearTimeout(refs.persistScrollTimerRef.current);
      }
    };
  }, [refs]);

  useEffect(() => {
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
  }, [topicId]);

  const pin = useTimelinePinActions({ topicId, topicIdRef, refs, setShowJumpToBottom, setHasUnreadBelow });
  const jump = useTimelineJumpActions({
    topicIdRef, refs, hasMoreOnServerRef, onEnsureAllMessagesLoadedRef, setHighlightedMsgId, setWindowState,
  });
  const handlers = useTimelineScrollHandlers({
    topicId, topicIdRef, refs, hasMoreOnServerRef, loadingOlderMessagesRef, onLoadOlderMessagesRef,
    setShowJumpToBottom, setHasUnreadBelow, setWindowState,
  });

  useTimelineWindowEffects({
    topicId, messagesLoaded, timelineLength: win.timelineItems.length,
    visibleItemsLength: win.visibleItems.length, hiddenCount: win.hiddenCount,
    hasMoreOnServer, refs, setWindowState, executeDomJump: jump.executeDomJump,
    handleLoadEarlier: handlers.handleLoadEarlier,
  });
  useTimelinePersistAndResize(topicId, refs, pin.pinToBottomInstant);
  useTimelineRestoreEffect({
    topicId, messagesLoaded, focusMessageId, orderedMessagesLength: win.orderedMessages.length,
    timelineItems: win.timelineItems, visibleStartIndex: win.visibleStartIndex,
    activeWindowCount: win.activeWindowCount, refs, pinToBottomInstant: pin.pinToBottomInstant,
    setShowJumpToBottom, setHasUnreadBelow, setWindowState,
  });
  useTimelineFocusAndFollow({
    topicId, messagesLoaded, hasMoreOnServer, onEnsureAllMessagesLoaded,
    focusMessageId, onFocusMessageHandled,
    orderedMessages: win.orderedMessages, timelineItems: win.timelineItems, redirects: win.redirects,
    activeWindowCount: win.activeWindowCount, refs, pinToBottomInstant: pin.pinToBottomInstant,
    handleJumpToMessage: jump.handleJumpToMessage, setHasUnreadBelow, setWindowState,
  });

  return {
    timelineRef: refs.timelineRef, timelineInnerRef: refs.timelineInnerRef, historyGateRef: refs.historyGateRef,
    orderedMessages: win.orderedMessages, timelineItems: win.timelineItems, redirects: win.redirects,
    visibleItems: win.visibleItems, visibleStartIndex: win.visibleStartIndex, hiddenCount: win.hiddenCount,
    highlightedMsgId, showJumpToBottom, hasUnreadBelow,
    releaseBottomPin: pin.releaseBottomPin, pinBottomForSend: pin.pinBottomForSend,
    handleJumpToMessage: jump.handleJumpToMessage, handleLoadEarlier: handlers.handleLoadEarlier,
    handleJumpToBottom: pin.handleJumpToBottom, handleUserScrollIntent: handlers.handleUserScrollIntent,
    handleTimelineScroll: handlers.handleTimelineScroll,
  };
}
