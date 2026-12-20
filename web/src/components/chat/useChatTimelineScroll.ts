import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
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
  type TopicScrollSnapshot,
} from "../../lib/scrollMemory";
import { sortTimelineMessages } from "../../lib/topicStream";
import { collectTimelineWorkRefs } from "../../lib/works";
import type { TimelineItem } from "../ChatTimelineRow";

const BOTTOM_PIN_THRESHOLD = 48;
const JUMP_BTN_THRESHOLD = 160;
const ANCHOR_SETTLE_MS = 800;

export function groupTimelineItems(messages: Message[]) {
  const items: TimelineItem[] = [];
  const { byMessage, redirects } = collectTimelineWorkRefs(messages);
  for (const m of messages) {
    if (m.channel === "dm") {
      const prev = items[items.length - 1];
      if (prev && prev.kind === "dm_group") {
        prev.messages.push(m);
      } else {
        items.push({ kind: "dm_group", id: `dm-${m.id}`, messages: [m] });
      }
    } else if (!redirects.has(m.id)) {
      items.push({ kind: "message", message: m, workRefs: byMessage.get(m.id) });
    }
  }
  return { items, redirects };
}

function distanceFromBottom(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

function captureTimelineSnapshot(
  el: HTMLElement,
  inner: HTMLElement | null,
): Omit<TopicScrollSnapshot, "updatedAt"> {
  const atBottom = distanceFromBottom(el) <= BOTTOM_PIN_THRESHOLD;
  const scrollTop = Math.max(0, Math.round(el.scrollTop));
  if (atBottom) {
    return { atBottom: true, scrollTop };
  }
  let anchorId: string | undefined;
  let anchorOffset: number | undefined;
  if (inner) {
    const containerTop = el.getBoundingClientRect().top;
    for (let i = 0; i < inner.children.length; i += 1) {
      const child = inner.children[i] as HTMLElement;
      const id = child.dataset.scrollAnchor;
      if (!id) continue;
      const rect = child.getBoundingClientRect();
      if (rect.bottom > containerTop + 4) {
        anchorId = id;
        anchorOffset = Math.round(rect.top - containerTop);
        break;
      }
    }
  }
  return { atBottom: false, scrollTop, anchorId, anchorOffset };
}

function applyTimelineAnchor(
  el: HTMLElement,
  inner: HTMLElement | null,
  anchorId: string,
  anchorOffset: number,
): boolean {
  if (!inner) return false;
  let target: HTMLElement | null = null;
  for (let i = 0; i < inner.children.length; i += 1) {
    const child = inner.children[i] as HTMLElement;
    if (child.dataset.scrollAnchor === anchorId) {
      target = child;
      break;
    }
  }
  if (!target) return false;
  const containerTop = el.getBoundingClientRect().top;
  const delta = target.getBoundingClientRect().top - containerTop - anchorOffset;
  if (Math.abs(delta) >= 1) {
    el.scrollTop = Math.max(0, el.scrollTop + delta);
  }
  return true;
}

export function useChatTimelineScroll({
  topicId,
  topicIdRef,
  messages,
  messagesLoaded,
  focusMessageId,
  onFocusMessageHandled,
}: {
  topicId: string;
  topicIdRef: MutableRefObject<string>;
  messages: Message[];
  messagesLoaded: boolean;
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

  const highlightTimerRef = useRef<number | null>(null);
  const timelineRef = useRef<HTMLDivElement>(null);
  const timelineInnerRef = useRef<HTMLDivElement>(null);
  const historyGateRef = useRef<HTMLDivElement>(null);
  const restoredTopicIdRef = useRef<string | null>(null);
  const isPinnedBottomRef = useRef(true);
  const pendingAnchorRef = useRef<{
    topicId: string;
    anchorId: string;
    anchorOffset: number;
    until: number;
  } | null>(null);
  const pendingPrependRef = useRef<{
    topicId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const pendingJumpRef = useRef<{
    topicId: string;
    targetId: string;
    behavior: ScrollBehavior;
  } | null>(null);
  const ignoreScrollUntilRef = useRef(0);
  const smoothToBottomUntilRef = useRef(0);
  const persistScrollTimerRef = useRef<number | null>(null);
  const prevMessageCountRef = useRef(0);
  const prevTimelineInfoRef = useRef<{ topicId: string; len: number }>({
    topicId,
    len: 0,
  });

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      if (persistScrollTimerRef.current !== null) window.clearTimeout(persistScrollTimerRef.current);
    };
  }, []);

  useEffect(() => {
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
  }, [topicId]);

  const orderedMessages = useMemo(() => sortTimelineMessages(messages), [messages]);
  const lastOrderedMessage = orderedMessages[orderedMessages.length - 1];
  const { items: timelineItems, redirects } = useMemo(
    () => groupTimelineItems(orderedMessages),
    [orderedMessages],
  );
  const timelineItemsRef = useRef(timelineItems);
  timelineItemsRef.current = timelineItems;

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
  const activeWindowCountRef = useRef(activeWindowCount);
  activeWindowCountRef.current = activeWindowCount;

  const releaseBottomPin = useCallback(() => {
    isPinnedBottomRef.current = false;
    pendingAnchorRef.current = null;
  }, []);

  const pinToBottomInstant = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    ignoreScrollUntilRef.current = performance.now() + 80;
    el.scrollTop = el.scrollHeight;
  }, []);

  const pinBottomForSend = useCallback(() => {
    const tid = topicIdRef.current;
    pendingAnchorRef.current = null;
    isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    pinToBottomInstant();
    setTopicScrollSnapshot(
      tid,
      { atBottom: true, scrollTop: timelineRef.current?.scrollHeight ?? 0 },
      true,
    );
  }, [pinToBottomInstant, topicIdRef]);

  const executeDomJump = useCallback((targetId: string, behavior: ScrollBehavior) => {
    window.requestAnimationFrame(() => {
      const el = document.getElementById(`msg-${targetId}`);
      if (!el) return;
      const parentDetails = el.closest("details");
      if (parentDetails && !parentDetails.open) {
        parentDetails.open = true;
      }
      pendingAnchorRef.current = null;
      isPinnedBottomRef.current = false;
      el.scrollIntoView({ behavior, block: "center" });
      setHighlightedMsgId(null);
      window.requestAnimationFrame(() => {
        setHighlightedMsgId(targetId);
      });
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedMsgId((curr) => (curr === targetId ? null : curr));
      }, 1600);
    });
  }, []);

  const handleJumpToMessage = useCallback(
    (targetId: string, behavior: ScrollBehavior = "smooth") => {
      const items = timelineItemsRef.current;
      const idx = findTimelineItemIndex(items, targetId);
      const needed = computeExpandedWindowCount(items.length, activeWindowCountRef.current, idx);
      if (needed !== null) {
        pendingJumpRef.current = { topicId: topicIdRef.current, targetId, behavior };
        setWindowState({ topicId: topicIdRef.current, count: needed });
        return;
      }
      executeDomJump(targetId, behavior);
    },
    [executeDomJump, topicIdRef],
  );

  const handleLoadEarlier = useCallback(() => {
    const el = timelineRef.current;
    if (!el || pendingPrependRef.current) return;
    const total = timelineItemsRef.current.length;
    const cur = activeWindowCountRef.current;
    if (cur >= total) return;
    pendingPrependRef.current = {
      topicId: topicIdRef.current,
      prevScrollHeight: el.scrollHeight,
      prevScrollTop: el.scrollTop,
    };
    setWindowState({
      topicId: topicIdRef.current,
      count: Math.min(total, cur + HISTORY_WINDOW_STEP),
    });
  }, [topicIdRef]);

  const handleJumpToBottom = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    pendingAnchorRef.current = null;
    isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    smoothToBottomUntilRef.current = performance.now() + 1500;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    setTopicScrollSnapshot(topicId, { atBottom: true, scrollTop: el.scrollHeight }, true);
  }, [topicId]);

  const handleUserScrollIntent = useCallback(() => {
    pendingAnchorRef.current = null;
    ignoreScrollUntilRef.current = 0;
    smoothToBottomUntilRef.current = 0;
  }, []);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current;
    if (!el) return;
    if (restoredTopicIdRef.current !== topicId) return;
    const now = performance.now();
    if (now < ignoreScrollUntilRef.current) return;

    const dist = distanceFromBottom(el);
    const nearBottom = dist <= BOTTOM_PIN_THRESHOLD;
    if (smoothToBottomUntilRef.current > 0) {
      if (nearBottom || now >= smoothToBottomUntilRef.current) {
        smoothToBottomUntilRef.current = 0;
      } else {
        return;
      }
    }

    isPinnedBottomRef.current = nearBottom;
    setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
    if (nearBottom) {
      setHasUnreadBelow(false);
    }

    const snap = captureTimelineSnapshot(el, timelineInnerRef.current);
    setTopicScrollSnapshot(topicId, snap, false);
    if (persistScrollTimerRef.current === null) {
      persistScrollTimerRef.current = window.setTimeout(() => {
        persistScrollTimerRef.current = null;
        flushTopicScrollSnapshots();
      }, 150);
    }
  }, [topicId]);

  useLayoutEffect(() => {
    const prev = prevTimelineInfoRef.current;
    if (prev.topicId !== topicId) {
      prevTimelineInfoRef.current = { topicId, len: timelineItems.length };
      return;
    }
    if (messagesLoaded && prev.len > 0 && timelineItems.length > prev.len) {
      const delta = timelineItems.length - prev.len;
      if (activeWindowCountRef.current < prev.len) {
        setWindowState((curr) => {
          const curCount = curr.topicId === topicId ? curr.count : HISTORY_WINDOW_INITIAL;
          return { topicId, count: curCount + delta };
        });
      }
    }
    if (messagesLoaded) {
      prevTimelineInfoRef.current = { topicId, len: timelineItems.length };
    }
  }, [topicId, messagesLoaded, timelineItems.length]);

  useLayoutEffect(() => {
    const prepend = pendingPrependRef.current;
    if (!prepend || prepend.topicId !== topicId) return;
    pendingPrependRef.current = null;
    const el = timelineRef.current;
    if (!el) return;
    const delta = el.scrollHeight - prepend.prevScrollHeight;
    if (delta > 0) {
      ignoreScrollUntilRef.current = performance.now() + 80;
      el.scrollTop = prepend.prevScrollTop + delta;
    }
  }, [topicId, visibleItems.length]);

  useEffect(() => {
    const pending = pendingJumpRef.current;
    if (!pending || pending.topicId !== topicId) return;
    if (!document.getElementById(`msg-${pending.targetId}`)) return;
    pendingJumpRef.current = null;
    executeDomJump(pending.targetId, pending.behavior);
  }, [topicId, visibleItems.length, executeDomJump]);

  useEffect(() => {
    const gate = historyGateRef.current;
    const root = timelineRef.current;
    if (!gate || !root || hiddenCount <= 0 || typeof IntersectionObserver === "undefined") {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries[0]?.isIntersecting) return;
        if (restoredTopicIdRef.current !== topicId) return;
        handleLoadEarlier();
      },
      { root, rootMargin: "240px 0px 0px 0px" },
    );
    io.observe(gate);
    return () => io.disconnect();
  }, [topicId, hiddenCount, handleLoadEarlier]);

  useLayoutEffect(() => {
    return () => {
      if (persistScrollTimerRef.current !== null) {
        window.clearTimeout(persistScrollTimerRef.current);
        persistScrollTimerRef.current = null;
      }
      flushTopicScrollSnapshots();
      restoredTopicIdRef.current = null;
      pendingAnchorRef.current = null;
      pendingPrependRef.current = null;
      pendingJumpRef.current = null;
      smoothToBottomUntilRef.current = 0;
    };
  }, [topicId]);

  useEffect(() => {
    const persistCurrent = () => {
      const el = timelineRef.current;
      if (!el || restoredTopicIdRef.current !== topicId) return;
      const snap = captureTimelineSnapshot(el, timelineInnerRef.current);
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
  }, [topicId]);

  useLayoutEffect(() => {
    if (!messagesLoaded) return;
    if (restoredTopicIdRef.current === topicId) return;
    const el = timelineRef.current;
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

    restoredTopicIdRef.current = topicId;
    prevMessageCountRef.current = orderedMessages.length;

    if (focusMessageId) {
      isPinnedBottomRef.current = false;
      pendingAnchorRef.current = null;
      return;
    }

    if (!saved || saved.atBottom) {
      isPinnedBottomRef.current = true;
      pendingAnchorRef.current = null;
      pinToBottomInstant();
      setShowJumpToBottom(false);
      setHasUnreadBelow(false);
      return;
    }

    isPinnedBottomRef.current = false;
    ignoreScrollUntilRef.current = performance.now() + 100;
    let anchored = false;
    if (saved.anchorId !== undefined && saved.anchorOffset !== undefined) {
      anchored = applyTimelineAnchor(el, timelineInnerRef.current, saved.anchorId, saved.anchorOffset);
      if (anchored) {
        pendingAnchorRef.current = {
          topicId,
          anchorId: saved.anchorId,
          anchorOffset: saved.anchorOffset,
          until: performance.now() + ANCHOR_SETTLE_MS,
        };
      }
    }
    if (!anchored) {
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.min(saved.scrollTop, maxTop);
      pendingAnchorRef.current = null;
    }

    const dist = distanceFromBottom(el);
    if (dist <= BOTTOM_PIN_THRESHOLD) {
      isPinnedBottomRef.current = true;
      setShowJumpToBottom(false);
    } else {
      setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
    }
    setHasUnreadBelow(false);
  }, [
    topicId,
    messagesLoaded,
    focusMessageId,
    orderedMessages.length,
    timelineItems,
    visibleStartIndex,
    activeWindowCount,
    pinToBottomInstant,
  ]);

  useEffect(() => {
    const inner = timelineInnerRef.current;
    if (!inner || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const el = timelineRef.current;
      if (!el || restoredTopicIdRef.current !== topicId) return;

      if (isPinnedBottomRef.current) {
        pinToBottomInstant();
        return;
      }

      const anchor = pendingAnchorRef.current;
      if (anchor && anchor.topicId === topicId) {
        if (performance.now() <= anchor.until) {
          ignoreScrollUntilRef.current = performance.now() + 80;
          applyTimelineAnchor(el, inner, anchor.anchorId, anchor.anchorOffset);
        } else {
          pendingAnchorRef.current = null;
        }
      }
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [topicId, pinToBottomInstant]);

  useEffect(() => {
    if (!focusMessageId || !messagesLoaded) return;
    if (!orderedMessages.some((m) => m.id === focusMessageId)) return;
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
    orderedMessages,
    redirects,
    handleJumpToMessage,
    onFocusMessageHandled,
    timelineItems,
    activeWindowCount,
    topicId,
  ]);

  useEffect(() => {
    if (!messagesLoaded || restoredTopicIdRef.current !== topicId) return;
    if (orderedMessages.length > prevMessageCountRef.current) {
      if (isPinnedBottomRef.current) {
        pinToBottomInstant();
      } else if (lastOrderedMessage && lastOrderedMessage.channel !== "dm") {
        setHasUnreadBelow(true);
      }
    }
    prevMessageCountRef.current = orderedMessages.length;
  }, [
    orderedMessages.length,
    lastOrderedMessage?.id,
    lastOrderedMessage?.channel,
    topicId,
    messagesLoaded,
    pinToBottomInstant,
  ]);

  return {
    timelineRef,
    timelineInnerRef,
    historyGateRef,
    orderedMessages,
    timelineItems,
    redirects,
    visibleItems,
    visibleStartIndex,
    hiddenCount,
    highlightedMsgId,
    showJumpToBottom,
    hasUnreadBelow,
    releaseBottomPin,
    pinBottomForSend,
    handleJumpToMessage,
    handleLoadEarlier,
    handleJumpToBottom,
    handleUserScrollIntent,
    handleTimelineScroll,
  };
}
