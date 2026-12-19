import type { Approval, Topic } from "./api";
import { tr } from "./i18n.ts";

export interface InboxPendingEntry {
  key: string;
  kind: "action" | "decision" | "ping" | "error";
  topicId: string;
  topicTitle: string;
  focusMessageId?: string;
  agentId?: string;
  title: string;
  badgeLabel: string;
  timestamp: string;
  approval?: Approval;
  topic?: Topic;
}

/**
 * Merges pending structured approvals with non-archived `needs_reply` / `error` topics.
 * Topics that already have a pending approval are not duplicated as generic `ping` rows,
 * while explicit `error` topics always remain surfaced.
 */
export function buildInboxPendingEntries(
  pendingApprovals: Approval[],
  topics: Topic[],
): InboxPendingEntry[] {
  const entries: InboxPendingEntry[] = [];
  const topicsWithPendingApprovals = new Set<string>();

  for (const a of pendingApprovals) {
    if (a.status !== "pending") continue;
    topicsWithPendingApprovals.add(a.topicId);
    entries.push({
      key: `apr:${a.id}`,
      kind: a.kind === "decision" ? "decision" : "action",
      topicId: a.topicId,
      topicTitle: a.topicTitle || tr("未命名话题", "Untitled topic"),
      focusMessageId: a.cardMessageId || a.sourceMessageId || undefined,
      agentId: a.agentId || undefined,
      title: a.title,
      badgeLabel:
        a.actionLabel ||
        (a.kind === "decision" ? tr("方案拍板", "Decision") : tr("系统审批", "Approval")),
      timestamp: a.createdAt,
      approval: a,
    });
  }

  for (const tp of topics) {
    if (tp.archived) continue;
    if (tp.status === "error") {
      entries.push({
        key: `err:${tp.id}`,
        kind: "error",
        topicId: tp.id,
        topicTitle: tp.title || tr("未命名话题", "Untitled topic"),
        agentId: tp.leadAgentId || undefined,
        title:
          tp.statusNote || tp.needsReplyNote || tr("话题运行异常，需要处理", "Topic error needs attention"),
        badgeLabel: tr("出错", "Error"),
        timestamp: tp.updatedAt,
        topic: tp,
      });
    } else if (tp.status === "needs_reply" && !topicsWithPendingApprovals.has(tp.id)) {
      entries.push({
        key: `ping:${tp.id}`,
        kind: "ping",
        topicId: tp.id,
        topicTitle: tp.title || tr("未命名话题", "Untitled topic"),
        agentId: tp.leadAgentId || undefined,
        title: tp.needsReplyNote || tp.statusNote || tr("需要你回复", "Needs your reply"),
        badgeLabel: tr("@ 我", "@ Me"),
        timestamp: tp.updatedAt,
        topic: tp,
      });
    }
  }

  entries.sort((a, b) => Date.parse(b.timestamp || "") - Date.parse(a.timestamp || ""));
  return entries;
}

export interface UnreadBadgeOptions {
  /**
   * Currently visible & focused chat topic ID; plain unread messages on this
   * topic are excluded while the user is actively viewing it (preventing brief
   * badge flicker before `markTopicRead` completes), while explicit inbox
   * pending items on that topic still count.
   */
  activeViewedTopicId?: string | null;
}

/**
 * Counts distinct attention-worthy topics for Dock / taskbar / menu-bar / tab
 * unread badges:
 * - all pending inbox items (approvals, decisions, @me pings, errors)
 * - all non-archived topics with unread messages (`unreadCount > 0`)
 * Deduplicated by topic ID so a topic with both unread messages and an inbox
 * item counts once.
 */
export function countUnreadBadgeTopics(
  pendingApprovals: Approval[],
  topics: Topic[],
  opts?: UnreadBadgeOptions,
): number {
  const keys = new Set<string>();
  for (const entry of buildInboxPendingEntries(pendingApprovals, topics)) {
    keys.add(entry.topicId || entry.key);
  }
  const activeViewed = opts?.activeViewedTopicId ?? null;
  for (const tp of topics) {
    if (tp.archived) continue;
    if ((tp.unreadCount ?? 0) <= 0) continue;
    if (activeViewed && tp.id === activeViewed) continue;
    keys.add(tp.id);
  }
  return keys.size;
}

export function formatDocumentTitleWithBadge(count: number, baseTitle = "Clowder AI"): string {
  if (!Number.isFinite(count) || count <= 0) return baseTitle;
  const normalized = Math.floor(count);
  const badge = normalized > 99 ? "99+" : String(normalized);
  return `(${badge}) ${baseTitle}`;
}

export interface InboxPopoverRect {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface InboxPopoverPosition {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

/**
 * Computes fixed-position coordinates for the floating inbox popover anchored
 * to the right of the sidebar "收件箱" button while keeping it inside viewport
 * bounds on narrow or short windows.
 */
export function computeInboxPopoverPosition(
  anchor: InboxPopoverRect | null,
  viewport: { width: number; height: number },
): InboxPopoverPosition {
  const margin = 12;
  const gap = 10;
  const vw = Math.max(320, Math.floor(viewport.width));
  const vh = Math.max(320, Math.floor(viewport.height));
  const width = Math.min(352, Math.max(268, vw - margin * 2));

  const rawLeft = anchor ? anchor.right + gap : 296;
  const left = Math.max(margin, Math.min(rawLeft, vw - width - margin));

  const rawTop = anchor ? anchor.top - 6 : 56;
  const minHeight = Math.min(260, vh - margin * 2);
  const top = Math.max(margin, Math.min(rawTop, vh - minHeight - margin));
  const maxHeight = Math.max(minHeight, Math.min(560, vh - top - 16));

  return {
    top: Math.round(top),
    left: Math.round(left),
    width: Math.round(width),
    maxHeight: Math.round(maxHeight),
  };
}
