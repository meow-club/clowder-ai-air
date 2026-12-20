import type { Topic, TopicRelation } from "./api";
import {
  compareActivityTimestampsDesc,
  compareTopicsBySort,
  getTopicActivityTimestamp,
  type TopicSortBy,
} from "./topicFilter.ts";

export const MAX_VISUAL_TREE_DEPTH = 3;

export interface SidebarTreeRow {
  key: string;
  depth: number;
  visualDepth: number;
  topic: Topic;
  hasChildren: boolean;
  collapsed: boolean;
  descendantCount: number;
  descendantWorking: boolean;
  descendantUrgent: boolean;
  descendantActive: boolean;
  descendantUnread: number;
}

export interface SidebarTopUnit {
  key: string;
  kind: "topic" | "branch";
  pinned: boolean;
  pinSortOrder: number;
  pinTopicIds: string[];
  manualSortOrder: number;
  allTopicIds: string[];
  latestCreatedAt: string;
  latestActivity: string;
  tieBreakId: string;
  topic?: Topic;
  rows: SidebarTreeRow[];
}

export interface BuildSidebarTreeOptions {
  sortBy?: TopicSortBy;
  maxVisualDepth?: number;
}

export interface BuiltSidebarTree {
  hasTreeBranches: boolean;
  units: SidebarTopUnit[];
  rows: SidebarTreeRow[];
}

interface TreeNode {
  topic: Topic;
  children: TreeNode[];
  subtreeTopics: Topic[];
}

/**
 * Pure native parent/child sidebar tree builder driven exclusively by `topic.sourceTopicId`.
 * - Zero virtual folders: every rendered row is a real topic.
 * - Topics whose parent is absent from `topics` (e.g. standalone, archived parent, or cross-project)
 *   become top-level root nodes.
 * - Top-level standalone topics and parent branches are interleaved in a single unified ordering:
 *   pinned units stay at the top (sortOrder ASC), followed by unpinned units ordered by latest
 *   real interaction time across the whole family (or created / manual sort).
 */
export function buildSidebarTreeRows(
  topics: Topic[],
  collapsedParentIds: Record<string, boolean>,
  activeTopicId?: string | null,
  options?: BuildSidebarTreeOptions,
): BuiltSidebarTree {
  const sortBy: TopicSortBy = options?.sortBy ?? "activity";
  const maxVisualDepth = options?.maxVisualDepth ?? MAX_VISUAL_TREE_DEPTH;

  const byId = new Map<string, Topic>();
  for (const t of topics) {
    byId.set(t.id, t);
  }

  // Guard against accidental cycles in persisted parent links.
  const resolvesToCycle = (id: string, parentId: string): boolean => {
    const seen = new Set<string>([id]);
    let cur: string | undefined = parentId;
    while (cur) {
      if (seen.has(cur)) return true;
      seen.add(cur);
      cur = byId.get(cur)?.sourceTopicId?.trim() || undefined;
    }
    return false;
  };

  const childrenMap = new Map<string, Topic[]>();
  const roots: Topic[] = [];

  for (const t of topics) {
    const parentId = t.sourceTopicId?.trim() || "";
    if (parentId && parentId !== t.id && byId.has(parentId) && !resolvesToCycle(t.id, parentId)) {
      const list = childrenMap.get(parentId);
      if (list) list.push(t);
      else childrenMap.set(parentId, [t]);
    } else {
      roots.push(t);
    }
  }

  const buildNode = (topic: Topic): TreeNode => {
    const rawKids = childrenMap.get(topic.id) ?? [];
    const childNodes = rawKids.map(buildNode);
    const subtreeTopics: Topic[] = [topic];
    for (const c of childNodes) {
      subtreeTopics.push(...c.subtreeTopics);
    }
    return { topic, children: childNodes, subtreeTopics };
  };

  const compareMeta = (
    a: {
      pinned: boolean;
      pinSortOrder: number;
      manualSortOrder: number;
      latestCreatedAt: string;
      latestActivity: string;
      tieBreakId: string;
    },
    b: {
      pinned: boolean;
      pinSortOrder: number;
      manualSortOrder: number;
      latestCreatedAt: string;
      latestActivity: string;
      tieBreakId: string;
    },
  ): number => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (a.pinned && a.pinSortOrder !== b.pinSortOrder) {
      return a.pinSortOrder - b.pinSortOrder;
    }
    if (!a.pinned && sortBy === "manual" && a.manualSortOrder !== b.manualSortOrder) {
      return a.manualSortOrder - b.manualSortOrder;
    }
    if (!a.pinned && sortBy === "created") {
      const createdCmp = compareActivityTimestampsDesc(a.latestCreatedAt, b.latestCreatedAt);
      if (createdCmp !== 0) return createdCmp;
    }
    const actCmp = compareActivityTimestampsDesc(a.latestActivity, b.latestActivity);
    if (actCmp !== 0) return actCmp;
    return a.tieBreakId.localeCompare(b.tieBreakId);
  };

  const computeMeta = (node: TreeNode) => {
    const pinnedTopics: Topic[] = [];
    let latestActivity = "";
    let latestCreatedAt = "";
    for (const tp of node.subtreeTopics) {
      if (tp.pinned) pinnedTopics.push(tp);
      const act = getTopicActivityTimestamp(tp);
      if (!latestActivity || compareActivityTimestampsDesc(act, latestActivity) < 0) {
        latestActivity = act;
      }
      const cr = tp.createdAt || "";
      if (!latestCreatedAt || compareActivityTimestampsDesc(cr, latestCreatedAt) < 0) {
        latestCreatedAt = cr;
      }
    }
    pinnedTopics.sort((a, b) => compareTopicsBySort(a, b, sortBy));
    const orderedAll = [...node.subtreeTopics].sort((a, b) => compareTopicsBySort(a, b, "manual"));
    const pinned = pinnedTopics.length > 0;
    return {
      pinned,
      pinSortOrder: pinned ? (pinnedTopics[0].sortOrder ?? 0) : 0,
      pinTopicIds: pinnedTopics.map((tp) => tp.id),
      manualSortOrder: node.topic.sortOrder ?? orderedAll[0]?.sortOrder ?? 0,
      allTopicIds: orderedAll.map((tp) => tp.id),
      latestCreatedAt,
      latestActivity,
      tieBreakId: node.topic.id,
    };
  };

  const computeDescAgg = (node: TreeNode) => {
    let count = 0;
    let working = false;
    let urgent = false;
    let active = false;
    let unread = 0;
    for (let i = 1; i < node.subtreeTopics.length; i++) {
      const tp = node.subtreeTopics[i];
      count++;
      if (tp.status === "working") working = true;
      if (tp.status === "needs_reply" || tp.status === "error") urgent = true;
      if (activeTopicId && tp.id === activeTopicId) active = true;
      if (!tp.archived && tp.id !== activeTopicId) {
        unread += tp.unreadCount ?? 0;
      }
    }
    return { count, working, urgent, active, unread };
  };

  const walkNode = (node: TreeNode, depth: number, targetRows: SidebarTreeRow[]) => {
    const visualDepth = Math.min(depth, maxVisualDepth);
    const hasChildren = node.children.length > 0;
    const collapsed = hasChildren && Boolean(collapsedParentIds[node.topic.id]);
    const agg = hasChildren
      ? computeDescAgg(node)
      : { count: 0, working: false, urgent: false, active: false, unread: 0 };

    targetRows.push({
      key: `topic:${node.topic.id}`,
      depth,
      visualDepth,
      topic: node.topic,
      hasChildren,
      collapsed,
      descendantCount: agg.count,
      descendantWorking: agg.working,
      descendantUrgent: agg.urgent,
      descendantActive: agg.active,
      descendantUnread: agg.unread,
    });

    if (hasChildren && !collapsed) {
      const sortedKids = [...node.children].sort((a, b) =>
        compareMeta(computeMeta(a), computeMeta(b)),
      );
      for (const kid of sortedKids) {
        walkNode(kid, depth + 1, targetRows);
      }
    }
  };

  let hasTreeBranches = false;
  const units: SidebarTopUnit[] = [];

  for (const r of roots) {
    const node = buildNode(r);
    const meta = computeMeta(node);
    const branchRows: SidebarTreeRow[] = [];
    walkNode(node, 0, branchRows);
    const isBranch = node.children.length > 0;
    if (isBranch) hasTreeBranches = true;
    units.push({
      key: isBranch ? `branch:${r.id}` : `topic::${r.id}`,
      kind: isBranch ? "branch" : "topic",
      pinned: meta.pinned,
      pinSortOrder: meta.pinSortOrder,
      pinTopicIds: meta.pinTopicIds,
      manualSortOrder: meta.manualSortOrder,
      allTopicIds: meta.allTopicIds,
      latestCreatedAt: meta.latestCreatedAt,
      latestActivity: meta.latestActivity,
      tieBreakId: meta.tieBreakId,
      topic: isBranch ? undefined : r,
      rows: branchRows,
    });
  }

  units.sort(compareMeta);
  const rows = units.flatMap((u) => u.rows);
  return { hasTreeBranches, units, rows };
}

/**
 * Computes direct parent / child / sibling topic relations via native `sourceTopicId` links.
 * Order: parent -> children -> siblings.
 */
export function computeTopicRelations(cur: Topic, allTopics: Topic[]): TopicRelation[] {
  const curParent = cur.sourceTopicId?.trim() || "";
  const parents: TopicRelation[] = [];
  const children: TopicRelation[] = [];
  const siblings: TopicRelation[] = [];

  for (const other of allTopics) {
    if (other.id === cur.id || other.archived) continue;
    const otherParent = other.sourceTopicId?.trim() || "";
    if (curParent && other.id === curParent) {
      parents.push({ topic: other, role: "parent" });
    } else if (otherParent === cur.id) {
      children.push({ topic: other, role: "child" });
    } else if (curParent && otherParent === curParent) {
      siblings.push({ topic: other, role: "sibling" });
    }
  }
  return [...parents, ...children, ...siblings];
}

/**
 * Returns all ancestor topic IDs that need to be expanded in the sidebar tree so `topic`
 * becomes visible.
 */
export function ancestorTopicIdsForTopic(topic: Topic, allTopics: Topic[]): string[] {
  const byId = new Map<string, Topic>();
  for (const t of allTopics) {
    byId.set(t.id, t);
  }
  const out: string[] = [];
  const seen = new Set<string>([topic.id]);
  let parentId = topic.sourceTopicId?.trim() || "";
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId);
    out.push(parentId);
    parentId = byId.get(parentId)?.sourceTopicId?.trim() || "";
  }
  return out;
}
