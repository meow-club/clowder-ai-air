import {
  AppWindow,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  Eye,
  EyeOff,
  FileDiff,
  FilePlus,
  Files,
  Folder,
  FolderPlus,
  GitBranch,
  Globe,
  Layers,
  MessageSquareQuote,
  PanelRight,
  Pin,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  api,
  type FSSearchHit,
  type GitRepoStatus,
  type Project,
  type Topic,
  type TreeEntry,
  type TreeListing,
  type Work,
} from "../lib/api";
import {
  matchProjectRelativePath,
  parentDirOfPath,
} from "../lib/fileRef";
import { useI18n } from "../lib/i18n";
import { isTabPinned, type WorkbenchTab } from "../lib/workbenchTabs";
import { isImeComposing } from "../lib/ime";
import { formatWorkToken } from "../lib/works";
import { makeDiffCenterTab, type CenterTab } from "./CenterTabViewer";
import { CLOWDER_FILE_REF_MIME } from "./Composer";
import { useFileActions } from "./FileContextMenu";
import { FileTypeIcon } from "./FileTypeIcon";
import { FolderPickerPopover, shortenHomePath } from "./FolderPickerPopover";
import { formatRelativeWorkTime, getWorkKindLabel } from "./WorkPreviewSurface";
import { type BrowsingWorktree } from "./WorktreePopover";
import "./ScenePanel.css";

type PanelTab = "files" | "works" | "changes";
type SortMode = "name" | "modified" | "type";

function readInitialShowHidden(): boolean {
  try {
    return localStorage.getItem("clowder-fs-show-hidden") === "1";
  } catch {
    return false;
  }
}

function fileExtOf(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  return dot > 0 ? lower.slice(dot + 1) : "";
}

function splitRelPath(relPath: string): { fileName: string; dirPart: string } {
  const norm = relPath.replace(/\\/g, "/");
  const idx = norm.lastIndexOf("/");
  if (idx < 0) return { fileName: norm, dirPart: "" };
  return { fileName: norm.slice(idx + 1), dirPart: norm.slice(0, idx) };
}

function normalizeForCompare(p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/\/+$/, "");
  // Windows drive-letter or UNC paths are case-insensitive.
  if (/^[A-Za-z]:\//.test(norm) || /^[A-Za-z]:$/.test(norm) || norm.startsWith("//")) {
    return norm.toLowerCase();
  }
  return norm;
}

function isPathUnderRoot(targetPath: string, rootPath: string): boolean {
  const normTarget = normalizeForCompare(targetPath);
  const normRoot = normalizeForCompare(rootPath);
  return normTarget === normRoot || normTarget.startsWith(`${normRoot}/`);
}

function relativeToRoot(targetPath: string, rootPath: string, fallback: string): string {
  const normTarget = targetPath.replace(/\\/g, "/");
  const normRoot = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  const cmpTarget = normalizeForCompare(targetPath);
  const cmpRoot = normalizeForCompare(rootPath);
  if (cmpTarget.startsWith(`${cmpRoot}/`)) {
    return normTarget.slice(normRoot.length + 1);
  }
  return fallback;
}

function sortEntries(entries: TreeEntry[], mode: SortMode): TreeEntry[] {
  return [...entries].sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (mode === "modified") {
      const diff = (b.modTime ?? 0) - (a.modTime ?? 0);
      if (diff !== 0) return diff;
    } else if (mode === "type" && !a.isDir && !b.isDir) {
      const extCmp = fileExtOf(a.name).localeCompare(fileExtOf(b.name));
      if (extCmp !== 0) return extCmp;
    }
    return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
}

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
  const { L, resolvedLocale } = useI18n();
  const fileActions = useFileActions();
  const sortLabels: Record<SortMode, string> = {
    name: L("名称", "Name"),
    modified: L("修改时间", "Modified"),
    type: L("类型", "Type"),
  };
  const openTabIds = useMemo(() => new Set(workbenchTabs.map((t) => t.id)), [workbenchTabs]);
  const openFilePaths = useMemo(() => {
    const paths = new Set<string>();
    for (const t of workbenchTabs) {
      if (t.kind === "file" && t.canonicalPath) paths.add(t.canonicalPath);
    }
    return paths;
  }, [workbenchTabs]);
  const [panelTab, setPanelTab] = useState<PanelTab>("files");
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
  const tabStripRef = useRef<HTMLDivElement>(null);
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
    if (
      e.key !== "ArrowLeft" &&
      e.key !== "ArrowRight" &&
      e.key !== "Home" &&
      e.key !== "End"
    ) {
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
  const [sortMode, setSortMode] = useState<SortMode>("name");
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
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

  const [expandedRepos, setExpandedRepos] = useState<Record<string, boolean>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [treeCache, setTreeCache] = useState<Record<string, TreeEntry[]>>({});
  const [loadingPaths, setLoadingPaths] = useState<Record<string, boolean>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string>>({});
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [selectedIsDir, setSelectedIsDir] = useState(false);

  // Inline create state
  const [creating, setCreating] = useState<{
    parentPath: string;
    isDir: boolean;
  } | null>(null);
  const [createName, setCreateName] = useState("");
  const [createError, setCreateError] = useState("");
  const [createBusy, setCreateBusy] = useState(false);
  const createInputRef = useRef<HTMLInputElement>(null);

  // File search state
  const [searchResults, setSearchResults] = useState<FSSearchHit[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchTruncated, setSearchTruncated] = useState(false);

  const sortMenuRef = useRef<HTMLDivElement>(null);
  const sceneTabsRef = useRef<HTMLDivElement>(null);
  const sceneBodyRef = useRef<HTMLDivElement>(null);
  const gitRequestSeqRef = useRef(0);
  const pendingScrollPathRef = useRef<string | null>(null);
  const treeCacheRef = useRef(treeCache);
  treeCacheRef.current = treeCache;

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

  // Switch straight to Files tab when picking a worktree to browse.
  useEffect(() => {
    if (browseWorktree) {
      setPanelTab("files");
      setSearchQuery("");
      setSelectedPath(null);
      setSelectedIsDir(false);
    }
  }, [browseWorktree?.path]);

  // Reset transient topic-local states when switching topics.
  useEffect(() => {
    setSearchQuery("");
    setSelectedPath(null);
    setSelectedIsDir(false);
    setCreating(null);
    setCreateName("");
    setCreateError("");
  }, [topic.id]);

  // Persist hidden-files preference.
  useEffect(() => {
    try {
      localStorage.setItem("clowder-fs-show-hidden", showHidden ? "1" : "0");
    } catch {
      // ignore storage errors
    }
  }, [showHidden]);

  // Close sort dropdown on outside click or Escape.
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

  // Focus inline create input when opened.
  useEffect(() => {
    if (creating) {
      createInputRef.current?.focus();
    }
  }, [creating]);

  const applyTreeListings = useCallback((listings: TreeListing[]) => {
    if (listings.length === 0) return;
    setTreeCache((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const listing of listings) {
        if (!listing.error) {
          next[listing.path] = listing.entries;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setTreeErrors((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const listing of listings) {
        if (listing.error) {
          if (next[listing.path] !== listing.error) {
            next[listing.path] = listing.error;
            changed = true;
          }
        } else if (next[listing.path]) {
          delete next[listing.path];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  // Subscribe to real-time directory diffs pushed over the topic SSE stream.
  useEffect(() => {
    return subscribeFSTree((listing) => {
      applyTreeListings([listing]);
    });
  }, [subscribeFSTree, applyTreeListings]);

  // Compute deterministic list of currently visible directories to watch.
  const watchedDirs = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    const walk = (dirPath: string) => {
      if (!dirPath || seen.has(dirPath)) return;
      seen.add(dirPath);
      out.push(dirPath);
      const entries = treeCache[dirPath];
      if (!entries) return;
      for (const entry of entries) {
        if (entry.isDir && expandedDirs[entry.path]) {
          walk(entry.path);
        }
      }
    };
    for (const p of effectiveProjects) {
      if (expandedRepos[p.path] !== false) {
        walk(p.path);
      }
    }
    out.sort();
    return out;
  }, [effectiveProjects, expandedRepos, expandedDirs, treeCache]);

  const watchedDirsKey = watchedDirs.join("\0");

  // Register OS-level directory watches and receive atomic initial snapshots.
  useEffect(() => {
    if (!watchClientId) return;
    const paths = watchedDirsKey ? watchedDirsKey.split("\0") : [];
    let cancelled = false;

    const uncached = paths.filter((p) => !treeCacheRef.current[p]);
    if (uncached.length > 0) {
      setLoadingPaths((prev) => {
        const next = { ...prev };
        for (const p of uncached) next[p] = true;
        return next;
      });
    }

    void api
      .setTopicFSWatch(topic.id, watchClientId, paths)
      .then((trees) => {
        if (cancelled) return;
        applyTreeListings(Object.values(trees));
      })
      .catch((e) => {
        if (cancelled) return;
        const msg = e instanceof Error ? e.message : String(e);
        setTreeErrors((prev) => {
          const next = { ...prev };
          for (const p of uncached) {
            if (!treeCacheRef.current[p]) next[p] = msg;
          }
          return next;
        });
      })
      .finally(() => {
        if (uncached.length === 0) return;
        setLoadingPaths((prev) => {
          const next = { ...prev };
          for (const p of uncached) delete next[p];
          return next;
        });
      });

    return () => {
      cancelled = true;
    };
  }, [topic.id, watchClientId, watchedDirsKey, fsReconnectTick, applyTreeListings]);

  // Release watches immediately when the file panel collapses or switches client.
  useEffect(() => {
    if (!watchClientId) return;
    const tid = topic.id;
    const cid = watchClientId;
    return () => {
      void api.setTopicFSWatch(tid, cid, []).catch(() => {
        // ignore teardown errors
      });
    };
  }, [topic.id, watchClientId]);

  // Debounced backend search in Files tab.
  useEffect(() => {
    if (activeTab !== "files") return;
    const q = searchQuery.trim();
    if (!q || effectiveProjects.length === 0) {
      setSearchResults([]);
      setSearchTruncated(false);
      setSearchLoading(false);
      return;
    }

    let cancelled = false;
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .searchTopicFS(topic.id, q, showHidden, browseWorktree?.path)
        .then((res) => {
          if (cancelled) return;
          setSearchResults(res.results);
          setSearchTruncated(Boolean(res.truncated));
        })
        .catch(() => {
          if (!cancelled) setSearchResults([]);
        })
        .finally(() => {
          if (!cancelled) setSearchLoading(false);
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [activeTab, searchQuery, showHidden, topic.id, effectiveProjects.length, browseWorktree?.path]);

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

  useEffect(() => {
    const activeEl = sceneTabsRef.current?.querySelector(".scene-tab.is-active") as HTMLElement | null;
    activeEl?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [activeTab]);

  const handleRefresh = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (activeTab === "files") {
        const paths = watchedDirsKey ? watchedDirsKey.split("\0") : [];
        if (watchClientId && paths.length > 0) {
          const trees = await api.setTopicFSWatch(topic.id, watchClientId, paths);
          applyTreeListings(Object.values(trees));
        }
      } else if (activeTab === "changes") {
        await loadChanges();
      }
    } finally {
      window.setTimeout(() => setRefreshing(false), 260);
    }
  }, [
    refreshing,
    activeTab,
    watchedDirsKey,
    watchClientId,
    topic.id,
    applyTreeListings,
    loadChanges,
  ]);

  // Reveal and highlight a requested file/folder path in the tree.
  useEffect(() => {
    if (!revealTarget?.path) return;
    const matched = matchProjectRelativePath(revealTarget.path, effectiveProjects);
    if (!matched) return;
    setPanelTab("files");
    setSearchQuery("");
    setExpandedRepos((prev) => ({ ...prev, [matched.project.path]: true }));

    const sep = matched.project.path.includes("\\") && !matched.project.path.includes("/") ? "\\" : "/";
    const parts = matched.relPath.split("/").filter(Boolean);
    const dirsToOpen: Record<string, boolean> = {};
    let acc = matched.project.path.replace(/[\\/]+$/, "");
    // Expand every ancestor directory along the path.
    for (let i = 0; i < parts.length - 1; i++) {
      acc = `${acc}${sep}${parts[i]}`;
      dirsToOpen[acc] = true;
    }
    if (parts.length > 0 && parts.some((p) => p.startsWith("."))) {
      setShowHidden(true);
    }
    if (Object.keys(dirsToOpen).length > 0) {
      setExpandedDirs((prev) => ({ ...prev, ...dirsToOpen }));
    }
    setSelectedPath(matched.absPath);
    setSelectedIsDir(matched.relPath === "");
    pendingScrollPathRef.current = matched.absPath;
  }, [revealTarget, effectiveProjects]);

  useEffect(() => {
    const target = pendingScrollPathRef.current;
    if (!target || !sceneBodyRef.current) return;
    const rows = sceneBodyRef.current.querySelectorAll<HTMLElement>("[data-tree-path]");
    for (const row of rows) {
      if (row.dataset.treePath === target) {
        row.scrollIntoView({ block: "center", behavior: "smooth" });
        pendingScrollPathRef.current = null;
        break;
      }
    }
  }, [treeCache, expandedDirs, selectedPath, revealTarget]);

  const resolveCreateParent = useCallback((): string | null => {
    if (effectiveProjects.length === 0) return null;
    if (selectedPath) {
      for (const proj of effectiveProjects) {
        if (isPathUnderRoot(selectedPath, proj.path)) {
          return selectedIsDir ? selectedPath : parentDirOfPath(selectedPath) || proj.path;
        }
      }
    }
    return effectiveProjects[0].path;
  }, [effectiveProjects, selectedPath, selectedIsDir]);

  const startInlineCreate = useCallback(
    (isDir: boolean) => {
      const parentPath = resolveCreateParent();
      if (!parentPath) return;
      setPanelTab("files");
      setSearchQuery("");
      setCreateName("");
      setCreateError("");
      setCreating({ parentPath, isDir });

      // Ensure parent repo & directory are expanded so the inline input is visible.
      const ownerRepo = effectiveProjects.find((p) => isPathUnderRoot(parentPath, p.path));
      if (ownerRepo) {
        setExpandedRepos((prev) => ({ ...prev, [ownerRepo.path]: true }));
        if (parentPath !== ownerRepo.path) {
          setExpandedDirs((prev) => ({ ...prev, [parentPath]: true }));
        }
      }
    },
    [resolveCreateParent, effectiveProjects],
  );

  const submitInlineCreate = async () => {
    if (!creating || createBusy) return;
    const trimmed = createName.trim();
    if (!trimmed) {
      setCreating(null);
      setCreateError("");
      return;
    }
    setCreateBusy(true);
    setCreateError("");
    try {
      const res = await api.createTopicFS(topic.id, {
        parentPath: creating.parentPath,
        name: trimmed,
        isDir: creating.isDir,
      });
      setCreating(null);
      setCreateName("");
      setSelectedPath(res.entry.path);
      setSelectedIsDir(res.entry.isDir);

      // Refresh parent directory immediately.
      const listing = await api.listTree(creating.parentPath, true);
      applyTreeListings([listing]);
      if (res.entry.isDir) {
        setExpandedDirs((prev) => ({ ...prev, [res.entry.path]: true }));
      } else {
        onOpenFile(res.entry.path);
      }
    } catch (e) {
      setCreateError(e instanceof Error ? e.message : String(e));
    } finally {
      setCreateBusy(false);
    }
  };

  const toggleDir = (dirPath: string) => {
    setSelectedPath(dirPath);
    setSelectedIsDir(true);
    setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }));
  };

  const revealDirInTree = (hit: FSSearchHit) => {
    const repo = effectiveProjects.find((p) => p.id === hit.repoId) ?? effectiveProjects[0];
    if (!repo) return;
    setSearchQuery("");
    setExpandedRepos((prev) => ({ ...prev, [repo.path]: true }));

    const sep = repo.path.includes("\\") && !repo.path.includes("/") ? "\\" : "/";
    const parts = hit.relPath.replace(/\\/g, "/").split("/").filter(Boolean);
    const dirsToOpen: Record<string, boolean> = {};
    let acc = repo.path.replace(/[\\/]+$/, "");
    for (const part of parts) {
      acc = `${acc}${sep}${part}`;
      dirsToOpen[acc] = true;
    }
    setExpandedDirs((prev) => ({ ...prev, ...dirsToOpen }));
    setSelectedPath(hit.path);
    setSelectedIsDir(true);
    pendingScrollPathRef.current = hit.path;
  };

  const singleRepo = effectiveProjects.length === 1;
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

  const renderInlineCreateRow = (depth: number) => {
    if (!creating) return null;
    const indent = (singleRepo ? 10 : 14) + depth * 16;
    return (
      <div className="tree-create-wrap">
        <div className="tree-create-row" style={{ paddingLeft: indent }}>
          {creating.isDir ? (
            <ChevronRight size={14} className="tree-chev" />
          ) : (
            <FileTypeIcon name={createName || "file.txt"} size={15} />
          )}
          <input
            ref={createInputRef}
            className="tree-create-input"
            value={createName}
            disabled={createBusy}
            placeholder={creating.isDir ? L("输入文件夹名…", "Folder name…") : L("输入文件名…", "File name…")}
            onChange={(e) => {
              setCreateName(e.target.value);
              if (createError) setCreateError("");
            }}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void submitInlineCreate();
              } else if (e.key === "Escape") {
                e.preventDefault();
                setCreating(null);
                setCreateError("");
              }
            }}
            onBlur={() => {
              if (!createName.trim() && !createBusy) {
                setCreating(null);
                setCreateError("");
              }
            }}
          />
        </div>
        {createError && (
          <div className="tree-create-err" style={{ paddingLeft: indent + 20 }}>
            {createError}
          </div>
        )}
      </div>
    );
  };

  const renderTreeNodes = (repo: Project, dirPath: string, depth: number): React.ReactNode => {
    const baseIndent = singleRepo ? 10 : 14;
    const indent = baseIndent + depth * 16;
    const isCreatingHere = creating?.parentPath === dirPath;

    if (loadingPaths[dirPath] && !treeCache[dirPath]) {
      return (
        <>
          {isCreatingHere && renderInlineCreateRow(depth)}
          <div className="tree-meta" style={{ paddingLeft: indent + 6 }}>
            {L("读取中…", "Loading…")}
          </div>
        </>
      );
    }
    if (treeErrors[dirPath]) {
      return (
        <div className="tree-meta" style={{ paddingLeft: indent + 6, color: "var(--danger)" }}>
          {L("无法读取目录", "Unable to read folder")}
        </div>
      );
    }

    const rawEntries = treeCache[dirPath] ?? [];
    const visibleEntries = sortEntries(
      showHidden ? rawEntries : rawEntries.filter((e) => !e.hidden),
      sortMode,
    );

    if (visibleEntries.length === 0 && !isCreatingHere) {
      return (
        <div className="tree-meta" style={{ paddingLeft: indent + 6 }}>
          {L("空目录", "Empty folder")}
        </div>
      );
    }

    return (
      <>
        {isCreatingHere && renderInlineCreateRow(depth)}
        {visibleEntries.map((entry) => {
          const rel = relativeToRoot(entry.path, repo.path, entry.name);
          const normEntry = entry.path.replace(/\\/g, "/");
          const isOpenInWorkbench = !entry.isDir && openFilePaths.has(normEntry);
          const isSelected = isOpenInWorkbench || selectedPath === entry.path;

          if (entry.isDir) {
            const isOpen = Boolean(expandedDirs[entry.path]);
            const dirRef = `\`${repo.name}/${rel}/\``;
            return (
              <div key={entry.path}>
                <div
                  data-tree-path={entry.path}
                  className={`tree-row${isSelected ? " is-selected" : ""}${entry.hidden ? " is-hidden" : ""}`}
                  style={{ paddingLeft: indent }}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, dirRef);
                    e.dataTransfer.setData("text/plain", dirRef);
                    e.dataTransfer.effectAllowed = "copy";
                  }}
                  onClick={() => toggleDir(entry.path)}
                  onContextMenu={(e) => {
                    setSelectedPath(entry.path);
                    setSelectedIsDir(true);
                    fileActions?.openContextMenu(e, {
                      fileRef: entry.path,
                      label: entry.name,
                      isDir: true,
                      quoteRef: dirRef,
                    });
                  }}
                  title={L(
                    `${entry.path}（可拖入对话引用，右键更多操作）`,
                    `${entry.path} (drag to quote, right-click for more)`,
                  )}
                >
                  {isOpen ? (
                    <ChevronDown size={14} className="tree-chev" />
                  ) : (
                    <ChevronRight size={14} className="tree-chev" />
                  )}
                  <span className="tree-row-name">{entry.name}</span>
                  <button
                    type="button"
                    className="tree-quote-btn"
                    title={L("引用目录路径到输入框", "Quote folder path in composer")}
                    onClick={(e) => {
                      e.stopPropagation();
                      onQuoteFile(dirRef);
                    }}
                  >
                    <MessageSquareQuote size={13} />
                  </button>
                </div>
                {isOpen && renderTreeNodes(repo, entry.path, depth + 1)}
              </div>
            );
          }

          const fileRef = `\`${repo.name}/${rel}\``;
          return (
            <div
              key={entry.path}
              data-tree-path={entry.path}
              className={`tree-row${isSelected ? " is-selected" : ""}${entry.hidden ? " is-hidden" : ""}`}
              style={{ paddingLeft: indent }}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, fileRef);
                e.dataTransfer.setData("text/plain", fileRef);
                e.dataTransfer.effectAllowed = "copy";
              }}
              title={L(
                `${entry.path}（点击预览，拖入对话或右键更多操作）`,
                `${entry.path} (click to preview, drag to quote, right-click for more)`,
              )}
              onClick={() => {
                setSelectedPath(entry.path);
                setSelectedIsDir(false);
                onOpenFile(entry.path);
              }}
              onContextMenu={(e) => {
                setSelectedPath(entry.path);
                setSelectedIsDir(false);
                fileActions?.openContextMenu(e, {
                  fileRef: entry.path,
                  label: entry.name,
                  isDir: false,
                  quoteRef: fileRef,
                });
              }}
            >
              <FileTypeIcon name={entry.name} size={15} />
              <span className="tree-row-name">{entry.name}</span>
              <button
                type="button"
                className="tree-quote-btn"
                title={L("引用文件路径到输入框", "Quote file path in composer")}
                onClick={(e) => {
                  e.stopPropagation();
                  onQuoteFile(fileRef);
                }}
              >
                <MessageSquareQuote size={13} />
              </button>
            </div>
          );
        })}
      </>
    );
  };

  const hasWorkbenchTabs = workbenchTabs.length > 0;
  const isViewingTab = Boolean(activeWorkbenchTab && activeTabContent);

  return (
    <aside
      className={`scene-col${hasWorkbenchTabs ? " has-wb-tabs" : ""}${expanded && isViewingTab ? " is-expanded" : ""}`}
      style={expanded && isViewingTab ? undefined : width !== undefined ? { width } : undefined}
    >
      {!(expanded && isViewingTab) && resizer}
      {/* Row 1: Unified Workbench Tabs + Compact Browse Nav (or full Browse Tabs when no tabs open) */}
      <div className="scene-head" data-native-tooltip={activeWorkbenchTab?.kind === "browser" || undefined}>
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
                      data-native-tooltip={tab.kind === "browser" || undefined} title={pinned ? L("取消固定", "Unpin") : L("固定标签", "Pin tab")}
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
                        data-native-tooltip={tab.kind === "browser" || undefined} title={L("关闭标签", "Close tab")}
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
            {onNewBrowser && <button data-native-tooltip className="scene-nav-btn" onClick={onNewBrowser}
              title={L("新建网页", "New browser tab")}><Plus size={15} /></button>}
            <span className="scene-head-sep" aria-hidden="true" />
            <div className="scene-nav-compact" ref={sceneTabsRef} role="tablist" aria-label={L("工作台面板", "Workbench panels")}>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "files"}
                className={`scene-nav-btn${activeTab === "files" ? " is-active" : ""}`}
                title={L("文件", "Files")}
                aria-label={L("文件", "Files")}
                onClick={() => setActiveTab("files")}
              >
                <Files size={14} strokeWidth={1.8} />
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "works"}
                className={`scene-nav-btn${activeTab === "works" ? " is-active" : ""}`}
                title={topicWorks.length > 0 ? L(`作品（${topicWorks.length}）`, `Works (${topicWorks.length})`) : L("作品", "Works")}
                aria-label={topicWorks.length > 0 ? L(`作品（${topicWorks.length}）`, `Works (${topicWorks.length})`) : L("作品", "Works")}
                onClick={() => setActiveTab("works")}
              >
                <Layers size={14} strokeWidth={1.8} />
                {topicWorks.length > 0 && (
                  <span className="scene-nav-badge">{topicWorks.length}</span>
                )}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === "changes"}
                className={`scene-nav-btn${activeTab === "changes" ? " is-active" : ""}`}
                title={changeCount > 0 ? L(`更改（${changeCount}）`, `Changes (${changeCount})`) : L("更改", "Changes")}
                aria-label={changeCount > 0 ? L(`更改（${changeCount}）`, `Changes (${changeCount})`) : L("更改", "Changes")}
                onClick={() => {
                  setActiveTab("changes");
                  if (activeTab !== "changes") void loadChanges();
                }}
              >
                <FileDiff size={14} strokeWidth={1.8} />
                {changeCount > 0 && <span className="scene-nav-badge">{changeCount}</span>}
              </button>
              {!isViewingTab && (
                <button
                  type="button"
                  className={`scene-head-plus${refPickerOpen ? " is-active" : ""}`}
                  title={topic.projects.length === 0 ? L("挂载工作目录", "Attach workspace folder") : L("附挂参考目录", "Attach reference folder")}
                  aria-label={topic.projects.length === 0 ? L("挂载工作目录", "Attach workspace folder") : L("附挂参考目录", "Attach reference folder")}
                  onClick={() => onRefPickerOpenChange(!refPickerOpen)}
                >
                  <Plus size={15} strokeWidth={1.8} />
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="scene-tabs" ref={sceneTabsRef} role="tablist" aria-label={L("右侧面板", "Right panel")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "files"}
              className={`scene-tab${activeTab === "files" ? " is-active" : ""}`}
              onClick={() => setActiveTab("files")}
            >
              <Files size={14} strokeWidth={1.8} />
              <span>{L("文件", "Files")}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "works"}
              className={`scene-tab${activeTab === "works" ? " is-active" : ""}`}
              onClick={() => setActiveTab("works")}
            >
              <Layers size={14} strokeWidth={1.8} />
              <span>{L("作品", "Works")}</span>
              {topicWorks.length > 0 && (
                <span className="scene-tab-count">{topicWorks.length}</span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "changes"}
              className={`scene-tab${activeTab === "changes" ? " is-active" : ""}`}
              onClick={() => {
                setActiveTab("changes");
                if (activeTab !== "changes") void loadChanges();
              }}
            >
              <FileDiff size={14} strokeWidth={1.8} />
              <span>{L("更改", "Changes")}</span>
              {changeCount > 0 && <span className="scene-tab-count">{changeCount}</span>}
            </button>
            <button
              type="button"
              className={`scene-head-plus${refPickerOpen ? " is-active" : ""}`}
              title={topic.projects.length === 0 ? L("挂载工作目录", "Attach workspace folder") : L("附挂参考目录", "Attach reference folder")}
              aria-label={topic.projects.length === 0 ? L("挂载工作目录", "Attach workspace folder") : L("附挂参考目录", "Attach reference folder")}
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

      {isViewingTab ? activeTabContent : <>
      {/* Row 2: Sub-toolbar */}
      {activeTab === "works" ? null : activeTab === "files" ? (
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
                      setSortMode(mode);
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
              disabled={topic.projects.length === 0}
              onClick={() => startInlineCreate(false)}
            >
              <FilePlus size={15} strokeWidth={1.7} />
            </button>
            <button
              type="button"
              className="scene-act-btn"
              title={L("新建文件夹", "New folder")}
              aria-label={L("新建文件夹", "New folder")}
              disabled={topic.projects.length === 0}
              onClick={() => startInlineCreate(true)}
            >
              <FolderPlus size={15} strokeWidth={1.7} />
            </button>
            <button
              type="button"
              className={`scene-act-btn${showHidden ? " is-active" : ""}`}
              title={showHidden ? L("隐藏点文件与忽略目录", "Hide dotfiles and ignored folders") : L("显示隐藏文件", "Show hidden files")}
              aria-label={showHidden ? L("隐藏点文件与忽略目录", "Hide dotfiles and ignored folders") : L("显示隐藏文件", "Show hidden files")}
              aria-pressed={showHidden}
              onClick={() => setShowHidden((v) => !v)}
            >
              {showHidden ? (
                <Eye size={15} strokeWidth={1.7} />
              ) : (
                <EyeOff size={15} strokeWidth={1.7} />
              )}
            </button>
            <button
              type="button"
              className={`scene-act-btn${refreshing ? " is-spinning" : ""}`}
              title={L("刷新文件树", "Refresh file tree")}
              aria-label={L("刷新文件树", "Refresh file tree")}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={14} strokeWidth={1.7} />
            </button>
          </div>
        </div>
      ) : activeTab === "changes" ? (
        <div className="scene-subbar">
          <span className="scene-subbar-title">{L("工作区更改", "Workspace changes")}</span>
          <div className="scene-actions">
            <button
              type="button"
              className={`scene-act-btn${refreshing || gitLoading ? " is-spinning" : ""}`}
              title={L("刷新更改", "Refresh changes")}
              aria-label={L("刷新更改", "Refresh changes")}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw size={14} strokeWidth={1.7} />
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

      {/* Row 3: Search Input */}
      <div className="scene-search-wrap">
        <div className="scene-search-box">
          <Search size={14} className="scene-search-ico" strokeWidth={1.8} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchPlaceholder}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape" && searchQuery) {
                e.preventDefault();
                setSearchQuery("");
              }
            }}
          />
          {searchQuery && (
            <button
              type="button"
              className="sb-search-clear"
              title={L("清空搜索", "Clear search")}
              aria-label={L("清空搜索", "Clear search")}
              onClick={() => setSearchQuery("")}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {/* Row 4: Tree / Search Results / Changes List / Topic Works */}
      <div className="scene-body" ref={sceneBodyRef}>
        {activeTab === "works" ? (
          (() => {
            const q = searchQuery.trim().toLowerCase();
            const filteredWorks = q
              ? topicWorks.filter(
                  (w) =>
                    w.title.toLowerCase().includes(q) ||
                    w.slug.toLowerCase().includes(q) ||
                    (w.latest?.fileName ?? "").toLowerCase().includes(q),
                )
              : topicWorks;
            if (filteredWorks.length === 0) {
              return (
                <div className="scene-empty-note">
                  {topicWorks.length === 0
                    ? L("本话题暂无已发布作品", "No works published in this topic")
                    : L("未找到匹配作品", "No matching works")}
                </div>
              );
            }
            return (
              <div className="scene-works-list">
                {filteredWorks.map((w) => {
                  const workRefToken = formatWorkToken(w.slug, w.latestVersion);
                  return (
                    <div
                      key={w.id}
                      role="button"
                      tabIndex={0}
                      draggable={Boolean(workRefToken)}
                      className="scene-work-row"
                      onClick={() => onOpenWork(w.id, w.latestVersion)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          onOpenWork(w.id, w.latestVersion);
                        }
                      }}
                      onDragStart={(e) => {
                        if (!workRefToken) return;
                        e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, workRefToken);
                        e.dataTransfer.setData("text/plain", workRefToken);
                        e.dataTransfer.effectAllowed = "copy";
                      }}
                      title={L(`打开作品「${w.title}」（可拖入对话引用）`, `Open “${w.title}” (drag to quote)`)}
                    >
                      <span className={`work-kind-badge work-kind-${w.kind}`}>
                        {getWorkKindLabel(w.kind, resolvedLocale)}
                      </span>
                      <span className="scene-work-main">
                        <span className="scene-work-title">{w.title}</span>
                        <span className="scene-work-sub">
                          <span>{w.agentName || L("成员", "Member")}</span>
                          <span>·</span>
                          <span>{formatRelativeWorkTime(w.updatedAt, resolvedLocale)}</span>
                        </span>
                      </span>
                      <span className="work-ver-pill">v{w.latestVersion}</span>
                      {workRefToken && (
                        <button
                          type="button"
                          className="tree-quote-btn"
                          title={L("引用作品到输入框", "Quote work in composer")}
                          aria-label={L(`引用作品「${w.title}」`, `Quote “${w.title}”`)}
                          onClick={(e) => {
                            e.stopPropagation();
                            onQuoteFile(workRefToken);
                          }}
                        >
                          <MessageSquareQuote size={13} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()
        ) : activeTab === "changes" ? (
          (() => {
            const q = searchQuery.trim().toLowerCase();
            if (gitLoading && !gitLoaded) {
              return <div className="scene-empty-note">{L("正在读取更改…", "Loading changes…")}</div>;
            }
            if (gitError) {
              return (
                <div className="scene-empty-note" title={gitError}>
                  {L("无法读取 Git 更改", "Unable to read Git changes")}
                </div>
              );
            }
            if (changeRepos.length === 0) {
              return <div className="scene-empty-note">{L("当前工作区没有未提交更改", "No uncommitted changes")}</div>;
            }
            const filteredRepos = changeRepos
              .map((repo) => ({
                repo,
                files: q
                  ? repo.files.filter(
                      (file) =>
                        file.relPath.toLowerCase().includes(q) ||
                        file.path.toLowerCase().includes(q),
                    )
                  : repo.files,
              }))
              .filter(({ repo, files }) => files.length > 0 || Boolean(repo.error));
            if (filteredRepos.length === 0) {
              return <div className="scene-empty-note">{L("未找到匹配更改", "No matching changes")}</div>;
            }
            const showRepoName = filteredRepos.length > 1;
            return (
              <>
                {filteredRepos.map(({ repo, files }) => (
                  <div key={repo.projectId || repo.projectPath} className="repo-block">
                    {showRepoName && (
                      <div className="scene-change-repo" title={shortenHomePath(repo.projectPath)}>
                        {repo.projectName}
                        {repo.branch ? ` · ${repo.branch}` : ""}
                      </div>
                    )}
                    {repo.error && <div className="scene-empty-note">{repo.error}</div>}
                    {files.map((file) => {
                      const { fileName, dirPart } = splitRelPath(file.relPath);
                      const tab = makeDiffCenterTab({
                        repoPath: repo.projectPath,
                        repoName: repo.projectName,
                        relPath: file.relPath,
                        status: file.status,
                      });
                      const isSelected = openTabIds.has(tab.id);
                      const fileRef = `\`${repo.projectName}/${file.relPath}\``;
                      return (
                        <div
                          key={file.path}
                          role="button"
                          tabIndex={0}
                          draggable
                          className={`tree-row scene-change-row${isSelected ? " is-selected" : ""}`}
                          title={L(
                            `${file.path}（可拖入对话引用，右键更多操作）`,
                            `${file.path} (drag to quote, right-click for more)`,
                          )}
                          onClick={() => onOpenDiff(tab)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault();
                              onOpenDiff(tab);
                            }
                          }}
                          onDragStart={(e) => {
                            e.dataTransfer.setData(CLOWDER_FILE_REF_MIME, fileRef);
                            e.dataTransfer.setData("text/plain", fileRef);
                            e.dataTransfer.effectAllowed = "copy";
                          }}
                          onContextMenu={(e) => {
                            fileActions?.openContextMenu(e, {
                              fileRef: file.path,
                              label: fileName,
                              isDir: false,
                              quoteRef: fileRef,
                            });
                          }}
                        >
                          <span className={`git-status-badge is-${file.status.toLowerCase()}`}>
                            {file.status}
                          </span>
                          <span className="tree-hit-main">
                            <span className="tree-row-name">{fileName}</span>
                            {dirPart && <span className="tree-hit-sub">{dirPart}</span>}
                          </span>
                          {(file.additions > 0 || file.deletions > 0) && (
                            <span className="git-diff-stat">
                              {file.additions > 0 && (
                                <span className="is-add">+{file.additions}</span>
                              )}
                              {file.deletions > 0 && (
                                <span className="is-del">-{file.deletions}</span>
                              )}
                            </span>
                          )}
                          <button
                            type="button"
                            className="tree-quote-btn"
                            title={L("引用文件路径到输入框", "Quote file path in composer")}
                            aria-label={L(`引用 ${fileName} 路径`, `Quote ${fileName}`)}
                            onClick={(e) => {
                              e.stopPropagation();
                              onQuoteFile(fileRef);
                            }}
                          >
                            <MessageSquareQuote size={13} />
                          </button>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </>
            );
          })()
        ) : searchQuery.trim() ? (
          <div className="scene-search-results">
            {searchLoading ? (
              <div className="scene-empty-note">{L("正在搜索…", "Searching…")}</div>
            ) : searchResults.length === 0 ? (
              <div className="scene-empty-note">{L("未找到匹配文件", "No matching files")}</div>
            ) : (
              <>
                {searchResults.map((hit) => {
                  const { dirPart } = splitRelPath(hit.relPath);
                  const isSelected = selectedPath === hit.path;
                  return (
                    <div
                      key={hit.path}
                      className={`tree-row is-search-hit${isSelected ? " is-selected" : ""}${hit.hidden ? " is-hidden" : ""}`}
                      title={hit.path}
                      onClick={() => {
                        if (hit.isDir) {
                          revealDirInTree(hit);
                        } else {
                          setSelectedPath(hit.path);
                          setSelectedIsDir(false);
                          onOpenFile(hit.path);
                        }
                      }}
                      onContextMenu={(e) => {
                        setSelectedPath(hit.path);
                        setSelectedIsDir(hit.isDir);
                        fileActions?.openContextMenu(e, {
                          fileRef: hit.path,
                          label: hit.name,
                          isDir: hit.isDir,
                          quoteRef: `\`${hit.repoName}/${hit.relPath}${hit.isDir ? "/" : ""}\``,
                        });
                      }}
                    >
                      {hit.isDir ? (
                        <ChevronRight size={14} className="tree-chev" />
                      ) : (
                        <FileTypeIcon name={hit.name} size={15} />
                      )}
                      <span className="tree-hit-main">
                        <span className="tree-row-name">{hit.name}</span>
                        {(dirPart || !singleRepo) && (
                          <span className="tree-hit-sub">
                            {!singleRepo
                              ? dirPart
                                ? `${hit.repoName}/${dirPart}`
                                : hit.repoName
                              : dirPart}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        className="tree-quote-btn"
                        title={L("引用路径到输入框", "Quote path in composer")}
                        onClick={(e) => {
                          e.stopPropagation();
                          onQuoteFile(
                            `\`${hit.repoName}/${hit.relPath}${hit.isDir ? "/" : ""}\``,
                          );
                        }}
                      >
                        <MessageSquareQuote size={13} />
                      </button>
                    </div>
                  );
                })}
                {searchTruncated && (
                  <div className="tree-meta" style={{ paddingLeft: 10 }}>
                    {L(
                      `结果较多，仅展示前 ${searchResults.length} 项`,
                      `Showing first ${searchResults.length} results`,
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        ) : effectiveProjects.length === 0 ? (
          <div className="scene-empty">
            <p>
              {L(
                "当前为纯讨论话题，尚未关联本地文件夹。",
                "This is a chat-only topic with no folder attached yet.",
              )}
            </p>
            <button
              type="button"
              className="scene-empty-btn"
              onClick={() => onRefPickerOpenChange(true)}
            >
              <FolderPlus size={14} />
              <span>{L("挂载工作目录", "Attach workspace folder")}</span>
            </button>
          </div>
        ) : singleRepo ? (
          <div className="repo-block">
            {renderTreeNodes(effectiveProjects[0], effectiveProjects[0].path, 0)}
          </div>
        ) : (
          effectiveProjects.map((repo, idx) => {
            const isPrimary = idx === 0;
            const isOpen = expandedRepos[repo.path] !== false;
            return (
              <div key={repo.id} className="repo-block">
                {idx > 0 && <div className="scene-divider" />}
                <div
                  data-tree-path={repo.path}
                  className="repo-head"
                  title={shortenHomePath(repo.path)}
                  onClick={() => {
                    setSelectedPath(repo.path);
                    setSelectedIsDir(true);
                    setExpandedRepos((prev) => ({ ...prev, [repo.path]: !isOpen }));
                  }}
                  onContextMenu={(e) => {
                    setSelectedPath(repo.path);
                    setSelectedIsDir(true);
                    fileActions?.openContextMenu(e, {
                      fileRef: repo.path,
                      label: repo.name,
                      isDir: true,
                      quoteRef: `\`${repo.name}/\``,
                    });
                  }}
                >
                  {isOpen ? (
                    <ChevronDown size={13} className="tree-chev" />
                  ) : (
                    <ChevronRight size={13} className="tree-chev" />
                  )}
                  <Folder
                    size={14}
                    style={{
                      color: isPrimary ? "var(--blue)" : "var(--ink-2)",
                      flexShrink: 0,
                    }}
                  />
                  <span className="repo-name">{repo.name}</span>
                  {isPrimary ? (
                    <span
                      className="repo-role-badge is-primary"
                      title={L("主工作目录（Agent 默认在此目录运行）", "Primary workspace (default working directory for agents)")}
                    >
                      {L("主目录", "Primary")}
                    </span>
                  ) : (
                    <button
                      type="button"
                      className="repo-role-badge is-ref is-clickable"
                      title={L("点击设为主目录", "Set as primary workspace")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onSetPrimaryProject(repo.id);
                      }}
                    >
                      {L("参考", "Ref")}
                    </button>
                  )}
                  <span style={{ flex: 1 }} />
                  {!isPrimary && (
                    <button
                      type="button"
                      className="repo-remove-btn"
                      title={L("卸载此参考目录", "Detach reference folder")}
                      onClick={(e) => {
                        e.stopPropagation();
                        void onRemoveProject(repo.id);
                      }}
                    >
                      <X size={12} />
                    </button>
                  )}
                </div>
                {isOpen && renderTreeNodes(repo, repo.path, 0)}
              </div>
            );
          })
        )}
      </div>
      </>}
    </aside>
  );
}
