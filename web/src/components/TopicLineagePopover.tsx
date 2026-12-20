import { ChevronDown, ListTree, Plus, Unlink } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { STATUS_META, type Topic, type TopicRelation } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { WorkingIndicator } from "./WorkingIndicator";
import "./TopicLineagePopover.css";

interface TopicLineagePopoverProps {
  topic: Topic;
  relations: TopicRelation[];
  onSelectTopic: (topicId: string) => void;
  onSpawnSubtopic?: (opts?: { parentTopic?: Topic; title?: string; sourceMessageId?: string }) => Promise<void>;
  onDetachTopic?: () => Promise<void>;
}

function roleLabel(role: TopicRelation["role"] | "current"): string {
  switch (role) {
    case "parent":
      return tr("上级", "Parent");
    case "child":
      return tr("子话题", "Subtopic");
    case "sibling":
      return tr("同级", "Sibling");
    case "current":
      return tr("当前", "Current");
  }
}

/**
 * Plan A inline breadcrumb lineage popover:
 * - Standalone topics (no parent and no children) render nothing at all (zero topbar noise).
 * - Parent topics render a quiet pill beside the title ("N 个子话题 ▾").
 * - Child topics render a compact family switcher pill beside the title ("N ▾") with quick jumps
 *   across parent / siblings / children, spawn subtopic, and detach-to-standalone.
 */
export function TopicLineagePopover({
  topic,
  relations,
  onSelectTopic,
  onSpawnSubtopic,
  onDetachTopic,
}: TopicLineagePopoverProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  const parentRel = useMemo(
    () => relations.find((r) => r.role === "parent") ?? null,
    [relations],
  );
  const childRels = useMemo(
    () => relations.filter((r) => r.role === "child"),
    [relations],
  );
  const siblingRels = useMemo(
    () => relations.filter((r) => r.role === "sibling"),
    [relations],
  );

  const hasParentLink = Boolean(topic.sourceTopicId?.trim());
  const visible = relations.length > 0 || hasParentLink;

  useEffect(() => {
    setOpen(false);
  }, [topic.id]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  if (!visible) return null;

  const isParentView = !parentRel && !hasParentLink && childRels.length > 0;
  const triggerFullText = isParentView
    ? L(`${childRels.length} 个子话题`, `${childRels.length} ${childRels.length === 1 ? "subtopic" : "subtopics"}`)
    : `${relations.length || 1}`;
  const triggerCompactText = isParentView ? `${childRels.length}` : `${relations.length || 1}`;

  const triggerTitle = isParentView
    ? L(`查看或新建子话题（共 ${childRels.length} 个）`, `View or create subtopics (${childRels.length})`)
    : L("切换同族话题、新建子话题或脱离为独立话题", "Switch related topics, create subtopic, or detach");

  const familyItems: { topic: Topic; role: TopicRelation["role"] | "current"; current: boolean }[] = [];
  if (parentRel) {
    familyItems.push({ topic: parentRel.topic, role: "parent", current: false });
    familyItems.push({ topic, role: "current", current: true });
    for (const s of siblingRels) {
      familyItems.push({ topic: s.topic, role: "sibling", current: false });
    }
    for (const c of childRels) {
      familyItems.push({ topic: c.topic, role: "child", current: false });
    }
  } else {
    for (const c of childRels) {
      familyItems.push({ topic: c.topic, role: "child", current: false });
    }
  }

  const handleSpawn = async (parentOverride?: Topic) => {
    if (!onSpawnSubtopic || busy) return;
    setBusy(true);
    setOpen(false);
    try {
      await onSpawnSubtopic(parentOverride ? { parentTopic: parentOverride } : undefined);
    } finally {
      setBusy(false);
    }
  };

  const handleDetach = async () => {
    if (!onDetachTopic || busy) return;
    setBusy(true);
    setOpen(false);
    try {
      await onDetachTopic();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="lineage-pop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`lineage-trigger${open ? " is-open" : ""}`}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <ListTree size={12} strokeWidth={1.9} />
        <span className="lineage-trigger-full">{triggerFullText}</span>
        <span className="lineage-trigger-compact">{triggerCompactText}</span>
        <ChevronDown size={11} strokeWidth={2} />
      </button>

      {open && (
        <div
          className="lineage-popover"
          role="dialog"
          aria-label={L("同族话题与子话题", "Related topics and subtopics")}
        >
          {familyItems.length > 0 && (
            <div className="lineage-sec">
              <div className="lineage-sec-head">
                <span>
                  {isParentView
                    ? L("下属子话题 · 猫已互通", "Subtopics · auto-shared")
                    : L("同族话题 · 猫已互通", "Related topics · auto-shared")}
                </span>
                <span>{familyItems.length}</span>
              </div>
              <div className="lineage-list">
                {familyItems.map((item) => {
                  const st = STATUS_META[item.topic.status] ?? STATUS_META.idle;
                  const isWorking = item.topic.status === "working";
                  return (
                    <button
                      key={item.topic.id}
                      type="button"
                      className={`lineage-item${item.current ? " is-current" : ""}`}
                      title={item.topic.title}
                      onClick={() => {
                        setOpen(false);
                        if (!item.current) onSelectTopic(item.topic.id);
                      }}
                    >
                      {isWorking ? (
                        <WorkingIndicator size={12} />
                      ) : (
                        <span className="dot" style={{ background: st.color }} />
                      )}
                      <span className="lineage-item-title">{item.topic.title}</span>
                      <span className="lineage-item-role">{roleLabel(item.role)}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {(onSpawnSubtopic || (hasParentLink && onDetachTopic)) && (
            <>
              {familyItems.length > 0 && <div className="lineage-divider" />}
              <div className="lineage-actions">
                {onSpawnSubtopic && (
                  <button
                    type="button"
                    className="lineage-act-btn"
                    disabled={busy}
                    onClick={() => void handleSpawn(parentRel?.topic)}
                  >
                    <Plus size={13} />
                    <span>
                      {parentRel
                        ? L("在同级新建子话题", "New sibling subtopic")
                        : L("新建子话题", "New subtopic")}
                    </span>
                  </button>
                )}
                {hasParentLink && onDetachTopic && (
                  <button
                    type="button"
                    className="lineage-act-btn"
                    disabled={busy}
                    onClick={() => void handleDetach()}
                  >
                    <Unlink size={12.5} />
                    <span>{L("脱离为独立话题", "Detach as standalone topic")}</span>
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
