import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  Link2,
  MessageSquarePlus,
  Pencil,
  Pin,
  Plus,
  Trash2,
  Unlink,
} from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Topic } from "../lib/api";
import { buildTopicDeepLink, buildTopicMarkdownLink } from "../lib/topicLink";
import { useI18n } from "../lib/i18n";
import "./TopicContextMenu.css";

export interface TopicContextMenuState {
  topic: Topic;
  x: number;
  y: number;
}

interface TopicContextMenuProps {
  onGroup: (topic: Topic, organize: boolean) => void;
  menu: TopicContextMenuState | null;
  canInsertToComposer: boolean;
  isManuallyUnread?: boolean;
  onClose: () => void;
  onTogglePin: (t: Topic) => void;
  onStartRename: (t: Topic) => void;
  onSpawnSubtopic?: (t: Topic) => void;
  onDetachTopic?: (t: Topic) => void;
  onInsertTopicRef?: (t: Topic) => void;
  onMarkTopicUnread?: (t: Topic) => void;
  onMarkTopicRead?: (t: Topic) => void;
  onArchiveTopic: (t: Topic) => void;
  onUnarchiveTopic?: (t: Topic) => void;
  onDeleteTopic?: (t: Topic) => void;
  onNotify: (text: string, isError?: boolean) => void;
}

async function copyPlainText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to execCommand fallback
    }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "true");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function TopicContextMenu({
  onGroup,
  menu,
  canInsertToComposer,
  isManuallyUnread = false,
  onClose,
  onTogglePin,
  onStartRename,
  onSpawnSubtopic,
  onDetachTopic,
  onInsertTopicRef,
  onMarkTopicUnread,
  onMarkTopicRead,
  onArchiveTopic,
  onUnarchiveTopic,
  onDeleteTopic,
  onNotify,
}: TopicContextMenuProps) {
  const { L } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const copyTriggerRef = useRef<HTMLButtonElement>(null);
  const subCloseTimerRef = useRef<number | null>(null);

  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const [subOpen, setSubOpen] = useState(false);
  const [subPos, setSubPos] = useState<{ left: number; top: number } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const clearSubTimer = useCallback(() => {
    if (subCloseTimerRef.current !== null) {
      window.clearTimeout(subCloseTimerRef.current);
      subCloseTimerRef.current = null;
    }
  }, []);

  useEffect(() => () => clearSubTimer(), [clearSubTimer]);

  useLayoutEffect(() => {
    setSubOpen(false);
    setSubPos(null);
    setConfirmDelete(false);
    clearSubTimer();
    if (!menu || !menuRef.current) {
      setMenuPos(null);
      return;
    }
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setMenuPos({
      left: Math.min(Math.max(menu.x, pad), maxLeft),
      top: Math.min(Math.max(menu.y, pad), maxTop),
    });
  }, [menu, clearSubTimer]);

  useLayoutEffect(() => {
    if (!confirmDelete || !menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const pad = 8;
    const maxLeft = Math.max(pad, window.innerWidth - rect.width - pad);
    const maxTop = Math.max(pad, window.innerHeight - rect.height - pad);
    setMenuPos({
      left: Math.min(Math.max(menu.x, pad), maxLeft),
      top: Math.min(Math.max(menu.y, pad), maxTop),
    });
  }, [confirmDelete, menu]);

  useLayoutEffect(() => {
    if (!subOpen || !copyTriggerRef.current || !subRef.current || !menuRef.current) return;
    const menuRect = menuRef.current.getBoundingClientRect();
    const triggerRect = copyTriggerRef.current.getBoundingClientRect();
    const subRect = subRef.current.getBoundingClientRect();
    const pad = 8;
    const gap = 4;
    let left = menuRect.right + gap;
    if (left + subRect.width + pad > window.innerWidth) {
      left = Math.max(pad, menuRect.left - subRect.width - gap);
    }
    const maxTop = Math.max(pad, window.innerHeight - subRect.height - pad);
    const top = Math.min(Math.max(triggerRect.top - 5, pad), maxTop);
    setSubPos({ left, top });
  }, [subOpen, menuPos]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (menuRef.current?.contains(target) || subRef.current?.contains(target))) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    const onDismiss = () => onClose();

    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("resize", onDismiss);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("resize", onDismiss);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  const { topic } = menu;
  const primaryProjectPath = topic.projects[0]?.path?.trim() || "";
  const isUnread = (topic.unreadCount ?? 0) > 0 || isManuallyUnread;

  const scheduleCloseSub = () => {
    clearSubTimer();
    subCloseTimerRef.current = window.setTimeout(() => {
      setSubOpen(false);
    }, 120);
  };

  const openSubImmediate = () => {
    clearSubTimer();
    setSubOpen(true);
  };

  const handleCopy = (text: string, okLabel: string) => {
    onClose();
    void copyPlainText(text).then((ok) => {
      onNotify(ok ? okLabel : L("复制失败", "Copy failed"), !ok);
    });
  };

  const portalContent = (
    <>
      <div
        ref={menuRef}
        className="topic-ctx-menu"
        role="menu"
        aria-label={L(`话题「${topic.title}」操作菜单`, `Actions for topic "${topic.title}"`)}
        style={{
          left: menuPos?.left ?? menu.x,
          top: menuPos?.top ?? menu.y,
          visibility: menuPos ? "visible" : "hidden",
        }}
        onContextMenu={(e) => e.preventDefault()}
      >
        <div className="topic-ctx-group">
          {topic.projects.length > 0 && <>
            <button role="menuitem" className="topic-ctx-item" onClick={() => { onClose(); onGroup(topic,false); }}>{L("移动到分组", "Move to group")}</button>
            <button role="menuitem" className="topic-ctx-item" onClick={() => { onClose(); onGroup(topic,true); }}>{L("整理会话", "Organize topics")}</button>
          </>}
          {!topic.archived && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                onClose();
                onTogglePin(topic);
              }}
            >
              <Pin
                size={14}
                fill={topic.pinned ? "currentColor" : "none"}
                className="topic-ctx-ico"
              />
              <span className="topic-ctx-label">
                {topic.pinned ? L("取消置顶", "Unpin") : L("置顶", "Pin")}
              </span>
            </button>
          )}

          <button
            type="button"
            role="menuitem"
            className="topic-ctx-item"
            onMouseEnter={scheduleCloseSub}
            onClick={() => {
              onClose();
              onStartRename(topic);
            }}
          >
            <Pencil size={14} className="topic-ctx-ico" />
            <span className="topic-ctx-label">{L("重命名", "Rename")}</span>
          </button>

          {!topic.archived && onSpawnSubtopic && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                onClose();
                onSpawnSubtopic(topic);
              }}
            >
              <Plus size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("在此下新建子话题", "New subtopic")}</span>
            </button>
          )}

          {!topic.archived && topic.sourceTopicId && onDetachTopic && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                onClose();
                onDetachTopic(topic);
                onNotify(L("已脱离为独立话题", "Detached as standalone topic"));
              }}
            >
              <Unlink size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("脱离为独立话题", "Detach as standalone")}</span>
            </button>
          )}
        </div>

        <div className="topic-ctx-sep" role="separator" />

        <div className="topic-ctx-group">
          {canInsertToComposer && onInsertTopicRef && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                onClose();
                onInsertTopicRef(topic);
                onNotify(L("已引用到当前输入框", "Referenced in composer"));
              }}
            >
              <MessageSquarePlus size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("引用到当前输入", "Reference in composer")}</span>
            </button>
          )}

          <button
            ref={copyTriggerRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={subOpen}
            className={`topic-ctx-item${subOpen ? " is-sub-open" : ""}`}
            onMouseEnter={openSubImmediate}
            onMouseLeave={scheduleCloseSub}
            onClick={() => {
              clearSubTimer();
              setSubOpen((v) => !v);
            }}
          >
            <Copy size={14} className="topic-ctx-ico" />
            <span className="topic-ctx-label">{L("复制", "Copy")}</span>
            <ChevronRight size={13} className="topic-ctx-chevron" />
          </button>
        </div>

        <div className="topic-ctx-sep" role="separator" />

        <div className="topic-ctx-group">
          {!topic.archived && (isUnread ? onMarkTopicRead : onMarkTopicUnread) && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                onClose();
                if (isUnread) {
                  onMarkTopicRead?.(topic);
                  onNotify(L("已标记为已读", "Marked as read"));
                } else {
                  onMarkTopicUnread?.(topic);
                  onNotify(L("已标记为未读", "Marked as unread"));
                }
              }}
            >
              {isUnread ? (
                <Eye size={14} className="topic-ctx-ico" />
              ) : (
                <EyeOff size={14} className="topic-ctx-ico" />
              )}
              <span className="topic-ctx-label">
                {isUnread ? L("标记为已读", "Mark as read") : L("标记为未读", "Mark as unread")}
              </span>
            </button>
          )}

          {topic.archived ? (
            onUnarchiveTopic && (
              <button
                type="button"
                role="menuitem"
                className="topic-ctx-item"
                onMouseEnter={scheduleCloseSub}
                onClick={() => {
                  onClose();
                  onUnarchiveTopic(topic);
                }}
              >
                <ArchiveRestore size={14} className="topic-ctx-ico" />
                <span className="topic-ctx-label">{L("恢复到活跃话题", "Restore topic")}</span>
              </button>
            )
          ) : (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                onClose();
                onArchiveTopic(topic);
              }}
            >
              <Archive size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("归档话题", "Archive topic")}</span>
            </button>
          )}

          {topic.archived && onDeleteTopic && (
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item is-danger"
              onMouseEnter={scheduleCloseSub}
              onClick={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                onClose();
                onDeleteTopic(topic);
              }}
            >
              <Trash2 size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">
                {confirmDelete ? L("再次点击确认彻底删除", "Click again to delete permanently") : L("彻底删除", "Delete permanently")}
              </span>
            </button>
          )}
        </div>
      </div>

      {subOpen && (
        <div
          ref={subRef}
          className="topic-ctx-submenu"
          role="menu"
          aria-label={L("复制子菜单", "Copy submenu")}
          style={{
            left: subPos?.left ?? menu.x + 190,
            top: subPos?.top ?? menu.y,
            visibility: subPos ? "visible" : "hidden",
          }}
          onMouseEnter={openSubImmediate}
          onMouseLeave={scheduleCloseSub}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className="topic-ctx-group">
            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onClick={() => handleCopy(buildTopicDeepLink(topic.id), L("已复制话题链接", "Topic link copied"))}
            >
              <Link2 size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("复制话题链接", "Copy topic link")}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              className="topic-ctx-item"
              onClick={() =>
                handleCopy(
                  buildTopicMarkdownLink(topic.id, topic.title),
                  L("已复制 Markdown 链接", "Markdown link copied"),
                )
              }
            >
              <FileCode2 size={14} className="topic-ctx-ico" />
              <span className="topic-ctx-label">{L("复制为 Markdown", "Copy as Markdown")}</span>
            </button>

            {primaryProjectPath && (
              <button
                type="button"
                role="menuitem"
                className="topic-ctx-item"
                title={primaryProjectPath}
                onClick={() => handleCopy(primaryProjectPath, L("已复制工作目录", "Working directory copied"))}
              >
                <Folder size={14} className="topic-ctx-ico" />
                <span className="topic-ctx-label">{L("复制工作目录", "Copy directory path")}</span>
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );

  return typeof document !== "undefined" ? createPortal(portalContent, document.body) : null;
}

export function TopicContextToast({
  toast,
}: {
  toast: { text: string; isError?: boolean; action?: { label: string; onClick: () => void } } | null;
}) {
  if (!toast || typeof document === "undefined") return null;
  return createPortal(
    <div
      className={`topic-ctx-toast${toast.isError ? " is-error" : ""}${toast.action ? " has-action" : ""}`}
      role="status"
      aria-live="polite"
    >
      <span>{toast.text}</span>
      {toast.action && (
        <button type="button" className="archive-toast-undo" onClick={toast.action.onClick}>
          {toast.action.label}
        </button>
      )}
    </div>,
    document.body,
  );
}
