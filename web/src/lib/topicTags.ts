import type { Topic, TopicRelation } from "./api";
import { formatLocaleTag } from "./i18n.ts";
import {
  compareActivityTimestampsDesc,
  compareTopicsBySort,
  getTopicActivityTimestamp,
  type TopicSortBy,
} from "./topicFilter.ts";

export const MAX_VISUAL_TREE_DEPTH = 3;

export function normalizeTagPath(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^[#\s]+/, "")
    .replace(/\\/g, "/");
  if (!trimmed) return "";
  const parts = trimmed
    .split("/")
    .map((seg) => seg.trim().replace(/^#+/, "").replace(/\s+/g, " "))
    .filter(Boolean)
    .slice(0, 8);
  return parts.join("/");
}

export function tagAncestors(tag: string): string[] {
  const norm = normalizeTagPath(tag);
  if (!norm) return [];
  const parts = norm.split("/");
  if (parts.length <= 1) return [];
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    out.push(parts.slice(0, i).join("/"));
  }
  return out;
}

export function tagMatchesPrefix(tag: string, prefix: string): boolean {
  const t = normalizeTagPath(tag);
  const p = normalizeTagPath(prefix);
  if (!t || !p) return false;
  return t === p || t.startsWith(`${p}/`);
}

export interface TagTreeNode {
  name: string;
  path: string;
  directTopics: Topic[];
  children: TagTreeNode[];
  allTopicIds: Set<string>;
}

export interface SidebarTagRow {
  key: string;
  kind: "topic" | "group";
  depth: number;
  visualDepth: number;
  tagPath: string;
  groupName?: string;
  topic?: Topic;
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
  rows: SidebarTagRow[];
}

export interface BuildSidebarTreeOptions {
  sortBy?: TopicSortBy;
  maxVisualDepth?: number;
}

export interface BuiltSidebarTree {
  hasTaggedTopics: boolean;
  units: SidebarTopUnit[];
  rows: SidebarTagRow[];
  untaggedTopics: Topic[];
}

export function buildTagPrefixTree(topics: Topic[]): TagTreeNode {
  const root: TagTreeNode & { childMap: Map<string, TagTreeNode & { childMap: Map<string, any> }> } =
    {
      name: "",
      path: "",
      directTopics: [],
      children: [],
      allTopicIds: new Set<string>(),
      childMap: new Map(),
    };

  for (const t of topics) {
    const tags = Array.isArray(t.tags) ? t.tags : [];
    for (const raw of tags) {
      const clean = normalizeTagPath(raw);
      if (!clean) continue;
      const parts = clean.split("/");
      let node = root;
      let curPath = "";
      for (let i = 0; i < parts.length; i++) {
        const seg = parts[i];
        curPath = curPath ? `${curPath}/${seg}` : seg;
        let next = node.childMap.get(seg);
        if (!next) {
          next = {
            name: seg,
            path: curPath,
            directTopics: [],
            children: [],
            allTopicIds: new Set<string>(),
            childMap: new Map(),
          };
          node.childMap.set(seg, next);
          node.children.push(next);
        }
        node = next;
        node.allTopicIds.add(t.id);
        if (i === parts.length - 1) {
          if (!node.directTopics.some((existing) => existing.id === t.id)) {
            node.directTopics.push(t);
          }
        }
      }
    }
  }
  return root;
}

/**
 * Refined-B sidebar tree builder with unified top-level ordering:
 * - Underlying model is 100% flomo multi-level tags (supporting multi-mount & virtual groups).
 * - Whenever a tag path has EXACTLY 1 direct topic, that topic row itself acts as the
 *   collapsible parent node (eliminating double "folder + same-name topic" clutter).
 * - When a tag path has 0 or >=2 direct topics, it renders a quiet borderless group row.
 * - Top-level tag branches and untagged topics are unified in a single ordering:
 *   pinned units always stay at the top (ordered by sortOrder ASC), followed by all unpinned
 *   topics and tag branches interleaved by most recent real interaction time DESC.
 */
export function buildSidebarTreeRows(
  topics: Topic[],
  collapsedPaths: Record<string, boolean>,
  activeTopicId?: string | null,
  options?: BuildSidebarTreeOptions,
): BuiltSidebarTree {
  const sortBy: TopicSortBy = options?.sortBy ?? "activity";
  const maxVisualDepth = options?.maxVisualDepth ?? MAX_VISUAL_TREE_DEPTH;
  const byId = new Map<string, Topic>();
  const untaggedTopics: Topic[] = [];
  let hasTaggedTopics = false;

  for (const t of topics) {
    byId.set(t.id, t);
    if (Array.isArray(t.tags) && t.tags.some((tg) => normalizeTagPath(tg) !== "")) {
      hasTaggedTopics = true;
    } else {
      untaggedTopics.push(t);
    }
  }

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

  const makeUntaggedUnit = (t: Topic): SidebarTopUnit => ({
    key: `topic::${t.id}`,
    kind: "topic",
    pinned: t.pinned,
    pinSortOrder: t.pinned ? (t.sortOrder ?? 0) : 0,
    pinTopicIds: t.pinned ? [t.id] : [],
    manualSortOrder: t.sortOrder ?? 0,
    allTopicIds: [t.id],
    latestCreatedAt: t.createdAt || "",
    latestActivity: getTopicActivityTimestamp(t),
    tieBreakId: t.id,
    topic: t,
    rows: [
      {
        key: `topic::${t.id}`,
        kind: "topic",
        depth: 0,
        visualDepth: 0,
        tagPath: "",
        topic: t,
        hasChildren: false,
        collapsed: false,
        descendantCount: 0,
        descendantWorking: false,
        descendantUrgent: false,
        descendantActive: false,
        descendantUnread: 0,
      },
    ],
  });

  if (!hasTaggedTopics) {
    const units = topics.map(makeUntaggedUnit).sort(compareMeta);
    const sortedTopics = units.map((u) => u.topic!).filter(Boolean);
    return { hasTaggedTopics: false, units, rows: [], untaggedTopics: sortedTopics };
  }

  const root = buildTagPrefixTree(topics);

  const computeNodeMeta = (node: TagTreeNode) => {
    const pinnedTopics: Topic[] = [];
    const nodeTopics: Topic[] = [];
    let latestActivity = "";
    let latestCreatedAt = "";
    for (const id of node.allTopicIds) {
      const tp = byId.get(id);
      if (!tp) continue;
      nodeTopics.push(tp);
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
    nodeTopics.sort((a, b) => compareTopicsBySort(a, b, "manual"));
    const pinned = pinnedTopics.length > 0;
    const pinSortOrder = pinned ? (pinnedTopics[0].sortOrder ?? 0) : 0;
    const pinTopicIds = pinnedTopics.map((tp) => tp.id);
    const manualSortOrder = nodeTopics.length > 0 ? (nodeTopics[0].sortOrder ?? 0) : 0;
    const allTopicIds = nodeTopics.map((tp) => tp.id);
    const tieBreakId =
      node.directTopics.length === 1 ? node.directTopics[0].id : `tag:${node.path}`;
    return {
      pinned,
      pinSortOrder,
      pinTopicIds,
      manualSortOrder,
      allTopicIds,
      latestCreatedAt,
      latestActivity,
      tieBreakId,
    };
  };

  const computeAgg = (node: TagTreeNode, excludeTopicId?: string) => {
    let working = false;
    let urgent = false;
    let active = false;
    let unread = 0;
    let count = 0;
    for (const id of node.allTopicIds) {
      if (excludeTopicId && id === excludeTopicId) continue;
      const tp = byId.get(id);
      if (!tp) continue;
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

  const walkNode = (child: TagTreeNode, depth: number, targetRows: SidebarTagRow[]) => {
    const visualDepth = Math.min(depth, maxVisualDepth);
    const isCol = Boolean(collapsedPaths[child.path]);
    const sortedChildren = [...child.children].sort((a, b) =>
      compareMeta(computeNodeMeta(a), computeNodeMeta(b)),
    );
    const hasSubTags = sortedChildren.length > 0;
    const sortedDirect = [...child.directTopics].sort((a, b) => compareTopicsBySort(a, b, sortBy));

    if (sortedDirect.length === 1) {
      // Refined-B auto-merge: single direct topic absorbs the tag node cleanly.
      const mergedTopic = sortedDirect[0];
      const agg = computeAgg(child, mergedTopic.id);
      targetRows.push({
        key: `topic:${child.path}:${mergedTopic.id}`,
        kind: "topic",
        depth,
        visualDepth,
        tagPath: child.path,
        topic: mergedTopic,
        hasChildren: hasSubTags,
        collapsed: isCol,
        descendantCount: agg.count,
        descendantWorking: agg.working,
        descendantUrgent: agg.urgent,
        descendantActive: agg.active,
        descendantUnread: agg.unread,
      });
      if (hasSubTags && !isCol) {
        for (const sub of sortedChildren) {
          walkNode(sub, depth + 1, targetRows);
        }
      }
    } else {
      // Pure virtual group (0 direct) or multi-sibling group (>=2 direct).
      const agg = computeAgg(child);
      const hasInside = hasSubTags || sortedDirect.length > 0;
      targetRows.push({
        key: `group:${child.path}`,
        kind: "group",
        depth,
        visualDepth,
        tagPath: child.path,
        groupName: child.name,
        hasChildren: hasInside,
        collapsed: isCol,
        descendantCount: agg.count,
        descendantWorking: agg.working,
        descendantUrgent: agg.urgent,
        descendantActive: agg.active,
        descendantUnread: agg.unread,
      });
      if (!isCol) {
        const tDepth = depth + 1;
        const tVisual = Math.min(tDepth, maxVisualDepth);
        for (const t of sortedDirect) {
          targetRows.push({
            key: `topic:${child.path}:${t.id}`,
            kind: "topic",
            depth: tDepth,
            visualDepth: tVisual,
            tagPath: child.path,
            topic: t,
            hasChildren: false,
            collapsed: false,
            descendantCount: 0,
            descendantWorking: false,
            descendantUrgent: false,
            descendantActive: false,
            descendantUnread: 0,
          });
        }
        for (const sub of sortedChildren) {
          walkNode(sub, depth + 1, targetRows);
        }
      }
    }
  };

  const units: SidebarTopUnit[] = [];
  for (const child of root.children) {
    const meta = computeNodeMeta(child);
    const branchRows: SidebarTagRow[] = [];
    walkNode(child, 0, branchRows);
    units.push({
      key: `branch:${child.path}`,
      kind: "branch",
      pinned: meta.pinned,
      pinSortOrder: meta.pinSortOrder,
      pinTopicIds: meta.pinTopicIds,
      manualSortOrder: meta.manualSortOrder,
      allTopicIds: meta.allTopicIds,
      latestCreatedAt: meta.latestCreatedAt,
      latestActivity: meta.latestActivity,
      tieBreakId: meta.tieBreakId,
      rows: branchRows,
    });
  }
  for (const t of untaggedTopics) {
    units.push(makeUntaggedUnit(t));
  }

  units.sort(compareMeta);
  const rows = units.flatMap((u) => u.rows);
  return { hasTaggedTopics: true, units, rows, untaggedTopics };
}

/**
 * Computes parent / child / sibling topic relations via multi-level tag paths + spawn provenance.
 * Priority when multiple rules match: parent > child > sibling.
 */
export function computeTopicRelations(cur: Topic, allTopics: Topic[]): TopicRelation[] {
  const rank = (r: TopicRelation["role"]) => (r === "parent" ? 3 : r === "child" ? 2 : 1);
  const best = new Map<string, TopicRelation>();

  const record = (other: Topic, role: TopicRelation["role"], tag?: string) => {
    if (other.id === cur.id || other.archived) return;
    const prev = best.get(other.id);
    if (prev && rank(prev.role) >= rank(role)) return;
    best.set(other.id, { topic: other, role, tag });
  };

  const myTags = (cur.tags ?? []).map(normalizeTagPath).filter(Boolean);

  for (const other of allTopics) {
    if (other.id === cur.id || other.archived) continue;
    if (cur.sourceTopicId && other.id === cur.sourceTopicId) {
      record(other, "parent", other.tags?.[0]);
    }
    if (other.sourceTopicId && other.sourceTopicId === cur.id) {
      record(other, "child", other.tags?.[0]);
    }
    const otherTags = (other.tags ?? []).map(normalizeTagPath).filter(Boolean);
    for (const mt of myTags) {
      const ancs = tagAncestors(mt);
      const ancSet = new Set(ancs);
      const parentPrefix = ancs.length > 0 ? ancs[ancs.length - 1] : "";
      for (const ot of otherTags) {
        if (ancSet.has(ot)) {
          record(other, "parent", ot);
        } else if (ot.startsWith(`${mt}/`)) {
          record(other, "child", ot);
        } else if (
          ot === mt ||
          (parentPrefix && ot.startsWith(`${parentPrefix}/`) && !ot.startsWith(`${mt}/`))
        ) {
          record(other, "sibling", ot);
        }
      }
    }
  }

  const parents: TopicRelation[] = [];
  const children: TopicRelation[] = [];
  const siblings: TopicRelation[] = [];
  for (const other of allTopics) {
    const rel = best.get(other.id);
    if (!rel) continue;
    if (rel.role === "parent") parents.push(rel);
    else if (rel.role === "child") children.push(rel);
    else siblings.push(rel);
  }
  return [...parents, ...children, ...siblings];
}

export function collectAllTagPaths(topics: Topic[]): string[] {
  const set = new Set<string>();
  for (const t of topics) {
    for (const raw of t.tags ?? []) {
      const norm = normalizeTagPath(raw);
      if (!norm) continue;
      set.add(norm);
      for (const anc of tagAncestors(norm)) {
        set.add(anc);
      }
    }
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b, formatLocaleTag()));
}

/**
 * Returns all tag paths (including ancestor prefixes) that need to be expanded
 * so that topicId becomes visible in the sidebar tree.
 */
export function ancestorTagPathsForTopic(topic: Topic): string[] {
  const out = new Set<string>();
  for (const raw of topic.tags ?? []) {
    const norm = normalizeTagPath(raw);
    if (!norm) continue;
    for (const anc of tagAncestors(norm)) {
      out.add(anc);
    }
    out.add(norm);
  }
  return Array.from(out);
}
