import {
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  FilePlus,
  FolderPlus,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { RefreshSpinner } from "../WorkingIndicator";
import type { SortMode } from "./sceneUtils";

export function SceneFilesSubbar({
  sortMode,
  onSortModeChange,
  showHidden,
  onToggleShowHidden,
  hasProjects,
  refreshing,
  onStartInlineCreate,
  onRefresh,
}: {
  sortMode: SortMode;
  onSortModeChange: (mode: SortMode) => void;
  showHidden: boolean;
  onToggleShowHidden: () => void;
  hasProjects: boolean;
  refreshing: boolean;
  onStartInlineCreate: (isDir: boolean) => void;
  onRefresh: () => void;
}) {
  const { L } = useI18n();
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortMenuRef = useRef<HTMLDivElement>(null);

  const sortLabels: Record<SortMode, string> = {
    name: L("名称", "Name"),
    modified: L("修改时间", "Modified"),
    type: L("类型", "Type"),
  };

  useEffect(() => {
    if (!sortMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (sortMenuRef.current && !sortMenuRef.current.contains(e.target as Node)) {
        setSortMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSortMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [sortMenuOpen]);

  return (
    <div className="scene-subbar">
      <div className="scene-sort-wrap" ref={sortMenuRef}>
        <button
          type="button"
          className={`scene-sort-btn${sortMenuOpen ? " is-open" : ""}`}
          onClick={() => setSortMenuOpen((v) => !v)}
          aria-haspopup="menu"
          aria-expanded={sortMenuOpen}
        >
          <span>{sortLabels[sortMode]}</span>
          <ChevronDown size={13} strokeWidth={1.8} />
        </button>
        {sortMenuOpen && (
          <div className="scene-sort-menu" role="menu">
            {(["name", "modified", "type"] as SortMode[]).map((mode) => (
              <button
                key={mode}
                type="button"
                role="menuitemradio"
                aria-checked={sortMode === mode}
                className={`scene-sort-item${sortMode === mode ? " is-active" : ""}`}
                onClick={() => {
                  onSortModeChange(mode);
                  setSortMenuOpen(false);
                }}
              >
                <span>{sortLabels[mode]}</span>
                {sortMode === mode && <Check size={13} strokeWidth={2.2} />}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="scene-actions">
        <button
          type="button"
          className="scene-act-btn"
          title={L("新建文件", "New file")}
          aria-label={L("新建文件", "New file")}
          disabled={!hasProjects}
          onClick={() => onStartInlineCreate(false)}
        >
          <FilePlus size={15} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          className="scene-act-btn"
          title={L("新建文件夹", "New folder")}
          aria-label={L("新建文件夹", "New folder")}
          disabled={!hasProjects}
          onClick={() => onStartInlineCreate(true)}
        >
          <FolderPlus size={15} strokeWidth={1.7} />
        </button>
        <button
          type="button"
          className={`scene-act-btn${showHidden ? " is-active" : ""}`}
          title={
            showHidden
              ? L("隐藏点文件与忽略目录", "Hide dotfiles and ignored folders")
              : L("显示隐藏文件", "Show hidden files")
          }
          aria-label={
            showHidden
              ? L("隐藏点文件与忽略目录", "Hide dotfiles and ignored folders")
              : L("显示隐藏文件", "Show hidden files")
          }
          aria-pressed={showHidden}
          onClick={onToggleShowHidden}
        >
          {showHidden ? (
            <Eye size={15} strokeWidth={1.7} />
          ) : (
            <EyeOff size={15} strokeWidth={1.7} />
          )}
        </button>
        <button
          type="button"
          className="scene-act-btn"
          title={L("刷新文件树", "Refresh file tree")}
          aria-label={L("刷新文件树", "Refresh file tree")}
          onClick={onRefresh}
        >
          <RefreshSpinner active={refreshing} size={14} strokeWidth={1.7} />
        </button>
      </div>
    </div>
  );
}
