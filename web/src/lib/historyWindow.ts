export const HISTORY_WINDOW_INITIAL = 40;
export const HISTORY_WINDOW_STEP = 40;
export const HISTORY_WINDOW_CONTEXT = 10;

export interface WindowableItem {
  kind: "message" | "dm_group";
  id?: string;
  message?: { id: string };
  messages?: readonly { id: string }[];
}

export function findTimelineItemIndex(
  items: readonly WindowableItem[],
  targetId: string,
): number {
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.kind === "message") {
      if (item.message?.id === targetId) return i;
    } else if (
      item.id === targetId ||
      Boolean(item.messages?.some((dm) => dm.id === targetId))
    ) {
      return i;
    }
  }
  return -1;
}

export function computeWindowBounds(
  totalCount: number,
  windowCount: number,
): { startIndex: number; hiddenCount: number } {
  const safeTotal = Math.max(0, totalCount);
  const safeWindow = Math.max(0, windowCount);
  const startIndex = Math.max(0, safeTotal - safeWindow);
  return { startIndex, hiddenCount: startIndex };
}

export function computeExpandedWindowCount(
  totalCount: number,
  currentWindowCount: number,
  targetIndex: number,
): number | null {
  if (targetIndex < 0 || targetIndex >= totalCount) return null;
  const { startIndex } = computeWindowBounds(totalCount, currentWindowCount);
  if (targetIndex >= startIndex) return null;
  return totalCount - Math.max(0, targetIndex - HISTORY_WINDOW_CONTEXT);
}

export function focusWindow(
  items: readonly WindowableItem[], count: number, id: string, redirects: ReadonlyMap<string, string>,
) {
  const target = redirects.get(id) ?? id;
  const index = findTimelineItemIndex(items, target);
  return { target, expandTo: computeExpandedWindowCount(items.length, count, index) };
}
