import { GitBranch } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api,
  type GitRepoStatus,
  type Project,
  type Topic,
  type TreeListing,
  type Work,
} from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { WorkbenchTab } from "../lib/workbenchTabs";
import type { CenterTab } from "./CenterTabViewer";
import { shortenHomePath } from "./FolderPickerPopover";
import { SceneFilesSubbar } from "./scene/SceneFilesSubbar";
import { SceneFilesBody } from "./scene/SceneFilesTab";
import {
  readInitialShowHidden,
  type PanelTab,
  type SortMode,
} from "./scene/sceneUtils";
import { SceneWorkbenchHeader } from "./scene/SceneWorkbenchHeader";
import { SceneChangesList, SceneWorksList } from "./scene/SceneWorksAndChanges";
import { useSceneFiles } from "./scene/useSceneFiles";
import { SearchField } from "./SearchField";
import { RefreshSpinner } from "./WorkingIndicator";
import { type BrowsingWorktree } from "./WorktreePopover";
import "./ScenePanel.css";

interface ScenePanelProps {
  topic: Topic;
  projects: Project[];
  topicWorks: Work[];
  watchClientId: string;
  fsReconnectTick: number;
  subscribeFSTree: (listener: (listing: TreeListing) => void) => () => void;
  refPickerOpen: boolean;
  onRefPickerOpenChange: (open: boolean) => void;
  onAttachRefProject: (projectId: string) => Promise<void>;
  onAttachRefPath: (dirPath: string) => Promise<void>;
  onRemoveProject: (projectId: string) => Promise<void>;
  onSetPrimaryProject: (projectId: string) => Promise<void>;
  onClose: () => void;
  workbenchTabs: WorkbenchTab[];
  activeWorkbenchTabId?: string;
  activeTabContent: ReactNode;
  onSelectWorkbenchTab: (id?: string) => void;
  onNewBrowser?: () => void;
  onCloseWorkbenchTab: (id: string) => void;
  onPinWorkbenchTab: (id: string) => void;
  expanded?: boolean;
  onToggleExpanded?: () => void;
  revealTarget?: { path: string; seq: number } | null;
  browseWorktree?: BrowsingWorktree | null;
  onResetBrowseWorktree?: () => void;
  onOpenFile: (fileRef: string) => void;
  onOpenDiff: (tab: CenterTab) => void;
  onQuoteFile: (refText: string) => void;
  onOpenWork: (workId: string, version?: number) => void;
  width?: number;
  resizer?: ReactNode;
}

export function ScenePanel({
  topic,
  projects,
  topicWorks,
  watchClientId,
  fsReconnectTick,
  subscribeFSTree,
  refPickerOpen,
  onRefPickerOpenChange,
  onAttachRefProject,
  onAttachRefPath,
  onRemoveProject,
  onSetPrimaryProject,
  onClose,
  workbenchTabs,
  activeWorkbenchTabId,
  activeTabContent,
  onSelectWorkbenchTab,
  onNewBrowser,
  onCloseWorkbenchTab,
  onPinWorkbenchTab,
  expanded = false,
  onToggleExpanded,
  revealTarget,
  browseWorktree,
  onResetBrowseWorktree,
  onOpenFile,
  onOpenDiff,
  onQuoteFile,
  onOpenWork,
  width,
  resizer,
}: ScenePanelProps) {
  const { L } = useI18n();
  const [panelTab, setPanelTab] = useState<PanelTab>("files");
  const [sortMode, setSortMode] = useState<SortMode>("name");
  const [showHidden, setShowHidden] = useState<boolean>(readInitialShowHidden);
  const [searchQuery, setSearchQuery] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [gitState, setGitState] = useState<{
    topicId: string;
    repos: GitRepoStatus[];
    loading: boolean;
    loaded: boolean;
    error: string | null;
  }>({ topicId: "", repos: [], loading: false, loaded: false, error: null });

  const sceneBodyRef = useRef<HTMLDivElement>(null);
  const gitRequestSeqRef = useRef(0);

  const openTabIds = useMemo(() => new Set(workbenchTabs.map((t) => t.id)), [workbenchTabs]);
  const openFilePaths = useMemo(() => {
    const paths = new Set<string>();
    for (const t of workbenchTabs) {
      if (t.kind === "file" && t.canonicalPath) paths.add(t.canonicalPath);
    }
    return paths;
  }, [workbenchTabs]);

  const activeWorkbenchTab = useMemo(
    () =>
      activeWorkbenchTabId
        ? workbenchTabs.find((t) => t.id === activeWorkbenchTabId) ?? null
        : null,
    [workbenchTabs, activeWorkbenchTabId],
  );
  const activeTab = activeWorkbenchTab ? "viewer" : panelTab;
  const setActiveTab = (tab: PanelTab) => {
    if (activeWorkbenchTab) onSelectWorkbenchTab();
    setPanelTab(tab);
  };

  const effectiveProjects = useMemo<Project[]>(() => {
    if (browseWorktree) {
      return [
        {
          id: `wt:${browseWorktree.path}`,
          name: browseWorktree.dirName || browseWorktree.branch,
          path: browseWorktree.path,
          createdAt: "",
        },
      ];
    }
    return topic.projects;
  }, [browseWorktree, topic.projects]);

  useEffect(() => {
    try {
      localStorage.setItem("clowder-fs-show-hidden", showHidden ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [showHidden]);

  const switchToFiles = useCallback(() => setPanelTab("files"), []);
  const clearSearch = useCallback(() => setSearchQuery(""), []);
  const enableShowHidden = useCallback(() => setShowHidden(true), []);

  const files = useSceneFiles({
    topicId: topic.id,
    effectiveProjects,
    activeTab,
    searchQuery,
    showHidden,
    watchClientId,
    fsReconnectTick,
    subscribeFSTree,
    revealTarget,
    browseWorktree,
    sceneBodyRef,
    onSwitchToFiles: switchToFiles,
    onClearSearch: clearSearch,
    onEnableShowHidden: enableShowHidden,
    onOpenFile,
  });

  const loadChanges = useCallback(async () => {
    const topicId = topic.id;
    const seq = ++gitRequestSeqRef.current;
    setGitState((prev) =>
      prev.topicId === topicId
        ? { ...prev, loading: true, error: null }
        : { topicId, repos: [], loading: true, loaded: false, error: null },
    );
    try {
      const repos = await api.getTopicGitStatus(topicId);
      if (seq !== gitRequestSeqRef.current) return;
      setGitState({ topicId, repos, loading: false, loaded: true, error: null });
    } catch (e) {
      if (seq !== gitRequestSeqRef.current) return;
      setGitState({
        topicId,
        repos: [],
        loading: false,
        loaded: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }, [topic.id]);

  useEffect(() => {
    void loadChanges();
  }, [loadChanges, fsReconnectTick]);

  useEffect(() => {
    return () => {
      gitRequestSeqRef.current += 1;
    };
  }, []);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (activeTab === "files") {
        await files.refreshFiles();
      } else if (activeTab === "changes") {
        await loadChanges();
      }
    } finally {
      window.setTimeout(() => setRefreshing(false), 260);
    }
  }, [refreshing, activeTab, files.refreshFiles, loadChanges]);

  const attachedPaths = topic.projects.map((p) => p.path);
  const gitReady = gitState.topicId === topic.id;
  const gitRepos = gitReady ? gitState.repos : [];
  const gitLoading = gitReady ? gitState.loading : true;
  const gitLoaded = gitReady && gitState.loaded;
  const gitError = gitReady ? gitState.error : null;
  const changeRepos = gitRepos.filter(
    (repo) => repo.isGitRepo && (repo.files.length > 0 || Boolean(repo.error)),
  );
  const changeCount = changeRepos.reduce((sum, repo) => sum + repo.files.length, 0);
  const searchPlaceholder =
    activeTab === "files"
      ? L("搜索文件", "Search files")
      : activeTab === "changes"
        ? L("搜索更改", "Search changes")
        : L("搜索本话题作品", "Search topic works");

  const hasWorkbenchTabs = workbenchTabs.length > 0;
  const isViewingTab = Boolean(activeWorkbenchTab && activeTabContent);

  return (
    <aside
      className={`scene-col${hasWorkbenchTabs ? " has-wb-tabs" : ""}${expanded && isViewingTab ? " is-expanded" : ""}`}
      style={expanded && isViewingTab ? undefined : width !== undefined ? { width } : undefined}
    >
      {!(expanded && isViewingTab) && resizer}

      <SceneWorkbenchHeader
        topic={topic}
        projects={projects}
        attachedPaths={attachedPaths}
        workbenchTabs={workbenchTabs}
        activeWorkbenchTabId={activeWorkbenchTabId}
        activeWorkbenchTab={activeWorkbenchTab}
        activeTab={activeTab}
        isViewingTab={isViewingTab}
        topicWorksCount={topicWorks.length}
        changeCount={changeCount}
        refPickerOpen={refPickerOpen}
        expanded={expanded}
        onSelectWorkbenchTab={onSelectWorkbenchTab}
        onNewBrowser={onNewBrowser}
        onCloseWorkbenchTab={onCloseWorkbenchTab}
        onPinWorkbenchTab={onPinWorkbenchTab}
        onSelectPanelTab={setActiveTab}
        onLoadChanges={() => void loadChanges()}
        onRefPickerOpenChange={onRefPickerOpenChange}
        onAttachRefProject={onAttachRefProject}
        onAttachRefPath={onAttachRefPath}
        onToggleExpanded={onToggleExpanded}
        onClose={onClose}
      />

      {isViewingTab ? (
        activeTabContent
      ) : (
        <>
          {activeTab === "works" ? null : activeTab === "files" ? (
            <SceneFilesSubbar
              sortMode={sortMode}
              onSortModeChange={setSortMode}
              showHidden={showHidden}
              onToggleShowHidden={() => setShowHidden((v) => !v)}
              hasProjects={topic.projects.length > 0}
              refreshing={refreshing}
              onStartInlineCreate={files.startInlineCreate}
              onRefresh={() => void handleRefresh()}
            />
          ) : activeTab === "changes" ? (
            <div className="scene-subbar">
              <span className="scene-subbar-title">{L("工作区更改", "Workspace changes")}</span>
              <div className="scene-actions">
                <button
                  type="button"
                  className="scene-act-btn"
                  title={L("刷新更改", "Refresh changes")}
                  aria-label={L("刷新更改", "Refresh changes")}
                  onClick={() => void handleRefresh()}
                >
                  <RefreshSpinner active={refreshing || gitLoading} size={14} strokeWidth={1.7} />
                </button>
              </div>
            </div>
          ) : null}

          {activeTab === "files" && browseWorktree && (
            <div className="scene-wt-banner" title={shortenHomePath(browseWorktree.path)}>
              <span className="scene-wt-banner-branch">
                <GitBranch size={12.5} strokeWidth={1.9} />
                <span>{browseWorktree.branch}</span>
              </span>
              <button
                type="button"
                className="scene-wt-banner-reset"
                onClick={() => onResetBrowseWorktree?.()}
              >
                {L("回主仓", "Main repo")}
              </button>
            </div>
          )}

          <div className="scene-search-wrap">
            <SearchField
              variant="subtle"
              size="md"
              fullWidth
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={searchPlaceholder}
              ariaLabel={searchPlaceholder}
            />
          </div>

          <div className="scene-body" ref={sceneBodyRef}>
            {activeTab === "works" ? (
              <SceneWorksList
                topicWorks={topicWorks}
                searchQuery={searchQuery}
                onOpenWork={onOpenWork}
                onQuoteFile={onQuoteFile}
              />
            ) : activeTab === "changes" ? (
              <SceneChangesList
                changeRepos={changeRepos}
                gitLoading={gitLoading}
                gitLoaded={gitLoaded}
                gitError={gitError}
                searchQuery={searchQuery}
                openTabIds={openTabIds}
                onOpenDiff={onOpenDiff}
                onQuoteFile={onQuoteFile}
              />
            ) : (
              <SceneFilesBody
                effectiveProjects={effectiveProjects}
                searchQuery={searchQuery}
                searchResults={files.searchResults}
                searchLoading={files.searchLoading}
                searchTruncated={files.searchTruncated}
                showHidden={showHidden}
                sortMode={sortMode}
                openFilePaths={openFilePaths}
                selectedPath={files.selectedPath}
                expandedRepos={files.expandedRepos}
                expandedDirs={files.expandedDirs}
                treeCache={files.treeCache}
                loadingPaths={files.loadingPaths}
                treeErrors={files.treeErrors}
                creating={files.creating}
                createInputRef={files.createInputRef}
                onCreatingChange={files.setCreating}
                onSubmitInlineCreate={() => void files.submitInlineCreate()}
                onSelectPath={files.selectPath}
                onToggleDir={files.toggleDir}
                onToggleRepo={files.toggleRepo}
                onRevealDirInTree={files.revealDirInTree}
                onOpenFile={onOpenFile}
                onQuoteFile={onQuoteFile}
                onOpenRefPicker={() => onRefPickerOpenChange(true)}
                onSetPrimaryProject={onSetPrimaryProject}
                onRemoveProject={onRemoveProject}
              />
            )}
          </div>
        </>
      )}
    </aside>
  );
}
