import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { Message } from "../../lib/api.ts";
import { isFlatFriendTopicMessage } from "../../lib/friendPrivacy.ts";
import type { TopicScrollSnapshot } from "../../lib/scrollMemory.ts";
import { collectTimelineWorkRefs } from "../../lib/works.ts";
import type { TimelineItem } from "../ChatTimelineRow.tsx";

export const BOTTOM_PIN_THRESHOLD = 48;
export const JUMP_BTN_THRESHOLD = 160;
export const ANCHOR_SETTLE_MS = 800;

export interface TimelineScrollRefs {
  highlightTimerRef: MutableRefObject<number | null>;
  timelineRef: MutableRefObject<HTMLDivElement | null>;
  timelineInnerRef: MutableRefObject<HTMLDivElement | null>;
  historyGateRef: MutableRefObject<HTMLDivElement | null>;
  restoredTopicIdRef: MutableRefObject<string | null>;
  isPinnedBottomRef: MutableRefObject<boolean>;
  pendingAnchorRef: MutableRefObject<{
    topicId: string;
    anchorId: string;
    anchorOffset: number;
    until: number;
  } | null>;
  pendingPrependRef: MutableRefObject<{
    topicId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>;
  pendingJumpRef: MutableRefObject<{
    topicId: string;
    targetId: string;
    behavior: ScrollBehavior;
    block: ScrollLogicalPosition;
  } | null>;
  ignoreScrollUntilRef: MutableRefObject<number>;
  smoothToBottomUntilRef: MutableRefObject<number>;
  persistScrollTimerRef: MutableRefObject<number | null>;
  prevMessageCountRef: MutableRefObject<number>;
  prevTimelineInfoRef: MutableRefObject<{ topicId: string; len: number }>;
  timelineItemsRef: MutableRefObject<TimelineItem[]>;
  activeWindowCountRef: MutableRefObject<number>;
}

export function groupTimelineItems(messages: Message[], topicExternalKey?: string) {
  const items: TimelineItem[] = [];
  const { byMessage, redirects } = collectTimelineWorkRefs(messages);
  for (const m of messages) {
    if (isFlatFriendTopicMessage(m, topicExternalKey)) {
      items.push({ kind: "message", message: m, workRefs: byMessage.get(m.id) });
    } else if (m.channel === "dm") {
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

export function distanceFromBottom(el: HTMLElement): number {
  return Math.max(0, el.scrollHeight - el.scrollTop - el.clientHeight);
}

export function captureTimelineSnapshot(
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
  if (inner && inner.children.length > 0) {
    const containerTop = el.getBoundingClientRect().top;
    const threshold = containerTop + 4;
    const children = inner.children;
    let lo = 0;
    let hi = children.length;
    let matchedIdx = -1;
    let matchedTop = 0;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const rect = (children[mid] as HTMLElement).getBoundingClientRect();
      if (rect.bottom > threshold) {
        matchedIdx = mid;
        matchedTop = rect.top;
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    for (let i = lo; i < children.length; i += 1) {
      const child = children[i] as HTMLElement;
      const id = child.dataset.scrollAnchor;
      if (!id) continue;
      if (i === matchedIdx) {
        anchorId = id;
        anchorOffset = Math.round(matchedTop - containerTop);
        break;
      }
      const rect = child.getBoundingClientRect();
      if (rect.bottom > threshold) {
        anchorId = id;
        anchorOffset = Math.round(rect.top - containerTop);
        break;
      }
    }
  }
  return { atBottom: false, scrollTop, anchorId, anchorOffset };
}

export function applyTimelineAnchor(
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

export function applyRestoredScrollSnapshot({
  el,
  inner,
  topicId,
  saved,
  refs,
  pinToBottomInstant,
  setShowJumpToBottom,
  setHasUnreadBelow,
}: {
  el: HTMLElement;
  inner: HTMLElement | null;
  topicId: string;
  saved: TopicScrollSnapshot | null | undefined;
  refs: TimelineScrollRefs;
  pinToBottomInstant: () => void;
  setShowJumpToBottom: Dispatch<SetStateAction<boolean>>;
  setHasUnreadBelow: Dispatch<SetStateAction<boolean>>;
}) {
  if (!saved || saved.atBottom) {
    refs.isPinnedBottomRef.current = true;
    refs.pendingAnchorRef.current = null;
    pinToBottomInstant();
    setShowJumpToBottom(false);
    setHasUnreadBelow(false);
    return;
  }

  refs.isPinnedBottomRef.current = false;
  refs.ignoreScrollUntilRef.current = performance.now() + 100;
  let anchored = false;
  if (saved.anchorId !== undefined && saved.anchorOffset !== undefined) {
    anchored = applyTimelineAnchor(el, inner, saved.anchorId, saved.anchorOffset);
    if (anchored) {
      refs.pendingAnchorRef.current = {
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
    refs.pendingAnchorRef.current = null;
  }

  const dist = distanceFromBottom(el);
  if (dist <= BOTTOM_PIN_THRESHOLD) {
    refs.isPinnedBottomRef.current = true;
    setShowJumpToBottom(false);
  } else {
    setShowJumpToBottom(dist > JUMP_BTN_THRESHOLD);
  }
  setHasUnreadBelow(false);
}
