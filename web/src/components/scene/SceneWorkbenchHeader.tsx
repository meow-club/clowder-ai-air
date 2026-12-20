import {
  AppWindow,
  ChevronsLeft,
  ChevronsRight,
  FileDiff,
  Files,
  Globe,
  Layers,
  PanelRight,
  Pin,
  Plus,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef } from "react";
import type { Project, Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { isTabPinned, type WorkbenchTab } from "../../lib/workbenchTabs";
import { useFileActions } from "../FileContextMenu";
import { FileTypeIcon } from "../FileTypeIcon";
import { FolderPickerPopover } from "../FolderPickerPopover";
import type { PanelTab } from "./sceneUtils";

interface SceneWorkbenchHeaderProps {
  topic: Topic;
  projects: Project[];
  attachedPaths: string[];
  workbenchTabs: WorkbenchTab[];
  activeWorkbenchTabId?: string;
  activeWorkbenchTab: WorkbenchTab | null;
  activeTab: PanelTab | "viewer";
  isViewingTab: boolean;
  topicWorksCount: number;
  changeCount: number;
  refPickerOpen: boolean;
  expanded: boolean;
  onSelectWorkbenchTab: (id?: string) => void;
  onNewBrowser?: () => void;
  onCloseWorkbenchTab: (id: string) => void;
  onPinWorkbenchTab: (id: string) => void;
  onSelectPanelTab: (tab: PanelTab) => void;
  onLoadChanges: () => void;
  onRefPickerOpenChange: (open: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onToggleExpanded?: () => void;
  onClose: () => void;
}

export function SceneWorkbenchHeader({
  topic,
  projects,
  attachedPaths,
  workbenchTabs,
  activeWorkbenchTabId,
  activeWorkbenchTab,
  activeTab,
  isViewingTab,
  topicWorksCount,
  changeCount,
  refPickerOpen,
  expanded,
  onSelectWorkbenchTab,
  onNewBrowser,
  onCloseWorkbenchTab,
  onPinWorkbenchTab,
  onSelectPanelTab,
  onLoadChanges,
  onRefPickerOpenChange,
  onAttachRefProject,
  onAttachRefPath,
  onToggleExpanded,
  onClose,
}: SceneWorkbenchHeaderProps) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const tabStripRef = useRef<HTMLDivElement>(null);
  const sceneTabsRef = useRef<HTMLDivElement>(null);
  const hasWorkbenchTabs = workbenchTabs.length > 0;

  const revealActiveWorkbenchTab = useCallback(() => {
    const strip = tabStripRef.current;
    if (!strip) return;
    const activeEl = strip.querySelector<HTMLElement>(".wb-tab.is-active");
    if (!activeEl) return;
    const stripRect = strip.getBoundingClientRect();
    const tabRect = activeEl.getBoundingClientRect();
    if (tabRect.right > stripRect.right) {
      strip.scrollLeft += tabRect.right - stripRect.right;
    } else if (tabRect.left < stripRect.left) {
      strip.scrollLeft -= stripRect.left - tabRect.left;
    }
  }, []);

  useEffect(() => {
    if (!workbenchTabs.length || !tabStripRef.current) return;
    revealActiveWorkbenchTab();
    const strip = tabStripRef.current;
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => revealActiveWorkbenchTab());
    ro.observe(strip);
    return () => ro.disconnect();
  }, [activeWorkbenchTabId, workbenchTabs.length, topic.id, revealActiveWorkbenchTab]);

  useEffect(() => {
    const activeEl = sceneTabsRef.current?.querySelector(".scene-tab.is-active") as HTMLElement | null;
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  const focusWorkbenchTab = (tabId: string) => {
    const nodes = tabStripRef.current?.querySelectorAll<HTMLElement>("[data-wb-tab-id]");
    if (!nodes) return;
    for (const node of nodes) {
      if (node.dataset.wbTabId === tabId) {
        node.focus({ preventScroll: true });
        return;
      }
    }
  };

  const handleWorkbenchTabKeyDown = (
    e: React.KeyboardEvent<HTMLElement>,
    currentTabId: string,
  ) => {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelectWorkbenchTab(currentTabId);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    e.preventDefault();
    const ids = workbenchTabs.map((t) => t.id);
    const currentIdx = ids.indexOf(currentTabId);
    if (currentIdx < 0) return;
    let nextIdx = currentIdx;
    if (e.key === "ArrowLeft") nextIdx = (currentIdx - 1 + ids.length) % ids.length;
    else if (e.key === "ArrowRight") nextIdx = (currentIdx + 1) % ids.length;
    else if (e.key === "Home") nextIdx = 0;
    else nextIdx = ids.length - 1;
    const nextId = ids[nextIdx];
    onSelectWorkbenchTab(nextId);
    focusWorkbenchTab(nextId);
  };

  return (
    <div
      className="scene-head"
      data-native-tooltip={activeWorkbenchTab?.kind === "browser" || undefined}
    >
      {hasWorkbenchTabs ? (
        <>
          <div
            className="wb-tabs"
            ref={tabStripRef}
            role="tablist"
            aria-label={L("已打开的工作台标签", "Open workbench tabs")}
            onWheel={(event) => {
              if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
                event.currentTarget.scrollLeft += event.deltaY;
              }
            }}
          >
            {workbenchTabs.map((tab, idx) => {
              const isActive = activeWorkbenchTabId === tab.id;
              const isTabFocusable = isActive || (!activeWorkbenchTabId && idx === 0);
              const pinned = isTabPinned(tab);
              const fullTooltip =
                tab.kind === "diff"
                  ? L(
                      `${tab.repoName}/${tab.relPath}（Git 更改）`,
                      `${tab.repoName}/${tab.relPath} (Git changes)`,
                    )
                  : tab.kind === "file"
                    ? tab.fileRef
                    : tab.kind === "work"
                      ? L(
                          `作品 · ${tab.title}${tab.version ? ` v${tab.version}` : ""}`,
                          `Work · ${tab.title}${tab.version ? ` v${tab.version}` : ""}`,
                        )
                      : L(`交互视图 · ${tab.title}`, `Interactive view · ${tab.title}`);
              return (
                <div
                  key={tab.id}
                  role="tab"
                  tabIndex={isTabFocusable ? 0 : -1}
                  aria-selected={isActive}
                  data-wb-tab-id={tab.id}
                  className={`wb-tab${isActive ? " is-active" : ""}${pinned ? " is-pinned" : ""}`}
                  data-native-tooltip={tab.kind === "browser" || undefined}
                  title={tab.kind === "browser" ? tab.url || tab.title : fullTooltip}
                  onClick={() => onSelectWorkbenchTab(tab.id)}
                  onContextMenu={(e) => {
                    if (tab.kind !== "file" && tab.kind !== "diff") return;
                    const targetRef =
                      tab.kind === "diff"
                        ? `${tab.repoPath.replace(/[\\/]+$/, "")}/${tab.relPath}`
                        : tab.fileRef;
                    fileActions?.openContextMenu(e, {
                      fileRef: targetRef,
                      label: tab.title,
                      hideOpenInTab: isActive && tab.kind === "file",
                    });
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      if (!pinned) onCloseWorkbenchTab(tab.id);
                    }
                  }}
                  onKeyDown={(e) => handleWorkbenchTabKeyDown(e, tab.id)}
                >
                  {tab.kind === "browser" ? (
                    <Globe size={14} className="wb-tab-ico" />
                  ) : tab.kind === "diff" ? (
                    <FileDiff size={13.5} strokeWidth={1.85} className="wb-tab-ico is-diff" />
                  ) : tab.kind === "work" ? (
                    <Layers size={13.5} strokeWidth={1.85} className="wb-tab-ico is-work" />
                  ) : tab.kind === "visual" ? (
                    <AppWindow size={13.5} strokeWidth={1.85} className="wb-tab-ico is-visual" />
                  ) : (
                    <FileTypeIcon name={tab.title} size={14} />
                  )}
                  <span className="wb-tab-name">{tab.title}</span>
                  <button
                    type="button"
                    className={`wb-tab-btn${pinned ? " is-pinned" : ""}`}
                    data-native-tooltip={tab.kind === "browser" || undefined}
                    title={pinned ? L("取消固定", "Unpin") : L("固定标签", "Pin tab")}
                    aria-label={
                      pinned
                        ? L(`取消固定 ${tab.title}`, `Unpin ${tab.title}`)
                        : L(`固定 ${tab.title}`, `Pin ${tab.title}`)
                    }
                    aria-pressed={pinned}
                    onAuxClick={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      onPinWorkbenchTab(tab.id);
                    }}
                  >
                    <Pin size={11} fill={pinned ? "currentColor" : "none"} />
                  </button>
                  {!pinned && (
                    <button
                      type="button"
                      className="wb-tab-btn"
                      data-native-tooltip={tab.kind === "browser" || undefined}
                      title={L("关闭标签", "Close tab")}
                      aria-label={L(`关闭 ${tab.title}`, `Close ${tab.title}`)}
                      onAuxClick={(e) => e.stopPropagation()}
                      onClick={(e) => {
                        e.stopPropagation();
                        onCloseWorkbenchTab(tab.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
          {onNewBrowser && (
            <button
              data-native-tooltip
              className="scene-nav-btn"
              onClick={onNewBrowser}
              title={L("新建网页", "New browser tab")}
            >
              <Plus size={15} />
            </button>
          )}
          <span className="scene-head-sep" aria-hidden="true" />
          <div
            className="scene-nav-compact"
            ref={sceneTabsRef}
            role="tablist"
            aria-label={L("工作台面板", "Workbench panels")}
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "files"}
              className={`scene-nav-btn${activeTab === "files" ? " is-active" : ""}`}
              title={L("文件", "Files")}
              aria-label={L("文件", "Files")}
              onClick={() => onSelectPanelTab("files")}
            >
              <Files size={14} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "works"}
              className={`scene-nav-btn${activeTab === "works" ? " is-active" : ""}`}
              title={
                topicWorksCount > 0
                  ? L(`作品（${topicWorksCount}）`, `Works (${topicWorksCount})`)
                  : L("作品", "Works")
              }
              aria-label={
                topicWorksCount > 0
                  ? L(`作品（${topicWorksCount}）`, `Works (${topicWorksCount})`)
                  : L("作品", "Works")
              }
              onClick={() => onSelectPanelTab("works")}
            >
              <Layers size={14} strokeWidth={1.8} />
              {topicWorksCount > 0 && <span className="scene-nav-badge">{topicWorksCount}</span>}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "changes"}
              className={`scene-nav-btn${activeTab === "changes" ? " is-active" : ""}`}
              title={
                changeCount > 0
                  ? L(`更改（${changeCount}）`, `Changes (${changeCount})`)
                  : L("更改", "Changes")
              }
              aria-label={
                changeCount > 0
                  ? L(`更改（${changeCount}）`, `Changes (${changeCount})`)
                  : L("更改", "Changes")
              }
              onClick={() => {
                onSelectPanelTab("changes");
                if (activeTab !== "changes") onLoadChanges();
              }}
            >
              <FileDiff size={14} strokeWidth={1.8} />
              {changeCount > 0 && <span className="scene-nav-badge">{changeCount}</span>}
            </button>
            {!isViewingTab && (
              <button
                type="button"
                className={`scene-head-plus${refPickerOpen ? " is-active" : ""}`}
                title={
                  topic.projects.length === 0
                    ? L("挂载工作目录", "Attach workspace folder")
                    : L("附挂参考目录", "Attach reference folder")
                }
                aria-label={
                  topic.projects.length === 0
                    ? L("挂载工作目录", "Attach workspace folder")
                    : L("附挂参考目录", "Attach reference folder")
                }
                onClick={() => onRefPickerOpenChange(!refPickerOpen)}
              >
                <Plus size={15} strokeWidth={1.8} />
              </button>
            )}
          </div>
        </>
      ) : (
        <div
          className="scene-tabs"
          ref={sceneTabsRef}
          role="tablist"
          aria-label={L("右侧面板", "Right panel")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "files"}
            className={`scene-tab${activeTab === "files" ? " is-active" : ""}`}
            onClick={() => onSelectPanelTab("files")}
          >
            <Files size={14} strokeWidth={1.8} />
            <span>{L("文件", "Files")}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "works"}
            className={`scene-tab${activeTab === "works" ? " is-active" : ""}`}
            onClick={() => onSelectPanelTab("works")}
          >
            <Layers size={14} strokeWidth={1.8} />
            <span>{L("作品", "Works")}</span>
            {topicWorksCount > 0 && <span className="scene-tab-count">{topicWorksCount}</span>}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "changes"}
            className={`scene-tab${activeTab === "changes" ? " is-active" : ""}`}
            onClick={() => {
              onSelectPanelTab("changes");
              if (activeTab !== "changes") onLoadChanges();
            }}
          >
            <FileDiff size={14} strokeWidth={1.8} />
            <span>{L("更改", "Changes")}</span>
            {changeCount > 0 && <span className="scene-tab-count">{changeCount}</span>}
          </button>
          <button
            type="button"
            className={`scene-head-plus${refPickerOpen ? " is-active" : ""}`}
            title={
              topic.projects.length === 0
                ? L("挂载工作目录", "Attach workspace folder")
                : L("附挂参考目录", "Attach reference folder")
            }
            aria-label={
              topic.projects.length === 0
                ? L("挂载工作目录", "Attach workspace folder")
                : L("附挂参考目录", "Attach reference folder")
            }
            onClick={() => onRefPickerOpenChange(!refPickerOpen)}
          >
            <Plus size={15} strokeWidth={1.8} />
          </button>
        </div>
      )}

      <div className="scene-head-win">
        {isViewingTab && onToggleExpanded && (
          <button
            type="button"
            className={`icon-btn${expanded ? " is-active" : ""}`}
            title={expanded ? L("还原分栏视图（Esc）", "Restore split view (Esc)") : L("展开占满工作区", "Expand panel")}
            aria-label={expanded ? L("还原分栏视图", "Restore split view") : L("展开占满工作区", "Expand panel")}
            aria-pressed={expanded}
            onClick={onToggleExpanded}
          >
            {expanded ? (
              <ChevronsRight size={15} strokeWidth={1.8} />
            ) : (
              <ChevronsLeft size={15} strokeWidth={1.8} />
            )}
          </button>
        )}

        <button
          type="button"
          className="icon-btn"
          title={L("收起工作台", "Collapse panel")}
          aria-label={L("收起工作台", "Collapse panel")}
          onClick={onClose}
        >
          <PanelRight size={15} strokeWidth={1.7} />
        </button>
      </div>

      {refPickerOpen && (
        <FolderPickerPopover
          projects={projects}
          selectedPaths={attachedPaths}
          disabledPaths={attachedPaths}
          onSelectProject={async (p) => {
            await onAttachRefProject(p.id);
          }}
          onSelectPath={async (dirPath) => {
            await onAttachRefPath(dirPath);
          }}
          onClose={() => onRefPickerOpenChange(false)}
        />
      )}
    </div>
  );
}
