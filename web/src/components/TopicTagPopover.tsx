import { Hash, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { STATUS_META, type Topic, type TopicRelation } from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { collectAllTagPaths, normalizeTagPath } from "../lib/topicTags";
import { WorkingIndicator } from "./WorkingIndicator";
import { tr, useI18n } from "../lib/i18n";
import "./TopicTagPopover.css";

interface TopicTagPopoverProps {
  topic: Topic;
  allTopics: Topic[];
  relations: TopicRelation[];
  onSetTags: (tags: string[]) => Promise<void>;
  onSelectTopic: (topicId: string) => void;
  onSpawnSubtopic: (opts?: { title?: string; sourceMessageId?: string }) => Promise<void>;
}

function roleLabel(role: TopicRelation["role"]): string {
  switch (role) {
    case "parent":
      return tr("上级", "Parent");
    case "child":
      return tr("下级", "Subtopic");
    case "sibling":
      return tr("同级", "Sibling");
  }
}

export function TopicTagPopover({
  topic,
  allTopics,
  relations,
  onSetTags,
  onSelectTopic,
  onSpawnSubtopic,
}: TopicTagPopoverProps) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const tags = useMemo(
    () => (topic.tags ?? []).map(normalizeTagPath).filter(Boolean),
    [topic.tags],
  );

  const suggestions = useMemo(() => {
    const allPaths = collectAllTagPaths(allTopics);
    const q = normalizeTagPath(draft).toLowerCase();
    return allPaths
      .filter((p) => !tags.includes(p))
      .filter((p) => !q || p.toLowerCase().includes(q))
      .slice(0, 6);
  }, [allTopics, draft, tags]);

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

  useEffect(() => {
    if (open) {
      window.setTimeout(() => inputRef.current?.focus(), 0);
    } else {
      setDraft("");
    }
  }, [open]);

  const handleAddTag = async (raw: string) => {
    const clean = normalizeTagPath(raw);
    if (!clean || tags.includes(clean) || busy) return;
    setBusy(true);
    try {
      await onSetTags([...tags, clean]);
      setDraft("");
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveTag = async (target: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSetTags(tags.filter((t) => t !== target));
    } finally {
      setBusy(false);
    }
  };

  const triggerText =
    relations.length > 0
      ? L(`关联 · ${relations.length}`, `Linked · ${relations.length}`)
      : tags.length > 0
        ? tags[0].split("/").pop() || tags[0]
        : "";

  const triggerTitle =
    tags.length > 0
      ? L(
          `标签归属：${tags.map((t) => `#${t}`).join("、")}（点击管理归属或跳转关联话题）`,
          `Tags: ${tags.map((t) => `#${t}`).join(", ")} (click to manage tags or jump to linked topics)`,
        )
      : L("设置多级归属标签 / 创建子话题", "Add nested tags or create a subtopic");

  return (
    <div className="topic-tag-pop-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`topic-tag-trigger${tags.length > 0 || relations.length > 0 ? " has-content" : ""}${open ? " is-open" : ""}`}
        title={triggerTitle}
        aria-label={triggerTitle}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <Hash size={13} strokeWidth={1.85} />
        {triggerText && <span className="topic-tag-trigger-txt">{triggerText}</span>}
      </button>

      {open && (
        <div className="topic-tag-popover" role="dialog" aria-label={L("话题归属与关联", "Topic tags and links")}>
          <div className="topic-tag-sec">
            <div className="topic-tag-sec-head">
              <span>{L("归属路径（支持多级 / 与多挂）", "Tag paths (nested with /, multiple allowed)")}</span>
            </div>
            {tags.length > 0 && (
              <div className="topic-tag-chips">
                {tags.map((tg) => (
                  <span key={tg} className="topic-tag-chip" title={`#${tg}`}>
                    <span className="topic-tag-chip-txt">{tg}</span>
                    <button
                      type="button"
                      className="topic-tag-chip-x"
                      title={L(`移除 ${tg}`, `Remove ${tg}`)}
                      aria-label={L(`移除 ${tg}`, `Remove ${tg}`)}
                      disabled={busy}
                      onClick={() => void handleRemoveTag(tg)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <input
              ref={inputRef}
              className="topic-tag-input"
              value={draft}
              disabled={busy}
              placeholder={L("输入路径如 账号重构/后端 回车…", "Type a path like auth/backend and press Enter…")}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleAddTag(draft);
                }
              }}
            />
            {suggestions.length > 0 && (
              <div className="topic-tag-suggestions">
                {suggestions.map((s) => (
                  <button
                    key={s}
                    type="button"
                    className="topic-tag-sugg"
                    disabled={busy}
                    onClick={() => void handleAddTag(s)}
                  >
                    + {s}
                  </button>
                ))}
              </div>
            )}
          </div>

          {relations.length > 0 && (
            <>
              <div className="topic-tag-divider" />
              <div className="topic-tag-sec">
                <div className="topic-tag-sec-head">
                  <span>{L("关联话题（猫已自动感知）", "Linked topics (auto-shared with agents)")}</span>
                  <span>{relations.length}</span>
                </div>
                <div className="topic-tag-rel-list">
                  {relations.map((rel) => {
                    const st = STATUS_META[rel.topic.status] ?? STATUS_META.idle;
                    const isWorking = rel.topic.status === "working";
                    return (
                      <button
                        key={rel.topic.id}
                        type="button"
                        className="topic-tag-rel-item"
                        title={rel.tag ? `${rel.topic.title} (#${rel.tag})` : rel.topic.title}
                        onClick={() => {
                          setOpen(false);
                          onSelectTopic(rel.topic.id);
                        }}
                      >
                        {isWorking ? (
                          <WorkingIndicator size={12} />
                        ) : (
                          <span className="dot" style={{ background: st.color }} />
                        )}
                        <span className="topic-tag-rel-title">{rel.topic.title}</span>
                        <span className="topic-tag-rel-role">{roleLabel(rel.role)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </>
          )}

          <div className="topic-tag-divider" />
          <button
            type="button"
            className="topic-tag-spawn-btn"
            disabled={busy}
            onClick={() => {
              setOpen(false);
              void onSpawnSubtopic();
            }}
          >
            <Plus size={13} />
            <span>{L("在此下新建子话题", "New subtopic")}</span>
          </button>
        </div>
      )}
    </div>
  );
}
