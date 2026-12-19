import {
  Check,
  ChevronLeft,
  ChevronRight,
  Folder,
  FolderOpen,
  MessageSquare,
  Search,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, type DirListing, type Project } from "../lib/api";
import { isImeComposing } from "../lib/ime";
import { useI18n } from "../lib/i18n";
import "./FolderPickerPopover.css";

export function shortenHomePath(p: string): string {
  return p.replace(/^\/Users\/[^/]+/, "~").replace(/^\/home\/[^/]+/, "~");
}

interface FolderPickerPopoverProps {
  projects: Project[];
  selectedPaths: string[];
  disabledPaths?: string[];
  recentProjectIds?: string[];
  allowNone?: boolean;
  alignUp?: boolean;
  onSelectProject: (project: Project) => void | Promise<void>;
  onSelectPath: (dirPath: string) => void | Promise<void>;
  onSelectNone?: () => void;
  onClose: () => void;
}

type FlatOption =
  | { kind: "none" }
  | { kind: "project"; project: Project; disabled: boolean };

/**
 * Layered folder picker popover:
 * - Top: quiet filter input with ↑↓ ↵ keyboard navigation
 * - Middle: optional "纯对话（不关联目录）" row + "最近常用" / "全部已挂目录" grouping + right-aligned paths
 * - Bottom: full-width native OS folder picker (gracefully falls back to 2-view dir browser if unsupported)
 */
export function FolderPickerPopover({
  projects,
  selectedPaths,
  disabledPaths = [],
  recentProjectIds = [],
  allowNone = false,
  alignUp = false,
  onSelectProject,
  onSelectPath,
  onSelectNone,
  onClose,
}: FolderPickerPopoverProps) {
  const { L } = useI18n();
  const [query, setQuery] = useState("");
  const [picking, setPicking] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const [kbIndex, setKbIndex] = useState(-1);

  // Fallback in-app directory browser (only used when native OS picker is unavailable, e.g. headless/Linux)
  const [browseMode, setBrowseMode] = useState(false);
  const [dirListing, setDirListing] = useState<DirListing | null>(null);
  const [loadingDir, setLoadingDir] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        if (browseMode) {
          setBrowseMode(false);
          return;
        }
        onClose();
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [browseMode, onClose]);

  const disabledSet = useMemo(() => new Set(disabledPaths), [disabledPaths]);
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const showNoneRow = allowNone && Boolean(onSelectNone);
  const noneSelected = showNoneRow && selectedPaths.length === 0;

  const trimmedQuery = query.trim().toLowerCase();
  const filteredProjects = useMemo(() => {
    if (!trimmedQuery) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(trimmedQuery) ||
        p.path.toLowerCase().includes(trimmedQuery),
    );
  }, [projects, trimmedQuery]);

  const { recentProjects, otherProjects, hasRecentSplit } = useMemo(() => {
    if (trimmedQuery || recentProjectIds.length === 0) {
      return {
        recentProjects: [] as Project[],
        otherProjects: filteredProjects,
        hasRecentSplit: false,
      };
    }
    const recentSet = new Set(recentProjectIds);
    const byId = new Map(projects.map((p) => [p.id, p]));
    const recents = recentProjectIds
      .map((id) => byId.get(id))
      .filter((p): p is Project => Boolean(p));
    const others = projects.filter((p) => !recentSet.has(p.id));
    if (recents.length === 0 || others.length === 0) {
      return {
        recentProjects: [] as Project[],
        otherProjects: filteredProjects,
        hasRecentSplit: false,
      };
    }
    return {
      recentProjects: recents,
      otherProjects: others,
      hasRecentSplit: true,
    };
  }, [trimmedQuery, recentProjectIds, projects, filteredProjects]);

  const flatOptions = useMemo<FlatOption[]>(() => {
    const out: FlatOption[] = [];
    if (!trimmedQuery && showNoneRow) {
      out.push({ kind: "none" });
    }
    const ordered = hasRecentSplit
      ? [...recentProjects, ...otherProjects]
      : filteredProjects;
    for (const p of ordered) {
      out.push({ kind: "project", project: p, disabled: disabledSet.has(p.path) });
    }
    return out;
  }, [
    trimmedQuery,
    showNoneRow,
    hasRecentSplit,
    recentProjects,
    otherProjects,
    filteredProjects,
    disabledSet,
  ]);

  useEffect(() => {
    if (kbIndex < 0 || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>(
      `[data-fp-idx="${kbIndex}"]`,
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [kbIndex]);

  const activateOption = async (opt: FlatOption) => {
    if (opt.kind === "none") {
      onSelectNone?.();
      onClose();
      return;
    }
    if (opt.disabled) return;
    await onSelectProject(opt.project);
    onClose();
  };

  const openFallbackBrowser = async (path?: string) => {
    setBrowseMode(true);
    setLoadingDir(true);
    setErrMsg("");
    try {
      setDirListing(await api.listDirs(path));
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingDir(false);
    }
  };

  const handleNativePick = async () => {
    if (picking) return;
    setPicking(true);
    setErrMsg("");
    try {
      const res = await api.pickFolder();
      if (res.unsupported) {
        await openFallbackBrowser();
        return;
      }
      if (res.canceled || !res.path) return;
      await onSelectPath(res.path);
      onClose();
    } catch (e) {
      setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setPicking(false);
    }
  };

  const indexMap = useMemo(() => {
    const map = new Map<string, number>();
    flatOptions.forEach((opt, i) => {
      map.set(opt.kind === "none" ? "__none__" : opt.project.id, i);
    });
    return map;
  }, [flatOptions]);

  const renderProjectRow = (p: Project) => {
    const isSelected = selectedSet.has(p.path);
    const isDisabled = disabledSet.has(p.path);
    const idx = indexMap.get(p.id) ?? -1;
    const isKb = idx >= 0 && idx === kbIndex;
    return (
      <button
        key={p.id}
        type="button"
        data-fp-idx={idx}
        className={`fp-menu-item${isSelected ? " is-selected" : ""}${isKb ? " is-kb" : ""}${isDisabled ? " is-disabled" : ""}`}
        disabled={isDisabled}
        onClick={() => void activateOption({ kind: "project", project: p, disabled: isDisabled })}
      >
        <Folder
          size={14}
          className={isSelected ? "fp-ico-accent" : "fp-ico"}
        />
        <span className="fp-item-text">
          <span className="fp-item-name">{p.name}</span>
          <span className="fp-item-sub" title={p.path}>
            {shortenHomePath(p.path)}
          </span>
        </span>
        {isDisabled ? (
          <span className="fp-item-state">{L("已挂", "Attached")}</span>
        ) : isSelected ? (
          <Check size={14} color="var(--blue)" strokeWidth={2.2} style={{ flexShrink: 0 }} />
        ) : null}
      </button>
    );
  };

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(e)) return;
    if (flatOptions.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setKbIndex((prev) => (prev < 0 ? 0 : (prev + 1) % flatOptions.length));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setKbIndex((prev) =>
        prev < 0 ? flatOptions.length - 1 : (prev - 1 + flatOptions.length) % flatOptions.length,
      );
    } else if (e.key === "Enter") {
      e.preventDefault();
      const targetIdx = kbIndex < 0 ? 0 : kbIndex;
      const opt = flatOptions[targetIdx];
      if (opt) void activateOption(opt);
    }
  };

  return (
    <div
      ref={rootRef}
      className={`fp-pop${alignUp ? " is-up" : ""}`}
      onClick={(e) => e.stopPropagation()}
    >
      {browseMode ? (
        <>
          <div className="fp-browse-head">
            <button
              type="button"
              className="fp-browse-back"
              title={L("返回上一级", "Up one level")}
              onClick={() => {
                if (dirListing?.parent) {
                  void openFallbackBrowser(dirListing.parent);
                } else {
                  setBrowseMode(false);
                }
              }}
            >
              <ChevronLeft size={14} />
              <span>{dirListing ? shortenHomePath(dirListing.path) : L("加载中…", "Loading…")}</span>
            </button>
            <button
              type="button"
              className="btn primary btn-sm"
              disabled={!dirListing?.path}
              onClick={async () => {
                if (!dirListing?.path) return;
                await onSelectPath(dirListing.path);
                onClose();
              }}
            >
              {L("选择此目录", "Select folder")}
            </button>
          </div>
          {errMsg && <div className="fp-err">{errMsg}</div>}
          <div className="fp-menu-list">
            {loadingDir ? (
              <div className="fp-empty">{L("正在读取目录…", "Loading folders…")}</div>
            ) : !dirListing || dirListing.dirs.length === 0 ? (
              <div className="fp-empty">{L("此目录下没有子文件夹", "No subfolders here")}</div>
            ) : (
              dirListing.dirs.map((d) => (
                <button
                  key={d.path}
                  type="button"
                  className="fp-menu-item"
                  onClick={() => void openFallbackBrowser(d.path)}
                >
                  <Folder size={14} className="fp-ico" />
                  <span className="fp-item-name">{d.name}</span>
                  <span style={{ flex: 1 }} />
                  <ChevronRight size={13} className="fp-ico-muted" />
                </button>
              ))
            )}
          </div>
        </>
      ) : (
        <>
          <div className="fp-search">
            <Search size={13} className="fp-ico-muted" />
            <input
              autoFocus
              value={query}
              onChange={(e) => {
                const val = e.target.value;
                setQuery(val);
                setKbIndex(val.trim() ? 0 : -1);
              }}
              onKeyDown={handleSearchKeyDown}
              placeholder={L("搜索目录名或路径…", "Filter by folder name or path…")}
              aria-label={L("筛选项目", "Filter projects")}
            />
            <span className="fp-kbd-hint" aria-hidden="true">
              ↑↓ ↵
            </span>
          </div>

          {errMsg && <div className="fp-err">{errMsg}</div>}

          <div className="fp-menu-list" ref={listRef}>
            {!trimmedQuery && showNoneRow && (
              <>
                <button
                  type="button"
                  data-fp-idx={indexMap.get("__none__")}
                  className={`fp-menu-item${noneSelected ? " is-selected" : ""}${
                    kbIndex === indexMap.get("__none__") ? " is-kb" : ""
                  }`}
                  onClick={() => void activateOption({ kind: "none" })}
                >
                  <MessageSquare
                    size={14}
                    className={noneSelected ? "fp-ico-accent" : "fp-ico"}
                  />
                  <span className="fp-item-text">
                    <span className="fp-item-name">{L("纯对话（不关联目录）", "Chat only (no folder)")}</span>
                    <span className="fp-item-sub">{L("自由问答", "General Q&A")}</span>
                  </span>
                  {noneSelected && (
                    <Check
                      size={14}
                      color="var(--blue)"
                      strokeWidth={2.2}
                      style={{ flexShrink: 0 }}
                    />
                  )}
                </button>
                <div className="fp-menu-sep" />
              </>
            )}

            {filteredProjects.length === 0 ? (
              <div className="fp-empty">
                {projects.length === 0
                  ? L("暂无已挂载项目，点下方选择本地目录", "No projects yet — pick a local folder below")
                  : L("没有匹配的目录，可从下方添加本地目录", "No matching folders — add a local folder below")}
              </div>
            ) : hasRecentSplit ? (
              <>
                <div className="fp-sec-label">
                  <span>{L("最近常用", "Recent")}</span>
                  <span>{recentProjects.length}</span>
                </div>
                {recentProjects.map(renderProjectRow)}
                <div className="fp-sec-label is-spaced">
                  <span>{L("全部已挂目录", "All projects")}</span>
                  <span>{otherProjects.length}</span>
                </div>
                {otherProjects.map(renderProjectRow)}
              </>
            ) : (
              filteredProjects.map(renderProjectRow)
            )}
          </div>

          <div className="fp-foot">
            <button
              type="button"
              className="fp-finder-action"
              disabled={picking}
              onClick={() => void handleNativePick()}
            >
              <FolderOpen size={13} />
              <span>
                {picking
                  ? L("正在打开目录选择器…", "Opening folder picker…")
                  : showNoneRow
                    ? L("添加其他本地目录…", "Add another local folder…")
                    : L("选择本地目录…", "Choose local folder…")}
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
